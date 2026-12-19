import { cancelTaskInTransaction } from './task-cancellation.ts'
import { ensureTaskChain } from './task-chains.ts'
import { supersedeTakeoverWaits } from './desktop-takeover.ts'
import { taskThreadsV2Version } from './migration-task-threads-v2.ts'
import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  MessageV2, PrimaryMessageRequest, TaskThread, TaskThreadCompactRequest, TaskThreadCreate,
  TaskThreadMessageRequest, TaskThreadModelConfig, TaskThreadStartRequest, TurnV2,
} from '@hachimi/protocol'
import { canReplyToMessage, taskSourceSchema } from '@hachimi/protocol'
import { bindAttachments } from './attachments.ts'
import { filterUnsuppressedMessageIds, isMessageForgottenOrSuppressed, sanitizeInheritedContext } from './context-suppression.ts'
import { limitBytes } from './context-text.ts'
import { transaction } from './database.ts'
import { prepareMessage } from './message-admission.ts'
import { recordHumanMemoryMessage, memoryRevision } from './memory-items.ts'
import type { RoutingInput } from './model-routing-input.ts'
import { findTask, insertTask, storeTurnInput } from './primary-tasks.ts'
import { supervisorSchemaAvailable } from './migration-subsession-supervisor.ts'
import { subsessionRouterSchemaAvailable } from './migration-subsession-router.ts'
import { markThreadCardsStale } from './message-cards.ts'
import { resolveThreadCheckinsInTransaction } from './subsession-supervisor.ts'
import { findRouterBatch } from './router-batches.ts'
import { timelineMessageFrom } from './rows.ts'
import { createSession, insertMessageV2, insertTimelineMessage } from './sessions.ts'
import { findTaskThread, readRecommendedThreadArm, resolveThreadModelConfig, threadRoutingInput, threadTranscript } from './task-threads.ts'
import { findTaskThreadItem, saveMessageItemQuote } from './task-thread-items.ts'

type AdmissionOptions = {
  now: number; runEpoch: string; desktopEnabled?: boolean; maxPromptBytes: number; desktop?: boolean
  routing?: RoutingInput; deferStart?: boolean; skipMemoryDistillation?: boolean; skipStaleCards?: boolean
  routerForward?: { primaryMessageId: string; routerTurnId: string }
}
type ThreadOrigin = { key: string; watermark?: number; brief?: string; branchLabel?: string | null }

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function messagePayload({ text = '', attachmentIds = [], desktop, replyToMessageId, quotedItemId }: TaskThreadMessageRequest) {
  const base = [text, attachmentIds, desktop === true, replyToMessageId ?? null]
  return quotedItemId === undefined ? base : [...base, { quotedItemId }]
}

function insertThreadMessage(db: DatabaseSync, sessionId: string, title: string, request: TaskThreadMessageRequest,
  options: AdmissionOptions, prepared: Extract<ReturnType<typeof prepareMessage>, { result: 'valid' }>,
  brief?: string) {
  const { now, runEpoch } = options
  const { text = '', attachmentIds = [], localId, replyToMessageId, quotedItemId, desktop } = request
  const authentic = Boolean(text.trim() || attachmentIds.length)
  const messageId = randomUUID()
  const watermark = Number(db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE session_id = ?')
    .get(sessionId)?.seq) + 1
  const turn = insertTask(db, {
    sessionId, userMessageId: messageId, source: 'worker', title,
    inputWatermarkSeq: watermark, memoryRevision: memoryRevision(db), runEpoch, now,
  })
  const instruction = authentic ? text : brief ?? '继续处理主会话中选定的讨论。'
  const inserted = insertTimelineMessage(db, {
    id: messageId, turnId: turn.id, sessionId, localId, text: instruction, role: authentic ? 'user' : 'system',
    createdAtMs: now, attachments: prepared.attachments,
  }, digest(messagePayload(request)), replyToMessageId)
  const quotedItem = authentic && quotedItemId ? saveMessageItemQuote(db, sessionId, messageId, quotedItemId, now) : undefined
  const message = quotedItem ? { ...inserted, quotedItem } : inserted
  if (authentic && text.trim() && !options.skipMemoryDistillation) recordHumanMemoryMessage(db, messageId)
  if (options.routerForward && subsessionRouterSchemaAvailable(db)) {
    db.prepare(`
      INSERT INTO task_thread_router_forwards (message_id, session_id, primary_message_id, router_turn_id, created_at_ms)
      VALUES (?, ?, ?, ?, ?)
    `).run(messageId, sessionId, options.routerForward.primaryMessageId, options.routerForward.routerTurnId, now)
  }
  bindAttachments(db, attachmentIds, sessionId, messageId, turn.id, now)
  storeTurnInput(db, turn, {
    instruction, attachmentIds, desktop: options.desktop ?? desktop, allowDesktop: options.desktopEnabled,
    replyToMessageId, quotedItemId: authentic ? quotedItemId : undefined, routing: options.routing,
  })
  return { message, turn }
}

