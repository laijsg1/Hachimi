import type { DatabaseSync } from 'node:sqlite'
import type { MemoryCategory, MemoryItem } from '@hachimi/protocol'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { resolveModelTier } from '../observability-types.ts'
import type { ModelTierDiagnostic, ResolvedModelTier, RouterFailureCause } from '../observability-types.ts'
import { readAmbientAlertPushPreview } from './ambient-alert-meta.ts'
import type { AmbientAlertPushPreview } from './ambient-alert-meta.ts'
import { transaction } from './database.ts'
import { activeMemoryItems, memoryRevision } from './memory-items.ts'
import type { PushOutcome } from './outbox.ts'
import { admitPrimaryMessage } from './primary-admission.ts'
import { claimTask, completeTask } from './primary-tasks.ts'
import { saveState } from './runtime-state.ts'
import { insertTimelineMessage } from './sessions.ts'
import { supervisorSchemaAvailable } from './migration-subsession-supervisor.ts'
import { createTaskThreadInTransaction } from './task-thread-admission.ts'
import { initializePrimary } from './workbench-state.ts'

export function readEvaluationAttempts(db: DatabaseSync, turnId: string) {
  return db.prepare('SELECT model_id, thought_level, routing_mode, provider_version, attempt_no FROM model_arm_attempts WHERE turn_id = ? ORDER BY attempt_no').all(turnId)
}

export function readEvaluationWatchSources(db: DatabaseSync, watchId: string) {
  return db.prepare('SELECT source_grant_id, source_object_id FROM watch_sources WHERE watch_id = ? ORDER BY source_object_id')
    .all(watchId).map((row) => ({ grantId: String(row.source_grant_id), objectId: String(row.source_object_id) }))
}

export function readEvaluationNoticeCounts(db: DatabaseSync) {
  return {
    noticeCount: Number(db.prepare('SELECT count(*) AS n FROM ambient_notices').get()?.n),
    outboxCount: Number(db.prepare("SELECT count(*) AS n FROM delivery_outbox WHERE kind = 'ambient'").get()?.n),
  }
}

export function readEvaluationWatchAnchor(db: DatabaseSync, watchId: string) {
  const row = db.prepare('SELECT user_context_anchor FROM watch_items WHERE id = ?').get(watchId)
  const value: unknown = row ? JSON.parse(String(row.user_context_anchor)) : null
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.every((part): part is string => typeof part === 'string')) return value.join('\n')
  return null
}

type Seed = { id: string; category: MemoryCategory; factKey: string; content: string; handle?: string }

export function seedMemoryRows(db: DatabaseSync, items: readonly Seed[], now: number) {
  const insert = db.prepare(`INSERT INTO memory_items (id,handle,category,fact_key,content,status,created_revision,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,'active',1,?,?)`)
  // The production allocation trigger assigns the stable handle when a seed has none.
  for (const item of items) insert.run(item.id, item.handle ?? null, item.category, item.factKey, item.content, now, now)
}

export function seedEvaluationMemoryTurn(db: DatabaseSync, sessionId: string, userText: string,
  adjacentAssistantText: string | undefined, now: number) {
  const runEpoch = randomUUID()
  if (adjacentAssistantText) insertTimelineMessage(db, { id: randomUUID(), sessionId, turnId: null, localId: null,
    role: 'assistant', text: adjacentAssistantText, attachments: [], createdAtMs: now - 1 })
  const admitted = admitPrimaryMessage(db, sessionId, { localId: randomUUID(), text: userText },
    { runEpoch, now, deterministic: false, desktop: false, maxPromptBytes: 128 * 1024 })
  if (admitted.result !== 'created') throw new Error('memory_eval_admission_failed')
  const task = claimTask(db, sessionId, 'router', runEpoch, now + 1000)
  if (!task || !completeTask(db, task, 'completed', now + 1001, null)) throw new Error('memory_eval_settlement_failed')
}

