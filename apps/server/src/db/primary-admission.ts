import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { PrimaryMessageRequest } from '@hachimi/protocol'
import { bindAttachments } from './attachments.ts'
import { transaction } from './database.ts'
import { prepareMessage } from './message-admission.ts'
import { findTask, insertTask, storeTurnInput } from './primary-tasks.ts'
import { routerBatchSchemaAvailable } from './router-batches.ts'
import { readRouterIntentInputInTransaction } from './router-intent-input.ts'
import { readFrozenContext } from './primary-read.ts'
import { clarifyRouterDecisionInTransaction, commitRouterMutationInTransaction, finishRouterDecisionInTransaction, finishRouterFaultInTransaction, insertRouterDecision } from './router-decisions.ts'
import { isRouterControlCommand, parseExactControl } from '../router-control.ts'
import { timelineMessageFrom } from './rows.ts'
import { insertTimelineMessage } from './sessions.ts'
import { recordHumanMemoryMessage, memoryRevision } from './memory-items.ts'

export function admitPrimaryMessageInTransaction(db: DatabaseSync, sessionId: string, request: PrimaryMessageRequest, options: {
  now: number; runEpoch: string; deterministic: boolean; desktop: boolean; maxPromptBytes: number
  desktopEnabled?: boolean; canDispatch?: boolean
}) {
  const { now, runEpoch, deterministic } = options
  const { localId, text = '', attachmentIds = [], replyToMessageId } = request
  const hash = (payload: unknown[]) => createHash('sha256').update(JSON.stringify(payload)).digest('hex')
  const legacyHash = hash([text, attachmentIds])
  const desktopByCommand = /^\/desktop(?:\s|$)/u.test(text)
  const desktopHash = options.desktop || request.desktop === true ? hash([text, attachmentIds, true]) : legacyHash
  const payloadHash = replyToMessageId ? hash(['v2', text, attachmentIds, options.desktop, replyToMessageId])
    : request.desktop === true ? desktopHash : legacyHash
  const old = db.prepare('SELECT * FROM messages WHERE session_id = ? AND local_id = ?').get(sessionId, localId)
  if (old) {
    const message = timelineMessageFrom(db, old)
    const same = (old.reply_to_message_id ?? undefined) === replyToMessageId && (replyToMessageId
      ? old.payload_hash === payloadHash
      : old.payload_hash === null
        ? message.text === text && !attachmentIds.length && (!options.desktop || desktopByCommand)
        : old.payload_hash === payloadHash
          || (desktopByCommand && (old.payload_hash === legacyHash || old.payload_hash === desktopHash)))
    if (!same) return { result: 'conflict' } as const
    const turn = message.turnId ? findTask(db, message.turnId) : undefined
    return { result: 'existing', message, turn: turn ?? null } as const
  }
  const prepared = prepareMessage(db, sessionId, request, options.maxPromptBytes)
  if (prepared.result !== 'valid') return prepared

  const turnId = randomUUID()
  const messageId = randomUUID()
  const watermark = Number(db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE session_id = ?')
    .get(sessionId)?.seq) + 1
  const parent = insertTask(db, {
    id: turnId, sessionId, userMessageId: messageId, source: 'router', title: '请求',
    inputWatermarkSeq: watermark, memoryRevision: memoryRevision(db), runEpoch, now,
  })
  const message = insertTimelineMessage(db, {
    id: messageId, turnId, sessionId, localId, text, role: 'user', createdAtMs: now, attachments: prepared.attachments,
  }, payloadHash, replyToMessageId)
  bindAttachments(db, attachmentIds, sessionId, messageId, turnId, now)
  const batchable = !deterministic && !options.desktop && !isRouterControlCommand(text) && routerBatchSchemaAvailable(db)
  storeTurnInput(db, parent, {
    routerBatch: batchable ? { maxPromptBytes: options.maxPromptBytes, canDispatch: options.canDispatch !== false } : undefined,
    instruction: text, attachmentIds, desktop: options.desktop, allowDesktop: options.desktopEnabled ?? options.desktop, replyToMessageId,
  })
  if (text.trim()) recordHumanMemoryMessage(db, messageId)
  if (isRouterControlCommand(text)) {
    const task = startAdmissionRouter(db, parent.id, now)
    insertRouterDecision(db, task, false, now)
    const source = readRouterIntentInputInTransaction(db, task)
    const control = source && parseExactControl(source)
    const mutation = control && control !== 'blocked' ? commitRouterMutationInTransaction(db, task, {
      ...control, action: control.intent === 'stop' ? 'stop_worker' : 'steer_worker', callId: 'exact-control',
    }, now) : undefined
    if (!mutation?.cancellation) clarifyRouterDecisionInTransaction(db, task, now)
    const settlement = finishRouterDecisionInTransaction(db, task, now, {
      status: 'completed', text: '', fallback: false, timedOut: false,
    })?.settlement
    if (!settlement) throw new Error('无法提交精确控制回执')
    return { result: 'created', message, turn: settlement.task, settlement, cancellation: mutation?.cancellation } as const
  }

  const snapshot = readFrozenContext(db, parent.id)
  const controlContext = Boolean(snapshot.replyTo?.activeWorker || snapshot.controlTargets?.length)
  if (controlContext || options.canDispatch === false || (!deterministic && text.trim())) {
    insertRouterDecision(db, parent, !controlContext, now)
    return { result: 'created', message, turn: parent } as const
  }

  const live = startAdmissionRouter(db, parent.id, now)
  insertRouterDecision(db, live, true, now)
  const { result } = finishRouterFaultInTransaction(db, live, now, {
    status: 'failed', fallback: true, timedOut: false, text: '', directAdmission: true,
  }, undefined, true)
  if (!result?.settlement || !result.dispatch?.worker) throw new Error('无法提交收件回执')
  return { result: 'created', message, turn: result.settlement.task, worker: result.dispatch.worker, receipt: result.dispatch.receipt } as const
}

export function admitPrimaryMessage(db: DatabaseSync, sessionId: string, request: PrimaryMessageRequest, options: {
  now: number; runEpoch: string; deterministic: boolean; desktop: boolean; maxPromptBytes: number
  desktopEnabled?: boolean; canDispatch?: boolean
}) {
  return transaction(db, () => admitPrimaryMessageInTransaction(db, sessionId, request, options))
}

function startAdmissionRouter(db: DatabaseSync, id: string, now: number) {
  const updated = db.prepare("UPDATE turns SET execution_status = 'running', heartbeat_at_ms = ? WHERE id = ? AND execution_status = 'queued'").run(now, id)
  const task = findTask(db, id)
  if (updated.changes !== 1 || !task) throw new Error('无法开始准入回合')
  return task
}