function onHumanThreadMessageAdmitted(db: DatabaseSync, sessionId: string, now: number, skipStaleCards = false) {
  const staleCards = skipStaleCards ? [] : markThreadCardsStale(db, sessionId, now)
  if (!supervisorSchemaAvailable(db)) return { resolvedCheckins: undefined, staleCards }
  db.prepare(`
    UPDATE task_threads SET consecutive_auto_replies = 0
    WHERE session_id = ? AND consecutive_auto_replies <> 0
  `).run(sessionId)
  return {
    resolvedCheckins: resolveThreadCheckinsInTransaction(db, sessionId, 'replied', now),
    staleCards,
  }
}

export function admitTaskThreadMessage(db: DatabaseSync, sessionId: string, request: TaskThreadMessageRequest, options: AdmissionOptions) {
  return transaction(db, () => admitTaskThreadMessageInTransaction(db, sessionId, request, options))
}

export function admitTaskThreadMessageInTransaction(db: DatabaseSync, sessionId: string, request: TaskThreadMessageRequest, options: AdmissionOptions) {
  const raw = db.prepare('SELECT launch_state, title, creation_key, routing_mode, pinned_model, pinned_thought_level FROM task_threads WHERE session_id = ?')
    .get(sessionId)
  if (!raw) return { result: 'missing' } as const
  const old = db.prepare('SELECT * FROM messages WHERE session_id = ? AND local_id = ?').get(sessionId, request.localId)
  if (old) {
    if (old.payload_hash !== digest(messagePayload(request))) return { result: 'conflict' } as const
    const message = timelineMessageFrom(db, old)
    return { result: 'existing', message, turn: message.turnId ? findTask(db, message.turnId) ?? null : null } as const
  }
  if (raw.launch_state === 'cancelled') return { result: 'cancelled' } as const
  if (request.quotedItemId) {
    if (request.replyToMessageId || !findTaskThreadItem(db, sessionId, request.quotedItemId)) {
      return { result: 'invalid_quoted_item' } as const
    }
  }
  const prepared = prepareMessage(db, sessionId, request, options.maxPromptBytes)
  if (prepared.result !== 'valid') return prepared
  if (request.interrupt) {
    const active = db.prepare(`
      SELECT t.id, t.generation, t.execution_status FROM turns t JOIN turn_inputs i ON i.turn_id=t.id
      JOIN messages origin ON origin.id=t.user_message_id
      WHERE t.session_id=? AND t.source='worker' AND coalesce(i.operation_kind,'message')='message'
        AND origin.seq > coalesce(json_extract(i.context,'$.workerStopSeq'),0)
        AND (t.execution_status='running' OR (t.execution_status='cancelling' AND (
          t.reason = '后台任务或审批超时'
          OR EXISTS (SELECT 1 FROM steer_queue q WHERE q.target_turn_id=t.id AND q.expected_generation=t.generation AND q.status='pending')
        )))
      ORDER BY t.rowid DESC LIMIT 1
    `).get(sessionId)
    if (active) {
      const turnId = String(active.id)
      const inserted = insertTimelineMessage(db, {
        id: randomUUID(), sessionId, turnId, localId: request.localId, role: 'user', text: request.text ?? '',
        createdAtMs: options.now, attachments: prepared.attachments,
      }, digest(messagePayload(request)), request.replyToMessageId)
      const quotedItem = request.quotedItemId ? saveMessageItemQuote(db, sessionId, inserted.id, request.quotedItemId, options.now) : undefined
      const message = quotedItem ? { ...inserted, quotedItem } : inserted
      bindAttachments(db, request.attachmentIds ?? [], sessionId, message.id, turnId, options.now)
      if (message.text.trim() && !options.skipMemoryDistillation) recordHumanMemoryMessage(db, message.id)
      if (options.routerForward && subsessionRouterSchemaAvailable(db)) {
        db.prepare(`
          INSERT INTO task_thread_router_forwards (message_id, session_id, primary_message_id, router_turn_id, created_at_ms)
          VALUES (?, ?, ?, ?, ?)
        `).run(message.id, sessionId, options.routerForward.primaryMessageId, options.routerForward.routerTurnId, options.now)
      }
      const cancellation = cancelTaskInTransaction(db, sessionId, turnId, Number(active.generation), options.now, {
        instruction: message.text.trim() || '请处理这条消息中的附件。', sourceMessageSeq: message.seq,
        sourceMessageId: message.id, kind: 'append', workerOnly: true,
      })
      if (!cancellation) throw new Error('thread_interrupt_conflict')
      const { resolvedCheckins, staleCards } = onHumanThreadMessageAdmitted(db, sessionId, options.now, options.skipStaleCards)
      return { result: 'created', turn: cancellation.task, message, resolvedCheckins,
        ...(staleCards.length > 0 && { staleCards }),
        ...(active.execution_status === 'running' && { cancellation }) } as const
    }
  }
  const recommendedArm = raw.routing_mode !== 'pinned' && raw.launch_state === 'pending'
    ? readRecommendedThreadArm(db, raw.creation_key)
    : undefined
  const routing = threadRoutingInput({
    routingMode: raw.routing_mode === 'pinned' ? 'pinned' : 'auto',
    model: typeof raw.pinned_model === 'string' ? raw.pinned_model : null,
    thoughtLevel: typeof raw.pinned_thought_level === 'string' ? raw.pinned_thought_level : null,
  }, recommendedArm)
  const result = insertThreadMessage(db, sessionId, String(raw.title), request, { ...options, routing }, prepared)
  if (raw.launch_state === 'pending') {
    db.prepare(`
      UPDATE task_threads SET launch_state = 'started', initial_turn_id = ?, version = version + 1,
        last_active_at_ms = max(last_active_at_ms, ?), updated_at_ms = max(updated_at_ms, ?)
      WHERE session_id = ? AND launch_state = 'pending'
    `).run(result.turn.id, options.now, options.now, sessionId)
  }
  const chainId = ensureTaskChain(db, result.turn)
  const waitsSuperseded = supersedeTakeoverWaits(db, { chainId, sessionId }, options.now) > 0
  const { resolvedCheckins, staleCards } = onHumanThreadMessageAdmitted(db, sessionId, options.now, options.skipStaleCards)
  return { result: 'created', ...result, waitsSuperseded, resolvedCheckins, ...(staleCards.length > 0 && { staleCards }) } as const
}