export function readEvaluationMemoryEdits(db: DatabaseSync, since: number) {
  return db.prepare(`SELECT e.op,e.item_id AS target,i.category,i.fact_key AS factKey,i.content
    FROM memory_events e JOIN memory_items i ON i.id=coalesce(e.successor_id,e.item_id)
    WHERE e.revision>? ORDER BY e.id`).all(since) as { op: string; target: string; category: MemoryCategory; factKey: string; content: string }[]
}

export function readEvaluationMemoryStatusCounts(db: DatabaseSync) {
  const rows = db.prepare('SELECT status, count(*) AS cnt FROM memory_items GROUP BY status').all() as { status: string; cnt: number }[]
  const count = (status: string) => Number(rows.find((r) => r.status === status)?.cnt ?? 0)
  return { active: count('active'), superseded: count('superseded'), forgotten: count('forgotten') }
}

export function readEvaluationCommittedSteers(db: DatabaseSync, targetTurnId: string, expectedGeneration: number) {
  return db.prepare(`
    SELECT instruction, kind, status, successor_turn_id FROM steer_queue
    WHERE target_turn_id = ? AND expected_generation = ? AND status IN ('pending', 'dispatching', 'consumed')
    ORDER BY rowid ASC
  `).all(targetTurnId, expectedGeneration).map((row) => ({
    instruction: String(row.instruction ?? ''),
    kind: String(row.kind ?? 'steer'),
    status: String(row.status ?? ''),
    successorTurnId: typeof row.successor_turn_id === 'string' ? row.successor_turn_id : null,
  }))
}

export function readEvaluationSteerSuccessor(db: DatabaseSync, targetTurnId: string, expectedGeneration: number) {
  const row = db.prepare(`
    SELECT successor_turn_id FROM steer_queue
    WHERE target_turn_id = ? AND expected_generation = ? AND successor_turn_id IS NOT NULL
    ORDER BY rowid DESC LIMIT 1
  `).get(targetTurnId, expectedGeneration)
  return typeof row?.successor_turn_id === 'string' ? row.successor_turn_id : null
}

export function readEvaluationPermissionRequests(db: DatabaseSync, turnId: string) {
  return db.prepare(`
    SELECT id, tool_call_id, action, target_summary, status, selected_option_id
    FROM permission_requests WHERE turn_id = ? ORDER BY rowid ASC
  `).all(turnId).map((row) => ({
    id: String(row.id),
    toolCallId: String(row.tool_call_id),
    action: String(row.action),
    targetSummary: row.target_summary === null ? null : String(row.target_summary),
    status: String(row.status),
    selectedOptionId: row.selected_option_id === null ? null : String(row.selected_option_id),
  }))
}

export function readEvaluationOperationReceipts(db: DatabaseSync, turnId: string) {
  return db.prepare(`
    SELECT id, tool_call_id, target_summary, status FROM operation_receipts WHERE turn_id = ? ORDER BY rowid ASC
  `).all(turnId).map((row) => ({
    id: String(row.id),
    toolCallId: String(row.tool_call_id),
    targetSummary: row.target_summary === null ? null : String(row.target_summary),
    status: String(row.status),
  }))
}

const pushKindSchema = z.enum(['permission', 'scheduled_reminder', 'done', 'heartbeat', 'ambient'])
const pushStatusSchema = z.enum(['pending', 'sending', 'delivered', 'skipped', 'failed', 'unknown'])
const pushOutcomeSchema = z.discriminatedUnion('result', [
  z.object({ result: z.literal('sent'), tokens: z.int() }),
  z.object({ result: z.literal('partial'), tokens: z.int(), delivered: z.int(), reason: z.string() }),
  z.object({ result: z.literal('suppressed'), reason: z.string() }),
  z.object({ result: z.literal('no_tokens') }),
  z.object({ result: z.literal('failed'), reason: z.string() }),
])
const pushDeliveryRowSchema = z.object({
  id: z.string(),
  kind: pushKindSchema,
  session_id: z.string(),
  dedupe_key: z.string(),
  payload: z.string(),
  status: pushStatusSchema,
  attempts: z.int(),
  created_at_ms: z.int(),
  delivered_at_ms: z.int().nullable(),
  next_attempt_at_ms: z.int(),
  outcome: z.string().nullable(),
})
const pushPayloadMetaSchema = z.object({
  variant: z.literal('alert').optional(),
  taskSessionId: z.string().optional(),
  sourceLabel: z.string().optional(),
})

