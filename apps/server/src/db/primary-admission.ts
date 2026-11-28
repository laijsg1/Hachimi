import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { attachmentIdsSchema } from '@hachimi/protocol'
import type { Attachment, PrimaryMessageRequest, TurnV2, UploadedAttachment } from '@hachimi/protocol'
import { attachmentIdsForMessage, bindAttachments, unboundUploads } from './attachments.ts'
import { transaction } from './database.ts'
import { findReplyTarget, replyImages } from './message-references.ts'
import { openingText } from './opening-text.ts'
import { appendOpening, findTask, insertTask, storeTurnInput, terminalTask } from './primary-tasks.ts'
import { timelineMessageFrom } from './rows.ts'
import { insertTimelineMessage } from './sessions.ts'
import { enqueueMemoryDistillation, memoryRevision } from './memory-items.ts'

export type DispatchInput = { dispatchKey: string; title: string; instruction: string; attachmentIds?: string[] }

export function attachmentLink({ id, name, mediaType, url }: UploadedAttachment): Attachment {
  return { id, name, mediaType, url }
}

function dispatch(db: DatabaseSync, router: TurnV2, originUserMessageId: string, toolCallId: string, input: DispatchInput,
  now: number, desktop: boolean) {
  if (router.userMessageId !== originUserMessageId || router.source !== 'router') return
  const dispatchKey = createHash('sha256').update(JSON.stringify([router.id, toolCallId])).digest('hex')
  const existing = db.prepare(`
    SELECT worker_turn_id FROM worker_dispatches
    WHERE dispatch_key = ? OR (router_turn_id = ? AND request_key = ?) LIMIT 1
  `).get(dispatchKey, router.id, input.dispatchKey)
  if (typeof existing?.worker_turn_id === 'string') {
    const task = findTask(db, existing.worker_turn_id)
    if (!task) throw new Error('派发记录缺少任务')
    return { task, created: false } as const
  }
  if (!['queued', 'running'].includes(router.executionStatus)) return
  if (db.prepare('SELECT 1 FROM worker_dispatches WHERE router_turn_id = ?').get(router.id)) return
  const attachmentIds = input.attachmentIds ?? []
  const allowed = new Set(attachmentIdsForMessage(db, originUserMessageId))
  if (!attachmentIds.every((id) => allowed.has(id))) return
  const task = insertTask(db, {
    sessionId: router.sessionId, userMessageId: originUserMessageId, parentTurnId: router.id, dispatchKey,
    source: 'worker', title: input.title, inputWatermarkSeq: router.inputWatermarkSeq,
    memoryRevision: router.memoryRevision, runEpoch: router.runEpoch, now,
  })
  db.prepare(`
    INSERT INTO worker_dispatches(dispatch_key, router_turn_id, request_key, origin_user_message_id, worker_turn_id,
      title, instruction, attachment_ids, input_watermark_seq, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(dispatchKey, router.id, input.dispatchKey, originUserMessageId, task.id, input.title, input.instruction,
    JSON.stringify(attachmentIds), router.inputWatermarkSeq, now)
  storeTurnInput(db, task, input.instruction, attachmentIds, desktop)
  return { task, created: true } as const
}

export function dispatchWorker(db: DatabaseSync, routerId: string, originUserMessageId: string, toolCallId: string,
  input: DispatchInput, now: number, desktop: boolean) {
  return transaction(db, () => {
    const router = findTask(db, routerId)
    return router && dispatch(db, router, originUserMessageId, toolCallId, input, now, desktop)
  })
}

export function admitPrimaryMessage(db: DatabaseSync, sessionId: string, request: PrimaryMessageRequest, options: {
  now: number; runEpoch: string; deterministic: boolean; desktop: boolean; maxPromptBytes: number
}) {
  const { now, runEpoch, deterministic } = options
  const { localId, text = '', attachmentIds = [], replyToMessageId } = request
  const hash = (payload: unknown[]) => createHash('sha256').update(JSON.stringify(payload)).digest('hex')
  const legacyHash = hash([text, attachmentIds])
  const desktopByCommand = /^\/desktop(?:\s|$)/u.test(text)
  const desktopHash = options.desktop || request.desktop === true ? hash([text, attachmentIds, true]) : legacyHash
  const payloadHash = replyToMessageId ? hash(['v2', text, attachmentIds, options.desktop, replyToMessageId])
    : request.desktop === true ? desktopHash : legacyHash
  return transaction(db, () => {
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
    if (replyToMessageId && !findReplyTarget(db, sessionId, replyToMessageId)) return { result: 'invalid_reply_target' } as const
    const referenced = replyToMessageId ? replyImages(db, sessionId, replyToMessageId) : []
    const attachments = unboundUploads(db, attachmentIds)
    if (attachments.length !== attachmentIds.length) return { result: 'invalid_attachment' } as const
    const files = [...attachments, ...referenced]
    if (!attachmentIdsSchema.safeParse(files.map(({ id }) => id)).success) return { result: 'prompt_too_large' } as const
    const estimated = Buffer.byteLength(JSON.stringify(text)) + 4096 + files.reduce((total, file) =>
      total + (file.width ? 4 * Math.ceil(file.byteSize / 3) : 2 * file.byteSize) + 1024, 0)
    if (estimated > options.maxPromptBytes) return { result: 'prompt_too_large' } as const

    const turnId = randomUUID()
    const messageId = randomUUID()
    const watermark = Number(db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE session_id = ?')
      .get(sessionId)?.seq) + 1
    const parent = insertTask(db, {
      id: turnId, sessionId, userMessageId: messageId, source: 'router', title: '请求',
      inputWatermarkSeq: watermark, memoryRevision: memoryRevision(db), runEpoch, now,
    })
    const message = insertTimelineMessage(db, {
      id: messageId, turnId, sessionId, localId, text, role: 'user', createdAtMs: now, attachments: attachments.map(attachmentLink),
    }, payloadHash, replyToMessageId)
    enqueueMemoryDistillation(db, messageId)
    bindAttachments(db, attachmentIds, sessionId, messageId, turnId, now)
    storeTurnInput(db, parent, text, attachmentIds, options.desktop, replyToMessageId)

    const receipt = appendOpening(db, parent, openingText({ instruction: text, attachmentIds, desktop: options.desktop }), now)
    if (!deterministic && text.trim()) return { result: 'created', message, turn: parent, receipt } as const

    const worker = dispatch(db, parent, messageId, 'direct', {
      dispatchKey: 'direct', title: '后台任务', instruction: text, attachmentIds,
    }, now, options.desktop)
    if (!worker) throw new Error('无法入队')
    db.prepare("UPDATE turns SET execution_status = 'running' WHERE id = ?").run(parent.id)
    const completed = terminalTask(db, parent, 'completed', now, null)
    if (!completed) throw new Error('无法提交收件回执')
    return { result: 'created', message, turn: completed.task, worker: worker.task, receipt } as const
  })
}