function inheritedContext(db: DatabaseSync, primaryId: string, sourceId: string, upper?: number) {
  const source = db.prepare('SELECT id, seq, role, kind, turn_id FROM messages WHERE id = ? AND session_id = ?')
    .get(sourceId, primaryId)
  if (!source || !canReplyToMessage({ role: String(source.role), kind: source.kind === null ? null : String(source.kind) })
    || Number(source.seq) > (upper ?? Number.MAX_SAFE_INTEGER)) return
  if (isMessageForgottenOrSuppressed(db, sourceId)) return
  if (supervisorSchemaAvailable(db) && db.prepare('SELECT 1 FROM task_thread_checkins WHERE message_id = ?').get(sourceId)) return
  const batch = source.role === 'user' ? findRouterBatch(db, primaryId, sourceId) : undefined
  const related = source.role === 'user' ? db.prepare(`
    SELECT max(m.seq) AS seq FROM messages m JOIN turns t ON t.id = m.turn_id
    WHERE t.user_message_id = ? AND m.session_id = ? AND m.seq <= ? AND m.role = 'assistant' AND (m.kind IS NULL OR m.kind <> 'receipt')
  `).get(batch?.rootId ?? sourceId, primaryId, upper ?? Number.MAX_SAFE_INTEGER)?.seq : null
  const watermark = Math.min(upper ?? Number.MAX_SAFE_INTEGER, Math.max(Number(source.seq), batch?.highSeq ?? 0, Number(related ?? 0)))
  const rootId = batch?.rootId ?? (source.role === 'assistant' && source.turn_id
    ? String((db.prepare('SELECT user_message_id FROM turns WHERE id = ?').get(source.turn_id) as { user_message_id?: string } | undefined)?.user_message_id ?? sourceId)
    : sourceId)
  const sourceExchangeOrder = db.prepare(`
    SELECT e.settled_order AS settled_order
    FROM archived_exchanges e
    WHERE e.session_id = ? AND e.user_message_id = ? AND e.settled_seq <= ?
    LIMIT 1
  `).get(primaryId, rootId, watermark)?.settled_order
  const sourceTurnOrder = typeof sourceExchangeOrder === 'number' && Number.isSafeInteger(sourceExchangeOrder) ? undefined : db.prepare(`
    SELECT CAST(json_extract(ti.context, '$.maxSettledOrder') AS INTEGER) AS settled_order
    FROM turns t
    JOIN turn_inputs ti ON ti.turn_id = t.id
    WHERE t.session_id = ? AND (t.id = ? OR t.user_message_id = ?)
      AND json_valid(ti.context)
      AND json_type(ti.context, '$.maxSettledOrder') = 'integer'
    ORDER BY t.rowid ASC
    LIMIT 1
  `).get(primaryId, source.turn_id ?? null, rootId)?.settled_order
  const forkSettledOrder = typeof sourceExchangeOrder === 'number' && Number.isSafeInteger(sourceExchangeOrder)
    ? sourceExchangeOrder
    : typeof sourceTurnOrder === 'number' && Number.isSafeInteger(sourceTurnOrder)
      ? sourceTurnOrder
      : undefined
  const sourceSeq = Number(source.seq)
  const rawPreceding = threadTranscript(db, primaryId, 10, sourceSeq)
    .filter(({ role, kind }) => role !== 'system' && kind !== 'receipt')
  const rawAnswer = typeof related === 'number' && related > sourceSeq ? threadTranscript(db, primaryId, 1, related) : []
  const questionSeq = source.role === 'assistant' && db.prepare(`
    SELECT m.seq FROM turns t JOIN messages m ON m.id = t.user_message_id
    WHERE t.id = ? AND m.session_id = ? AND m.seq < ? AND m.role = 'user'
  `).get(source.turn_id ?? null, primaryId, sourceSeq)?.seq
  const rawQuestion = typeof questionSeq === 'number' ? threadTranscript(db, primaryId, 1, questionSeq)[0]
    : source.role === 'assistant' && source.kind !== 'scheduled_reminder' ? rawPreceding.findLast(({ role }) => role === 'user') : undefined
  const unsuppressed = filterUnsuppressedMessageIds(db, [
    ...rawPreceding.map(({ id }) => id),
    ...rawAnswer.map(({ id }) => id),
    ...(rawQuestion ? [rawQuestion.id] : []),
  ])
  const isClean = (id: string) => unsuppressed.has(id) && !isMessageForgottenOrSuppressed(db, id)
  const preceding = rawPreceding.filter(({ id }) => isClean(id))
  const answer = rawAnswer.filter(({ id }) => isClean(id))
  const question = rawQuestion && isClean(rawQuestion.id)
    ? rawQuestion
    : typeof questionSeq !== 'number' && source.role === 'assistant' && source.kind !== 'scheduled_reminder'
      ? preceding.findLast(({ role }) => role === 'user')
      : undefined
  const messages = [...preceding, ...answer]
  if (question && !messages.some(({ id }) => id === question.id)) messages.unshift(question)
  const chosen = (seq: number) => seq === sourceSeq || seq === related || seq === question?.seq
  const bounded = messages.map(({ id, seq, role, text, provenance }) => ({
    id, seq, role, provenance, text: limitBytes(text, chosen(seq) ? 2048 : 512),
  }))
  const selected = bounded.filter(({ seq }) => chosen(seq))
  const history = bounded.filter(({ seq }) => !chosen(seq))
  return JSON.stringify({
    sourceSessionId: primaryId,
    fromMessageId: sourceId,
    watermark,
    ...(forkSettledOrder !== undefined && { forkSettledOrder }),
    selected,
    history,
  })
}

