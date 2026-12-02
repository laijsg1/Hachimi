import { ensureTaskChain } from './task-chains.ts'
import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { PrimaryMessageRequest, TaskThreadCreate } from '@hachimi/protocol'
import { canReplyToMessage, taskSourceSchema } from '@hachimi/protocol'
import { bindAttachments } from './attachments.ts'
import { limitBytes } from './context-text.ts'
import { transaction } from './database.ts'
import { prepareMessage } from './message-admission.ts'
import { enqueueMemoryDistillation, memoryRevision } from './memory-items.ts'
import { findTask, insertTask, storeTurnInput } from './primary-tasks.ts'
import { findRouterBatch } from './router-batches.ts'
import { timelineMessageFrom } from './rows.ts'
import { createSession, insertMessageV2, insertTimelineMessage } from './sessions.ts'
import { findTaskThread, threadTranscript } from './task-threads.ts'

type AdmissionOptions = { now: number; runEpoch: string; desktopEnabled?: boolean; maxPromptBytes: number; desktop?: boolean }
type ThreadOrigin = { key: string; watermark?: number; brief?: string; branchLabel?: string | null }

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function messagePayload({ text = '', attachmentIds = [], desktop, replyToMessageId }: PrimaryMessageRequest) {
  return [text, attachmentIds, desktop === true, replyToMessageId ?? null]
}

function insertThreadMessage(db: DatabaseSync, sessionId: string, title: string, request: PrimaryMessageRequest,
  options: AdmissionOptions, prepared: Extract<ReturnType<typeof prepareMessage>, { result: 'valid' }>,
  brief?: string) {
  const { now, runEpoch } = options
  const { text = '', attachmentIds = [], localId, replyToMessageId, desktop } = request
  const authentic = Boolean(text.trim() || attachmentIds.length)
  const messageId = randomUUID()
  const watermark = Number(db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE session_id = ?')
    .get(sessionId)?.seq) + 1
  const turn = insertTask(db, {
    sessionId, userMessageId: messageId, source: 'worker', title,
    inputWatermarkSeq: watermark, memoryRevision: memoryRevision(db), runEpoch, now,
  })
  const instruction = authentic ? text : brief ?? '继续处理主会话中选定的讨论。'
  const message = insertTimelineMessage(db, {
    id: messageId, turnId: turn.id, sessionId, localId, text: instruction, role: authentic ? 'user' : 'system',
    createdAtMs: now, attachments: prepared.attachments,
  }, digest(messagePayload(request)), replyToMessageId)
  if (authentic && text.trim()) enqueueMemoryDistillation(db, messageId)
  bindAttachments(db, attachmentIds, sessionId, messageId, turn.id, now)
  storeTurnInput(db, turn, { instruction, attachmentIds, desktop: options.desktop ?? desktop, allowDesktop: options.desktopEnabled, replyToMessageId })
  return { message, turn }
}

export function admitTaskThreadMessage(db: DatabaseSync, sessionId: string, request: PrimaryMessageRequest, options: AdmissionOptions) {
  return transaction(db, () => {
    const thread = findTaskThread(db, sessionId)
    if (!thread) return { result: 'missing' } as const
    const old = db.prepare('SELECT * FROM messages WHERE session_id = ? AND local_id = ?').get(sessionId, request.localId)
    if (old) {
      if (old.payload_hash !== digest(messagePayload(request))) return { result: 'conflict' } as const
      const message = timelineMessageFrom(db, old)
      return { result: 'existing', message, turn: message.turnId ? findTask(db, message.turnId) ?? null : null } as const
    }
    const prepared = prepareMessage(db, sessionId, request, options.maxPromptBytes)
    if (prepared.result !== 'valid') return prepared
    const result = insertThreadMessage(db, sessionId, thread.title, request, options, prepared)
    ensureTaskChain(db, result.turn)
    return { result: 'created', ...result } as const
  })
}

function inheritedContext(db: DatabaseSync, primaryId: string, sourceId: string, upper?: number) {
  const source = db.prepare('SELECT id, seq, role, kind, turn_id FROM messages WHERE id = ? AND session_id = ?')
    .get(sourceId, primaryId)
  if (!source || !canReplyToMessage({ role: String(source.role), kind: source.kind === null ? null : String(source.kind) })
    || Number(source.seq) > (upper ?? Number.MAX_SAFE_INTEGER)) return
  const batch = source.role === 'user' ? findRouterBatch(db, primaryId, sourceId) : undefined
  const related = source.role === 'user' ? db.prepare(`
    SELECT max(m.seq) AS seq FROM messages m JOIN turns t ON t.id = m.turn_id
    WHERE t.user_message_id = ? AND m.session_id = ? AND m.seq <= ? AND m.role = 'assistant' AND (m.kind IS NULL OR m.kind <> 'receipt')
  `).get(batch?.rootId ?? sourceId, primaryId, upper ?? Number.MAX_SAFE_INTEGER)?.seq : null
  const watermark = Math.min(upper ?? Number.MAX_SAFE_INTEGER, Math.max(Number(source.seq), batch?.highSeq ?? 0, Number(related ?? 0)))
  const sourceSeq = Number(source.seq)
  const preceding = threadTranscript(db, primaryId, 10, sourceSeq)
    .filter(({ role, kind }) => role !== 'system' && kind !== 'receipt')
  const answer = typeof related === 'number' && related > sourceSeq ? threadTranscript(db, primaryId, 1, related) : []
  const questionSeq = source.role === 'assistant' && db.prepare(`
    SELECT m.seq FROM turns t JOIN messages m ON m.id = t.user_message_id
    WHERE t.id = ? AND m.session_id = ? AND m.seq < ? AND m.role = 'user'
  `).get(source.turn_id ?? null, primaryId, sourceSeq)?.seq
  const question = typeof questionSeq === 'number' ? threadTranscript(db, primaryId, 1, questionSeq)[0]
    : source.role === 'assistant' && source.kind !== 'scheduled_reminder' ? preceding.findLast(({ role }) => role === 'user') : undefined
  const messages = [...preceding, ...answer]
  if (question && !messages.some(({ id }) => id === question.id)) messages.unshift(question)
  const chosen = (seq: number) => seq === sourceSeq || seq === related || seq === question?.seq
  const bounded = messages.map(({ id, seq, role, text, provenance }) => ({
    id, seq, role, provenance, text: limitBytes(text, chosen(seq) ? 2048 : 512),
  }))
  const selected = bounded.filter(({ seq }) => chosen(seq))
  const history = bounded.filter(({ seq }) => !chosen(seq))
  return JSON.stringify({ sourceSessionId: primaryId, fromMessageId: sourceId, watermark, selected, history })
}