export type EvaluationPushDeliveryFilter = {
  kind?: z.infer<typeof pushKindSchema>
  sessionId?: string
  dedupeKey?: string
}

export type EvaluationPushDelivery = {
  id: string
  kind: z.infer<typeof pushKindSchema>
  sessionId: string
  dedupeKey: string
  status: z.infer<typeof pushStatusSchema>
  attempts: number
  createdAtMs: number
  deliveredAtMs: number | null
  nextAttemptAtMs: number
  outcome: PushOutcome | null
  reason: string | null
  suppressedReason: string | null
  lastError: string | null
  variant: 'alert' | null
  taskSessionId: string | null
  sourceLabel: string | null
  alertPreview: AmbientAlertPushPreview | null
}

function parseJsonSafe(raw: string | null): unknown {
  if (raw === null) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

export function readEvaluationPushDeliveriesFromDb(
  db: DatabaseSync,
  filter?: EvaluationPushDeliveryFilter,
): EvaluationPushDelivery[] {
  const kind = filter?.kind ?? null
  const sessionId = filter?.sessionId ?? null
  const dedupeKey = filter?.dedupeKey ?? null
  const rows = db.prepare(`
    SELECT id, kind, session_id, dedupe_key, payload, status, attempts, created_at_ms, delivered_at_ms, next_attempt_at_ms, outcome
    FROM delivery_outbox
    WHERE (? IS NULL OR kind = ?)
      AND (? IS NULL OR session_id = ?)
      AND (? IS NULL OR dedupe_key = ?)
    ORDER BY created_at_ms ASC, rowid ASC
  `).all(kind, kind, sessionId, sessionId, dedupeKey, dedupeKey)

  return rows.map((rawRow) => {
    const row = pushDeliveryRowSchema.parse(rawRow)
    const parsedPayload = pushPayloadMetaSchema.safeParse(parseJsonSafe(row.payload))
    const payloadMeta = parsedPayload.success ? parsedPayload.data : undefined
    const parsedOutcome = pushOutcomeSchema.safeParse(parseJsonSafe(row.outcome))
    const outcome = parsedOutcome.success ? parsedOutcome.data : null
    const variant = row.kind === 'ambient' && payloadMeta?.variant === 'alert' ? 'alert' : null
    const alertPreview = variant === 'alert' ? readAmbientAlertPushPreview(db, row.dedupe_key) ?? null : null
    const suppressedReason = outcome?.result === 'suppressed' ? outcome.reason : null
    const lastError = outcome?.result === 'failed' || outcome?.result === 'partial' ? outcome.reason : null
    const reason = suppressedReason ?? lastError ?? (outcome?.result === 'no_tokens' ? 'no_tokens' : null)

    return {
      id: row.id,
      kind: row.kind,
      sessionId: row.session_id,
      dedupeKey: row.dedupe_key,
      status: row.status,
      attempts: row.attempts,
      createdAtMs: row.created_at_ms,
      deliveredAtMs: row.delivered_at_ms,
      nextAttemptAtMs: row.next_attempt_at_ms,
      outcome,
      reason,
      suppressedReason,
      lastError,
      variant,
      taskSessionId: payloadMeta?.taskSessionId ?? null,
      sourceLabel: payloadMeta?.sourceLabel ?? alertPreview?.sourceLabel ?? null,
      alertPreview,
    }
  })
}

export type EvaluationMemorySeedItem = {
  id: string
  category: MemoryCategory
  factKey: string
  content: string
  handle?: string
  createdAtMs?: number
  updatedAtMs?: number
}

export function seedEvaluationMemoryItemsInDb(
  db: DatabaseSync,
  items: readonly EvaluationMemorySeedItem[],
  now = Date.now(),
): MemoryItem[] {
  return transaction(db, () => {
    const revision = memoryRevision(db)
    const insert = db.prepare(`
      INSERT INTO memory_items (id, handle, category, fact_key, content, status, created_revision, created_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)
    `)
    for (const item of items) {
      const createdAtMs = item.createdAtMs ?? now
      const updatedAtMs = item.updatedAtMs ?? createdAtMs
      insert.run(item.id, item.handle ?? null, item.category, item.factKey, item.content, revision, createdAtMs, updatedAtMs)
    }
    saveState(db, 'memory_migrated', '1')
    return activeMemoryItems(db)
  })
}

export function seedEvaluationTaskThreadInDb(
  db: DatabaseSync,
  input: { title: string; body: string },
  now = Date.now(),
): { sessionId: string } {
  const primaryId = initializePrimary(db, now)
  const runEpoch = randomUUID()
  const created = transaction(db, () => createTaskThreadInTransaction(
    db,
    primaryId,
    { localId: randomUUID(), title: input.title, text: input.body },
    { now, runEpoch, maxPromptBytes: 128 * 1024 },
    { key: 'eval-seed:' + randomUUID() },
  ))
  if (created.result !== 'created') throw new Error('eval_seed_thread_failed:' + created.result)
  const task = claimTask(db, primaryId, 'worker', runEpoch, now + 1)
  if (!task || task.id !== created.turn.id) throw new Error('eval_seed_thread_claim_failed')
  if (!completeTask(db, task, 'completed', now + 2, null, { text: input.body, attachments: [] })) {
    throw new Error('eval_seed_thread_complete_failed')
  }
  if (supervisorSchemaAvailable(db)) {
    db.prepare('DELETE FROM task_thread_supervisor_jobs WHERE source_turn_id = ?').run(task.id)
  }
  db.prepare('DELETE FROM delivery_outbox WHERE dedupe_key = ?').run(task.id)
  return { sessionId: created.taskThread.sessionId }
}

export function countEvaluationActiveSupervisorJobsInDb(db: DatabaseSync): number {
  if (!tableExists(db, 'task_thread_supervisor_jobs')) return 0
  return Number(
    db.prepare("SELECT count(*) AS cnt FROM task_thread_supervisor_jobs WHERE status IN ('pending', 'running')").get()?.cnt ?? 0,
  )
}

export type EvaluationWatchSourceLink = {
  sourceObjectIds: string[]
  sourceGrantId: string
  noticeMessageIds: string[]
}

export function readEvaluationWatchSourcesFromDb(
  db: DatabaseSync,
): Record<string, EvaluationWatchSourceLink> {
  const watches = db.prepare(`
    SELECT id, source_grant_id, source_object_id
    FROM watch_items
    ORDER BY created_at_ms ASC, id ASC
  `).all()
  const sources = db.prepare(`
    SELECT watch_id, source_object_id
    FROM watch_sources
    ORDER BY watch_id ASC, updated_at_ms ASC, source_object_id ASC
  `).all()
  const notices = db.prepare(`
    SELECT watch_id, message_id
    FROM ambient_notices
    ORDER BY rowid ASC
  `).all()

  const result: Record<string, EvaluationWatchSourceLink> = {}
  for (const row of watches) {
    const watchId = String(row.id)
    result[watchId] = {
      sourceGrantId: String(row.source_grant_id),
      sourceObjectIds: [],
      noticeMessageIds: [],
    }
  }
  for (const row of sources) {
    const entry = result[String(row.watch_id)]
    if (!entry) continue
    const objectId = String(row.source_object_id)
    if (!entry.sourceObjectIds.includes(objectId)) entry.sourceObjectIds.push(objectId)
  }
  for (const row of watches) {
    const watchId = String(row.id)
    const entry = result[watchId]
    if (entry && entry.sourceObjectIds.length === 0) {
      entry.sourceObjectIds.push(String(row.source_object_id))
    }
  }
  for (const row of notices) {
    const entry = result[String(row.watch_id)]
    if (!entry) continue
    const messageId = String(row.message_id)
    if (!entry.noticeMessageIds.includes(messageId)) entry.noticeMessageIds.push(messageId)
  }
  return result
}

export type EvaluationRouterDecision = {
  turnId: string
  action: string
  model?: string
  resolvedModel?: string | null
  resolvedTier?: ResolvedModelTier | null
  resolvedThoughtLevel?: string | null
  failureCause?: RouterFailureCause
  failureDetail?: string
  acpDiagnostic?: ModelTierDiagnostic
  raw?: unknown
}

export type EvaluationModelExecution = {
  role: string
  origin: string
  turnId: string | null
  sessionId: string | null
  attemptNo: number | null
  resolvedModel: string | null
  resolvedTier: ResolvedModelTier | null
  thoughtLevel: string | null
  routingMode: string | null
  outcome: string
  startedAtMs: number
}

export type EvaluationSupervisorAutoReply = {
  taskSessionId: string
  count: number
  messageIds: string[]
}

export type EvaluationThreadCheckin = {
  taskSessionId: string
  count: number
}

export type EvaluationHandback = {
  turnId: string
  reason?: string
}

export type EvaluationSupervisorJob = {
  sourceTurnId: string
  threadSessionId: string
  sourceStatus: string
  status: string
  consecutiveAutoReplies: number
}

export type EvaluationAutonomyTrace = {
  routerDecisions: EvaluationRouterDecision[]
  supervisorAutoReplies: EvaluationSupervisorAutoReply[]
  checkins: EvaluationThreadCheckin[]
  handbacks: EvaluationHandback[]
  threadInitialBriefs?: Record<string, string>
  supervisorJobs?: EvaluationSupervisorJob[]
  modelExecutions?: EvaluationModelExecution[]
}

function tableExists(db: DatabaseSync, name: string) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
}