export function taskThreadSource(db: DatabaseSync, primaryId: string, id: string, byMessage: boolean) {
  const column = byMessage ? 'source_message_id' : 'session_id'
  const existing = db.prepare('SELECT session_id, inherited_context FROM task_threads WHERE primary_session_id = ? AND '
    + column + ' = ?' + (byMessage ? " AND launch_state <> 'cancelled'" : '') + ' ORDER BY rowid LIMIT 1').get(primaryId, id)
  const sanitizedExisting = typeof existing?.inherited_context === 'string'
    ? sanitizeInheritedContext(db, existing.inherited_context)
    : undefined
  const context = sanitizedExisting ?? (byMessage ? inheritedContext(db, primaryId, id) : null)
  if (!existing && !context) return
  const selected: unknown = typeof context === 'string' ? JSON.parse(context).selected : []
  return taskSourceSchema.parse({ sessionId: existing?.session_id ?? null, selected })
}

function creationResult(db: DatabaseSync, primaryId: string, sessionId: string, initialTurnId: string | null, now: number) {
  const thread = findTaskThread(db, sessionId, primaryId, now)
  if (!thread) throw new Error('子任务会话数据不完整')
  if (initialTurnId === null) {
    return { result: 'existing', taskThread: thread, turn: null, message: null } as const
  }
  const turn = findTask(db, initialTurnId)
  const row = turn && db.prepare('SELECT * FROM messages WHERE id = ?').get(turn.userMessageId)
  if (!turn || !row) throw new Error('子任务会话数据不完整')
  return { result: 'existing', taskThread: thread, turn, message: timelineMessageFrom(db, row) } as const
}