export function taskThreadSource(db: DatabaseSync, primaryId: string, id: string, byMessage: boolean) {
  const column = byMessage ? 'source_message_id' : 'session_id'
  const existing = db.prepare('SELECT session_id, inherited_context FROM task_threads WHERE primary_session_id = ? AND '
    + column + ' = ? ORDER BY rowid LIMIT 1').get(primaryId, id)
  const context = existing?.inherited_context ?? (byMessage ? inheritedContext(db, primaryId, id) : null)
  if (!existing && !context) return
  const selected: unknown = typeof context === 'string' ? JSON.parse(context).selected : []
  return taskSourceSchema.parse({ sessionId: existing?.session_id ?? null, selected })
}

function creationResult(db: DatabaseSync, primaryId: string, sessionId: string, initialTurnId: string, now: number) {
  const thread = findTaskThread(db, sessionId, primaryId, now)
  const turn = findTask(db, initialTurnId)
  const row = turn && db.prepare('SELECT * FROM messages WHERE id = ?').get(turn.userMessageId)
  if (!thread || !turn || !row) throw new Error('子任务会话数据不完整')
  return { result: 'existing', taskThread: thread, turn, message: timelineMessageFrom(db, row) } as const
}

export function existingTaskThreadFromSource(db: DatabaseSync, primaryId: string, messageId: string, now: number) {
  const row = db.prepare(`
    SELECT session_id, initial_turn_id FROM task_threads
    WHERE primary_session_id = ? AND source_message_id = ? ORDER BY rowid LIMIT 1
  `).get(primaryId, messageId)
  if (row) return creationResult(db, primaryId, String(row.session_id), String(row.initial_turn_id), now)
}

export function existingTaskThreadCreation(db: DatabaseSync, primaryId: string, request: TaskThreadCreate, origin: ThreadOrigin, now: number) {
  const key = origin.key
  const fingerprint = digest([...messagePayload(request), request.title ?? null, request.cwd ?? null, request.fromMessageId ?? null, origin.brief ?? null])
  const old = db.prepare('SELECT * FROM task_threads WHERE primary_session_id = ? AND creation_key = ?').get(primaryId, key)
  if (!old) return { result: 'new', key, fingerprint } as const
  if (old.creation_digest !== fingerprint) return { result: 'conflict' } as const
  return creationResult(db, primaryId, String(old.session_id), String(old.initial_turn_id), now)
}

export function createTaskThreadInTransaction(db: DatabaseSync, primaryId: string, request: TaskThreadCreate,
  options: AdmissionOptions, origin: ThreadOrigin, canonicalCwd = request.cwd) {
  const { now } = options
  const existing = existingTaskThreadCreation(db, primaryId, request, origin, now)
  if (existing.result !== 'new') return existing
  if (request.replyToMessageId) return { result: 'invalid_reply_target' } as const
  const context = request.fromMessageId && inheritedContext(db, primaryId, request.fromMessageId, origin.watermark)
  if (request.fromMessageId && !context) return { result: 'invalid_reply_target' } as const
  const title = request.title ?? '新任务'
  const prepared = prepareMessage(db, primaryId, request, options.maxPromptBytes)
  if (prepared.result !== 'valid') return prepared
  const session = createSession(db, title, now)
  const anchor = insertMessageV2(db, {
    id: randomUUID(), sessionId: primaryId, turnId: null, localId: null, text: title, role: 'system',
    kind: 'task_thread_anchor', createdAtMs: now, attachments: [],
  })
  const result = insertThreadMessage(db, session.id, title, request, options, prepared, origin.brief)
  db.prepare(`
    INSERT INTO task_threads (
      session_id, primary_session_id, anchor_message_id, title, cwd, branch_label, last_active_at_ms, created_at_ms, updated_at_ms,
      creation_key, creation_digest, source_message_id, inherited_context, initial_turn_id, needs_title
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(session.id, primaryId, anchor.id!, title, canonicalCwd ?? null, origin.branchLabel ?? null, now, now, now,
    existing.key, existing.fingerprint, request.fromMessageId ?? null, context || null, result.turn.id, Number(!request.title))
  ensureTaskChain(db, result.turn)
  const taskThread = findTaskThread(db, session.id, primaryId, now)
  if (!taskThread) throw new Error('子任务会话创建失败')
  return { result: 'created', taskThread, anchor: timelineMessageFrom(db, anchor), ...result } as const
}