function columnExists(db: DatabaseSync, table: string, column: string) {
  if (!tableExists(db, table)) return false
  const rows = db.prepare(`PRAGMA table_info(${table})`).all()
  return rows.some((row) => row.name === column)
}

const routerFailureCauseValues = new Set<RouterFailureCause>([
  'acp_error',
  'prompt_too_large',
  'watchdog_timeout',
  'silent_empty_pending',
  'circuit_open',
  'fallback_disabled',
  'unreleased_delivery',
  'unknown',
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function asResolvedTier(value: unknown): ResolvedModelTier | null | undefined {
  if (value === 'neon' || value === 'hydrogen') return value
  if (value === null) return null
  return undefined
}

function asRouterFailureCause(value: unknown): RouterFailureCause | undefined {
  return typeof value === 'string' && routerFailureCauseValues.has(value as RouterFailureCause)
    ? (value as RouterFailureCause)
    : undefined
}

function asModelTierDiagnostic(value: unknown): ModelTierDiagnostic | undefined {
  if (!isPlainObject(value) || typeof value.code !== 'string') return undefined
  return value as ModelTierDiagnostic
}

export function readEvaluationAutonomyTraceFromDb(db: DatabaseSync): EvaluationAutonomyTrace {
  const hasUsageAttempts = tableExists(db, 'usage_attempts')
  const decisionRows = tableExists(db, 'router_decisions')
    ? db.prepare(`
      SELECT
        rd.router_turn_id,
        rd.origin_user_message_id,
        rd.phase,
        rd.committed_action,
        rd.target_turn_id,
        rd.target_generation,
        rd.allow_fallback_dispatch,
        rd.action_result_json,
        rd.updated_at_ms,
        ${hasUsageAttempts
          ? `(
            SELECT ua.negotiated_model
            FROM usage_attempts ua
            WHERE ua.turn_id = rd.router_turn_id AND ua.negotiated_model IS NOT NULL
            ORDER BY ua.started_at_ms DESC, ua.rowid DESC
            LIMIT 1
          )`
          : 'NULL'} AS negotiated_model
      FROM router_decisions rd
      ORDER BY rd.updated_at_ms ASC, rd.rowid ASC
    `).all()
    : []

  const routerMetaByTurn = new Map<string, {
    resolvedModel?: string | null
    resolvedTier?: ResolvedModelTier | null
    resolvedThoughtLevel?: string | null
  }>()

  const routerDecisions: EvaluationRouterDecision[] = decisionRows.map((row) => {
    const phase = String(row.phase)
    const committedAction = typeof row.committed_action === 'string' ? row.committed_action : null
    const usageModel = typeof row.negotiated_model === 'string' ? row.negotiated_model : undefined
    const actionResult = typeof row.action_result_json === 'string' ? parseJsonSafe(row.action_result_json) : undefined
    const meta = isPlainObject(actionResult) ? actionResult : undefined
    const metaModel = typeof meta?.resolvedModel === 'string'
      ? meta.resolvedModel
      : meta?.resolvedModel === null ? null : undefined
    const resolvedModel = metaModel !== undefined ? metaModel : usageModel
    const metaTier = asResolvedTier(meta?.resolvedTier)
    const resolvedTier = metaTier !== undefined
      ? metaTier
      : (typeof resolvedModel === 'string' ? resolveModelTier(resolvedModel) : undefined)
    const resolvedThoughtLevel = typeof meta?.resolvedThoughtLevel === 'string'
      ? meta.resolvedThoughtLevel
      : meta?.resolvedThoughtLevel === null ? null : undefined
    const failureCause = asRouterFailureCause(meta?.failureCause)
    const failureDetail = typeof meta?.failureDetail === 'string' ? meta.failureDetail : undefined
    const acpDiagnostic = asModelTierDiagnostic(meta?.acpDiagnostic)
    const model = typeof resolvedModel === 'string' ? resolvedModel : usageModel
    const turnId = String(row.router_turn_id)
    if (resolvedModel !== undefined || resolvedTier !== undefined || resolvedThoughtLevel !== undefined) {
      routerMetaByTurn.set(turnId, { resolvedModel, resolvedTier, resolvedThoughtLevel })
    }
    return {
      turnId,
      action: committedAction ?? phase,
      ...(model !== undefined && { model }),
      ...(resolvedModel !== undefined && { resolvedModel }),
      ...(resolvedTier !== undefined && { resolvedTier }),
      ...(resolvedThoughtLevel !== undefined && { resolvedThoughtLevel }),
      ...(failureCause !== undefined && { failureCause }),
      ...(failureDetail !== undefined && { failureDetail }),
      ...(acpDiagnostic !== undefined && { acpDiagnostic }),
      raw: {
        phase,
        committedAction,
        originUserMessageId: String(row.origin_user_message_id),
        targetTurnId: typeof row.target_turn_id === 'string' ? row.target_turn_id : null,
        targetGeneration: typeof row.target_generation === 'number' ? row.target_generation : null,
        allowFallbackDispatch: row.allow_fallback_dispatch === 1,
        ...(actionResult !== undefined && { actionResult }),
        updatedAtMs: Number(row.updated_at_ms),
      },
    }
  })

  const autoReplyMap = new Map<string, string[]>()
  if (tableExists(db, 'task_thread_auto_replies')) {
    const autoReplyRows = db.prepare(`
      SELECT ar.session_id, ar.message_id
      FROM task_thread_auto_replies ar
      JOIN task_threads tt ON tt.session_id = ar.session_id
      JOIN messages m ON m.id = ar.message_id
      WHERE m.role = 'system'
      ORDER BY ar.created_at_ms ASC, ar.rowid ASC
    `).all()
    for (const row of autoReplyRows) {
      const taskSessionId = String(row.session_id)
      const messageId = String(row.message_id)
      const existing = autoReplyMap.get(taskSessionId)
      if (existing) existing.push(messageId)
      else autoReplyMap.set(taskSessionId, [messageId])
    }
  }
  const supervisorAutoReplies: EvaluationSupervisorAutoReply[] = [...autoReplyMap.entries()].map(
    ([taskSessionId, messageIds]) => ({
      taskSessionId,
      count: messageIds.length,
      messageIds,
    }),
  )

  const checkins: EvaluationThreadCheckin[] = tableExists(db, 'task_thread_checkins')
    ? db.prepare(`
      SELECT c.thread_session_id, count(*) AS cnt
      FROM task_thread_checkins c
      JOIN task_threads tt ON tt.session_id = c.thread_session_id
      GROUP BY c.thread_session_id
      ORDER BY min(c.created_at_ms) ASC, c.thread_session_id ASC
    `).all().map((row) => ({
      taskSessionId: String(row.thread_session_id),
      count: Number(row.cnt),
    }))
    : []

  const handbackByTurn = new Map<string, string | undefined>()
  if (tableExists(db, 'worker_handbacks')) {
    const rows = db.prepare(`
      SELECT worker_turn_id, reason
      FROM worker_handbacks
      ORDER BY created_at_ms ASC, rowid ASC
    `).all()
    for (const row of rows) {
      const turnId = String(row.worker_turn_id)
      const reason = typeof row.reason === 'string' ? row.reason : undefined
      handbackByTurn.set(turnId, reason)
    }
  }
  const handbackTurnRows = db.prepare(`
    SELECT id, reason
    FROM turns
    WHERE reason = 'handed_back_to_router'
    ORDER BY started_at_ms ASC, rowid ASC
  `).all()
  for (const row of handbackTurnRows) {
    const turnId = String(row.id)
    if (!handbackByTurn.has(turnId)) {
      handbackByTurn.set(turnId, typeof row.reason === 'string' ? row.reason : undefined)
    }
  }
  const handbacks: EvaluationHandback[] = [...handbackByTurn.entries()].map(([turnId, reason]) => ({
    turnId,
    ...(reason !== undefined && { reason }),
  }))

  const threadInitialBriefs: Record<string, string> = {}
  if (columnExists(db, 'task_threads', 'initial_brief')) {
    const briefRows = db.prepare(`
      SELECT session_id, initial_brief
      FROM task_threads
      WHERE initial_brief IS NOT NULL AND initial_brief <> ''
      ORDER BY created_at_ms ASC, session_id ASC
    `).all()
    for (const row of briefRows) {
      if (typeof row.session_id === 'string' && typeof row.initial_brief === 'string') {
        threadInitialBriefs[row.session_id] = row.initial_brief
      }
    }
  }

  const supervisorJobs: EvaluationSupervisorJob[] = tableExists(db, 'task_thread_supervisor_jobs')
    ? db.prepare(`
      SELECT
        j.source_turn_id,
        j.thread_session_id,
        j.source_status,
        j.status,
        coalesce(tt.consecutive_auto_replies, 0) AS consecutive_auto_replies
      FROM task_thread_supervisor_jobs j
      LEFT JOIN task_threads tt ON tt.session_id = j.thread_session_id
      ORDER BY j.created_at_ms ASC, j.rowid ASC
    `).all().map((row) => ({
      sourceTurnId: String(row.source_turn_id),
      threadSessionId: String(row.thread_session_id),
      sourceStatus: String(row.source_status),
      status: String(row.status),
      consecutiveAutoReplies: Number(row.consecutive_auto_replies ?? 0),
    }))
    : []

  const modelExecutions: EvaluationModelExecution[] = []
  const seenArmKeys = new Set<string>()
  const hasModelArmAttempts = tableExists(db, 'model_arm_attempts')
  if (hasUsageAttempts) {
    const attemptRows = db.prepare(`
      SELECT
        ua.role,
        ua.origin,
        ua.turn_id,
        ua.product_session_id,
        ua.worker_attempt_no,
        ua.negotiated_model,
        ua.outcome,
        ua.started_at_ms,
        ${hasModelArmAttempts ? 'ma.model_id' : 'NULL'} AS arm_model_id,
        ${hasModelArmAttempts ? 'ma.thought_level' : 'NULL'} AS arm_thought_level,
        ${hasModelArmAttempts ? 'ma.routing_mode' : 'NULL'} AS arm_routing_mode
      FROM usage_attempts ua
      ${hasModelArmAttempts ? 'LEFT JOIN model_arm_attempts ma ON ma.turn_id = ua.turn_id AND ma.attempt_no = coalesce(ua.worker_attempt_no, 1)' : ''}
      ORDER BY ua.started_at_ms ASC, ua.rowid ASC
    `).all()
    for (const row of attemptRows) {
      const turnId = typeof row.turn_id === 'string' ? row.turn_id : null
      const attemptNo = typeof row.worker_attempt_no === 'number' ? row.worker_attempt_no : null
      if (turnId !== null && typeof row.arm_model_id === 'string') {
        seenArmKeys.add(`${turnId}:${attemptNo ?? 1}`)
      }
      const routerMeta = turnId ? routerMetaByTurn.get(turnId) : undefined
      const resolvedModel = typeof routerMeta?.resolvedModel === 'string'
        ? routerMeta.resolvedModel
        : typeof row.arm_model_id === 'string'
          ? row.arm_model_id
          : typeof row.negotiated_model === 'string'
            ? row.negotiated_model
            : null
      const resolvedTier = routerMeta?.resolvedTier !== undefined
        ? routerMeta.resolvedTier
        : resolveModelTier(resolvedModel)
      const thoughtLevel = typeof routerMeta?.resolvedThoughtLevel === 'string'
        ? routerMeta.resolvedThoughtLevel
        : typeof row.arm_thought_level === 'string' && row.arm_thought_level !== ''
          ? row.arm_thought_level
          : null
      modelExecutions.push({
        role: String(row.role),
        origin: String(row.origin),
        turnId,
        sessionId: typeof row.product_session_id === 'string' ? row.product_session_id : null,
        attemptNo,
        resolvedModel,
        resolvedTier,
        thoughtLevel,
        routingMode: typeof row.arm_routing_mode === 'string' ? row.arm_routing_mode : null,
        outcome: String(row.outcome),
        startedAtMs: Number(row.started_at_ms),
      })
    }
  }
  if (hasModelArmAttempts) {
    const armRows = db.prepare(`
      SELECT
        ma.turn_id,
        ma.attempt_no,
        ma.model_id,
        ma.thought_level,
        ma.routing_mode,
        ma.started_at_ms,
        t.session_id,
        t.execution_status
      FROM model_arm_attempts ma
      LEFT JOIN turns t ON t.id = ma.turn_id
      ORDER BY ma.started_at_ms ASC, ma.turn_id ASC, ma.attempt_no ASC
    `).all()
    for (const row of armRows) {
      const turnId = String(row.turn_id)
      const attemptNo = Number(row.attempt_no)
      if (seenArmKeys.has(`${turnId}:${attemptNo}`)) continue
      const resolvedModel = String(row.model_id)
      modelExecutions.push({
        role: 'worker',
        origin: 'primary_worker',
        turnId,
        sessionId: typeof row.session_id === 'string' ? row.session_id : null,
        attemptNo,
        resolvedModel,
        resolvedTier: resolveModelTier(resolvedModel),
        thoughtLevel: typeof row.thought_level === 'string' && row.thought_level !== '' ? row.thought_level : null,
        routingMode: typeof row.routing_mode === 'string' ? row.routing_mode : null,
        outcome: typeof row.execution_status === 'string' ? row.execution_status : 'unknown',
        startedAtMs: Number(row.started_at_ms),
      })
    }
  }

  return {
    routerDecisions,
    supervisorAutoReplies,
    checkins,
    handbacks,
    threadInitialBriefs,
    supervisorJobs,
    modelExecutions,
  }
}