export function existingTaskThreadFromSource(db: DatabaseSync, primaryId: string, messageId: string, now: number) {
  const row = db.prepare(`
    SELECT session_id, initial_turn_id FROM task_threads
    WHERE primary_session_id = ? AND source_message_id = ? AND launch_state <> 'cancelled' ORDER BY rowid LIMIT 1
  `).get(primaryId, messageId)
  if (row) {
    return creationResult(db, primaryId, String(row.session_id),
      typeof row.initial_turn_id === 'string' ? row.initial_turn_id : null, now)
  }
  if (supervisorSchemaAvailable(db)) {
    const checkin = db.prepare(`
      SELECT tt.session_id, tt.initial_turn_id
      FROM task_thread_checkins c
      JOIN task_threads tt ON tt.session_id = c.thread_session_id
      WHERE c.primary_session_id = ? AND c.message_id = ? AND tt.launch_state <> 'cancelled'
      LIMIT 1
    `).get(primaryId, messageId)
    if (checkin) {
      return creationResult(db, primaryId, String(checkin.session_id),
        typeof checkin.initial_turn_id === 'string' ? checkin.initial_turn_id : null, now)
    }
  }
}

export function existingTaskThreadCreation(db: DatabaseSync, primaryId: string, request: TaskThreadCreate, origin: ThreadOrigin, now: number) {
  const key = origin.key
  const base = [...messagePayload(request), request.title ?? null, request.cwd ?? null, request.fromMessageId ?? null, origin.brief ?? null]
  const fingerprint = digest(request.config === undefined ? base : [...base, {
    routingMode: request.config.routingMode ?? null,
    model: request.config.model ?? null,
    thoughtLevel: request.config.thoughtLevel ?? null,
  }])
  const old = db.prepare('SELECT * FROM task_threads WHERE primary_session_id = ? AND creation_key = ?').get(primaryId, key)
  if (!old) return { result: 'new', key, fingerprint } as const
  if (old.creation_digest !== fingerprint) return { result: 'conflict' } as const
  return creationResult(db, primaryId, String(old.session_id),
    typeof old.initial_turn_id === 'string' ? old.initial_turn_id : null, now)
}

type CreationExisting<Defer extends boolean> = Defer extends true
  ? { result: 'existing'; taskThread: TaskThread; turn: TurnV2 | null; message: MessageV2 | null }
  : { result: 'existing'; taskThread: TaskThread; turn: TurnV2; message: MessageV2 }
type CreationCreated<Defer extends boolean> = Defer extends true
  ? { result: 'created'; taskThread: TaskThread; anchor: MessageV2; turn: null; message: null }
  : { result: 'created'; taskThread: TaskThread; anchor: MessageV2; turn: TurnV2; message: MessageV2 }
type CreationFailure = { result: 'conflict' | 'invalid_reply_target' | 'invalid_attachment' | 'prompt_too_large' | 'invalid_model' | 'invalid_thought' | 'invalid_config' }

export function createTaskThreadInTransaction(
  db: DatabaseSync, primaryId: string, request: TaskThreadCreate,
  options: AdmissionOptions & { deferStart: true }, origin: ThreadOrigin, canonicalCwd?: string,
): CreationCreated<true> | CreationExisting<true> | CreationFailure
export function createTaskThreadInTransaction(
  db: DatabaseSync, primaryId: string, request: TaskThreadCreate,
  options: AdmissionOptions & { deferStart?: false }, origin: ThreadOrigin, canonicalCwd?: string,
): CreationCreated<false> | CreationExisting<false> | CreationFailure
export function createTaskThreadInTransaction(db: DatabaseSync, primaryId: string, request: TaskThreadCreate,
  options: AdmissionOptions, origin: ThreadOrigin, canonicalCwd = request.cwd): CreationCreated<boolean> | CreationExisting<boolean> | CreationFailure {
  const { now } = options
  const existing = existingTaskThreadCreation(db, primaryId, request, origin, now)
  if (existing.result !== 'new') return existing
  if (request.replyToMessageId) return { result: 'invalid_reply_target' } as const
  const context = request.fromMessageId && inheritedContext(db, primaryId, request.fromMessageId, origin.watermark)
  if (request.fromMessageId && !context) return { result: 'invalid_reply_target' } as const
  let config: TaskThreadModelConfig = { routingMode: 'auto', model: null, thoughtLevel: null }
  if (request.config !== undefined) {
    const resolved = resolveThreadModelConfig(db, config, request.config)
    if (resolved.result !== 'ok') return { result: resolved.result } as const
    config = resolved.config
  }
  const title = request.title ?? '新任务'
  const prepared = prepareMessage(db, primaryId, request, options.maxPromptBytes)
  if (prepared.result !== 'valid') return prepared
  const session = createSession(db, title, now)
  const anchor = insertMessageV2(db, {
    id: randomUUID(), sessionId: primaryId, turnId: null, localId: null, text: title, role: 'system',
    kind: 'task_thread_anchor', createdAtMs: now, attachments: [],
  })
  if (options.deferStart) {
    db.prepare(`
      INSERT INTO task_threads (
        session_id, primary_session_id, anchor_message_id, title, cwd, branch_label, latest_preview,
        last_active_at_ms, created_at_ms, updated_at_ms, creation_key, creation_digest,
        source_message_id, inherited_context, initial_turn_id, needs_title,
        launch_state, initial_brief, routing_mode, pinned_model, pinned_thought_level
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'pending', ?, ?, ?, ?)
    `).run(session.id, primaryId, anchor.id!, title, canonicalCwd ?? null, origin.branchLabel ?? null,
      origin.brief ? origin.brief.slice(0, 1024) : null, now, now, now, existing.key, existing.fingerprint,
      request.fromMessageId ?? null, context || null, Number(!request.title), origin.brief ?? null,
      config.routingMode, config.model, config.thoughtLevel)
    const taskThread = findTaskThread(db, session.id, primaryId, now)
    if (!taskThread) throw new Error('子任务会话创建失败')
    return { result: 'created', taskThread, anchor: timelineMessageFrom(db, anchor), turn: null, message: null } as const
  }
  const routing = threadRoutingInput(config)
  const result = insertThreadMessage(db, session.id, title, request, { ...options, routing }, prepared, origin.brief)
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= taskThreadsV2Version) {
    db.prepare(`
      INSERT INTO task_threads (
        session_id, primary_session_id, anchor_message_id, title, cwd, branch_label, last_active_at_ms, created_at_ms, updated_at_ms,
        creation_key, creation_digest, source_message_id, inherited_context, initial_turn_id, needs_title,
        launch_state, initial_brief, routing_mode, pinned_model, pinned_thought_level
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'started', ?, ?, ?, ?)
    `).run(session.id, primaryId, anchor.id!, title, canonicalCwd ?? null, origin.branchLabel ?? null, now, now, now,
      existing.key, existing.fingerprint, request.fromMessageId ?? null, context || null, result.turn.id, Number(!request.title),
      origin.brief ?? null, config.routingMode, config.model, config.thoughtLevel)
  } else {
    db.prepare(`
      INSERT INTO task_threads (
        session_id, primary_session_id, anchor_message_id, title, cwd, branch_label, last_active_at_ms, created_at_ms, updated_at_ms,
        creation_key, creation_digest, source_message_id, inherited_context, initial_turn_id, needs_title
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(session.id, primaryId, anchor.id!, title, canonicalCwd ?? null, origin.branchLabel ?? null, now, now, now,
      existing.key, existing.fingerprint, request.fromMessageId ?? null, context || null, result.turn.id, Number(!request.title))
  }
  ensureTaskChain(db, result.turn)
  const taskThread = findTaskThread(db, session.id, primaryId, now)
  if (!taskThread) throw new Error('子任务会话创建失败')
  return { result: 'created', taskThread, anchor: timelineMessageFrom(db, anchor), ...result } as const
}

export function startTaskThreadInTransaction(
  db: DatabaseSync,
  primaryId: string,
  sessionId: string,
  request: TaskThreadStartRequest,
  options: AdmissionOptions & { directory?: (cwd: string) => { cwd: string; branchLabel: string | null } },
) {
  return transaction(db, () => {
    const raw = db.prepare('SELECT * FROM task_threads WHERE session_id = ? AND primary_session_id = ?').get(sessionId, primaryId)
    if (!raw) return { result: 'missing' } as const
    if (raw.launch_state === 'cancelled') return { result: 'cancelled' } as const
    if (raw.launch_state === 'started') {
      return creationResult(db, primaryId, sessionId, typeof raw.initial_turn_id === 'string' ? raw.initial_turn_id : null, options.now)
    }
    const project = request.cwd !== undefined ? options.directory?.(request.cwd) : undefined
    const nextCwd = project ? project.cwd : typeof raw.cwd === 'string' ? raw.cwd : null
    const nextBranch = project ? project.branchLabel : typeof raw.branch_label === 'string' ? raw.branch_label : null
    let nextConfig: TaskThreadModelConfig = {
      routingMode: raw.routing_mode === 'pinned' ? 'pinned' : 'auto',
      model: typeof raw.pinned_model === 'string' ? raw.pinned_model : null,
      thoughtLevel: typeof raw.pinned_thought_level === 'string' ? raw.pinned_thought_level : null,
    }
    if (request.config !== undefined && (request.config.model || request.config.thoughtLevel || request.config.routingMode)) {
      const resolved = resolveThreadModelConfig(db, nextConfig, request.config)
      if (resolved.result !== 'ok') return { result: resolved.result } as const
      nextConfig = resolved.config
    }
    const startReq: PrimaryMessageRequest = { localId: 'start:' + sessionId, text: '' }
    const prepared = prepareMessage(db, sessionId, startReq, options.maxPromptBytes)
    if (prepared.result !== 'valid') return prepared
    const recommendedArm = nextConfig.routingMode === 'auto'
      ? readRecommendedThreadArm(db, raw.creation_key)
      : undefined
    const routing = threadRoutingInput(nextConfig, recommendedArm)
    const brief = typeof raw.initial_brief === 'string' ? raw.initial_brief : undefined
    const result = insertThreadMessage(db, sessionId, String(raw.title), startReq, { ...options, routing }, prepared, brief)
    db.prepare(`
      UPDATE task_threads
      SET launch_state = 'started', initial_turn_id = ?, cwd = ?, branch_label = ?,
        routing_mode = ?, pinned_model = ?, pinned_thought_level = ?,
        version = version + 1, last_active_at_ms = max(last_active_at_ms, ?), updated_at_ms = max(updated_at_ms, ?)
      WHERE session_id = ? AND launch_state = 'pending'
    `).run(result.turn.id, nextCwd, nextBranch, nextConfig.routingMode, nextConfig.model, nextConfig.thoughtLevel,
      options.now, options.now, sessionId)
    ensureTaskChain(db, result.turn)
    const taskThread = findTaskThread(db, sessionId, primaryId, options.now)
    if (!taskThread) throw new Error('子任务会话启动失败')
    return { result: 'started', taskThread, ...result } as const
  })
}

export function admitTaskThreadCompact(
  db: DatabaseSync,
  primaryId: string,
  sessionId: string,
  request: TaskThreadCompactRequest,
  options: Pick<AdmissionOptions, 'now' | 'runEpoch'>,
) {
  return transaction(db, () => {
    const raw = db.prepare('SELECT launch_state, title, routing_mode, pinned_model, pinned_thought_level FROM task_threads WHERE session_id = ? AND primary_session_id = ?')
      .get(sessionId, primaryId)
    if (!raw) return { result: 'missing' } as const
    const instructions = request.instructions?.trim() ?? ''
    const payloadHash = digest(['compact', instructions])
    const old = db.prepare('SELECT * FROM messages WHERE session_id = ? AND local_id = ?').get(sessionId, request.localId)
    if (old) {
      if (old.payload_hash !== payloadHash) return { result: 'conflict' } as const
      const message = timelineMessageFrom(db, old)
      return { result: 'existing', message, turn: message.turnId ? findTask(db, message.turnId) ?? null : null } as const
    }
    if (raw.launch_state !== 'started') return { result: 'not_started' } as const
    const activeTurn = db.prepare(`
      SELECT 1 FROM turns WHERE session_id = ? AND execution_status IN ('queued','running','cancelling') LIMIT 1
    `).get(sessionId)
    if (activeTurn) return { result: 'busy' } as const
    const routing = threadRoutingInput({
      routingMode: raw.routing_mode === 'pinned' ? 'pinned' : 'auto',
      model: typeof raw.pinned_model === 'string' ? raw.pinned_model : null,
      thoughtLevel: typeof raw.pinned_thought_level === 'string' ? raw.pinned_thought_level : null,
    })
    const messageId = randomUUID()
    const watermark = Number(db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM messages WHERE session_id = ?')
      .get(sessionId)?.seq) + 1
    const turn = insertTask(db, {
      sessionId, userMessageId: messageId, source: 'worker', title: String(raw.title),
      inputWatermarkSeq: watermark, memoryRevision: memoryRevision(db), runEpoch: options.runEpoch, now: options.now,
    })
    const text = instructions ? '/compact ' + instructions : '/compact'
    const message = insertTimelineMessage(db, {
      id: messageId, turnId: turn.id, sessionId, localId: request.localId, text, role: 'system',
      createdAtMs: options.now, attachments: [],
    }, payloadHash)
    storeTurnInput(db, turn, {
      instruction: instructions, attachmentIds: [], desktop: false, allowDesktop: false,
      allowWorkbenchTools: false, routing, operationKind: 'compact',
    })
    const chainId = ensureTaskChain(db, turn)
    const waitsSuperseded = supersedeTakeoverWaits(db, { chainId, sessionId }, options.now) > 0
    return { result: 'created', message, turn, waitsSuperseded } as const
  })
}
