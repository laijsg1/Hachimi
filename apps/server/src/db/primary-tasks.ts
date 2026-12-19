import { insertCommandWait } from './command-wait-ops.ts'
import type { PendingCommandWait } from './command-wait-ops.ts'
import { supervisorSchemaAvailable } from './migration-subsession-supervisor.ts'
import { readTurnSteps } from './turn-steps.ts'
import { ensureTaskChain, taskChainSchemaAvailable, unlockedTaskChain } from './task-chains.ts'
import { insertTakeoverWaitInTransaction, supersedeTakeoverWaits } from './desktop-takeover-ops.ts'
import type { PendingDesktopTakeover } from './desktop-takeover-ops.ts'
import { interactiveSubsessionVersion } from './migration-interactive-subsession.ts'
import { taskThreadsV2Version } from './migration-task-threads-v2.ts'
import { deliveryExternallyForgotten } from './memory-privacy.ts'
import { settleWorkerDelivery } from './session-bindings.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { attachmentIdsSchema } from '@hachimi/protocol'
import type { Attachment, AttachmentV2, MessageCard, SessionConfig, TurnSource, TurnV2 } from '@hachimi/protocol'
import { attachmentFromRow, bindAttachments } from './attachments.ts'
import { insertMessageCards } from './message-cards.ts'
import { attachmentLink } from './message-admission.ts'
import { recordRouterBatchReply } from './context-batch-archive.ts'
import { freezeHistory } from './context-history.ts'
import { recordWorkerHandoff, settleContextEntry } from './context-archive.ts'
import { transaction } from './database.ts'
import { reconcileModelFeedback } from './model-arm-stats.ts'
import type { ModelExecution } from './model-arm-stats.ts'
import { freezeModelRouting, modelRoutingInput } from './model-routing-input.ts'
import type { RoutingInput } from './model-routing-input.ts'
import { insertOutbox } from './outbox.ts'
import { cancelPendingForTurn } from './permissions.ts'
import { claimRouterQueue, inspectRouterQueue } from './router-batches.ts'
import type { RouterBatchAdmission } from './router-batches.ts'
import { timelineMessageFrom, turnV2From } from './rows.ts'
import { insertTimelineMessage, touchSession } from './sessions.ts'
import { enqueueSupervisorJobInTransaction } from './subsession-supervisor-meta.ts'

const taskFields = `t.*, EXISTS (
  SELECT 1 FROM permission_requests p WHERE p.turn_id = t.id AND p.status = 'pending'
    AND p.run_epoch = t.run_epoch AND p.expires_at_ms > ? AND t.execution_status = 'running'
) AS has_pending_approval`
const active = "t.execution_status IN ('queued','running','cancelling')"

export type NewTask = {
  id?: string
  sessionId: string
  userMessageId: string
  parentTurnId?: string
  dispatchKey?: string
  source: TurnSource
  title: string
  generation?: number
  inputWatermarkSeq: number
  memoryRevision: number
  runEpoch: string
  now: number
}

export function insertTask(db: DatabaseSync, input: NewTask) {
  const row = db.prepare(`
    INSERT INTO turns(id, session_id, user_message_id, parent_turn_id, dispatch_key, source, title, execution_status,
      generation, input_watermark_seq, memory_revision, run_epoch, queued_at_ms, started_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?) RETURNING *
  `).get(input.id ?? randomUUID(), input.sessionId, input.userMessageId, input.parentTurnId ?? null, input.dispatchKey ?? null,
    input.source, input.title, input.generation ?? 1, input.inputWatermarkSeq, input.memoryRevision, input.runEpoch, input.now, input.now)
  if (!row) throw new Error('无法创建任务')
  return turnV2From(row)
}

export function findTask(db: DatabaseSync, turnId: string) {
  const row = db.prepare('SELECT ' + taskFields + ' FROM turns t WHERE id = ?').get(Date.now(), turnId)
  return row ? turnV2From(row) : undefined
}

export function listTasks(db: DatabaseSync, sessionId: string, limit: number, offset: number, includeRecent = false, onlyWorkers = false, now = Date.now()) {
  const sources = onlyWorkers ? "t.source = 'worker'" : "t.source IN ('worker','router','routine','heartbeat')"
  const filter = 't.session_id = ? AND ' + sources + (includeRecent ? '' : ' AND ' + active)
  const count = Number(db.prepare('SELECT count(*) AS total FROM turns t WHERE ' + filter).get(sessionId)?.total)
  return { tasks: taskPage(db, sessionId, filter, limit, offset, now), total: count }
}

export function listTaskPanel(db: DatabaseSync, sessionId: string, limit: number, offset: number, now = Date.now()) {
  const filter = "t.session_id = ? AND t.source IN ('worker','routine','heartbeat') AND " + active
  const count = db.prepare("SELECT count(*) AS total, max(t.execution_status = 'running') AS running FROM turns t WHERE " + filter).get(sessionId)
  return { tasks: taskPage(db, sessionId, filter, limit, offset, now), total: Number(count?.total), running: count?.running === 1 }
}

function taskPage(db: DatabaseSync, sessionId: string, filter: string, limit: number, offset: number, now: number) {
  return db.prepare('SELECT ' + taskFields + ' FROM turns t WHERE ' + filter
    + ' ORDER BY (' + active + ') DESC, queued_at_ms DESC, t.rowid DESC LIMIT ? OFFSET ?')
    .all(now, sessionId, limit, offset).map(turnV2From)
}

export type QueueLane = 'router' | 'worker' | 'background'
const laneSources: Record<QueueLane, string> = {
  router: "t.source = 'router'",
  worker: "t.source IN ('user','worker')",
  background: "t.source IN ('routine','heartbeat')",
}
const queueOrder = "CASE source WHEN 'routine' THEN 1 WHEN 'heartbeat' THEN 2 ELSE 0 END, queued_at_ms, t.rowid"

const queueTables = 'FROM turns t LEFT JOIN task_threads tt ON tt.session_id = t.session_id'
const queueScope = "(t.session_id = ? OR tt.primary_session_id = ?) AND t.execution_status = 'queued'"
const queueFrom = `
  ${queueTables}
  LEFT JOIN messages thread_origin ON thread_origin.id = t.user_message_id AND tt.session_id IS NOT NULL
  WHERE ${queueScope}
    AND (tt.session_id IS NULL OR t.session_id NOT IN (SELECT value FROM json_each(?)))
    AND (tt.session_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM turns prior JOIN messages m ON m.id = prior.user_message_id
      WHERE prior.session_id = t.session_id AND (
        prior.execution_status IN ('running','cancelling') OR
        (prior.execution_status = 'queued' AND m.seq < thread_origin.seq)
      )
    ))
`

export function hasQueuedUserWorker(db: DatabaseSync, sessionId: string, busyThreads: readonly string[] = []) {
  const eligible = taskChainSchemaAvailable(db) ? unlockedTaskChain : '1'
  return Boolean(db.prepare(`SELECT 1 ${queueFrom} AND ${eligible} AND ${laneSources.worker} LIMIT 1`)
    .get(sessionId, sessionId, JSON.stringify(busyThreads)))
}

export function claimScheduledTask(db: DatabaseSync, sessionId: string, lane: QueueLane, epoch: string, now: number, busyThreads: readonly string[] = []) {
  if (lane === 'router') return transaction(db, () => claimRouterQueue(db, sessionId, epoch, now))
  return transaction(db, () => {
    const eligible = taskChainSchemaAvailable(db) ? unlockedTaskChain : '1'
    const row = db.prepare(`
      UPDATE turns SET execution_status = 'running', run_epoch = ?, started_at_ms = max(queued_at_ms, ?),
      heartbeat_at_ms = ?
    WHERE id = (SELECT t.id ${queueFrom} AND ${eligible} AND ${laneSources[lane]}
      ORDER BY ${queueOrder} LIMIT 1) RETURNING *
  `).get(epoch, now, now, sessionId, sessionId, JSON.stringify(busyThreads))
    if (!row) return
    const task = turnV2From(row)
    const chainId = ensureTaskChain(db, task)
    const isThread = Boolean(db.prepare('SELECT 1 FROM task_threads WHERE session_id = ?').get(task.sessionId))
    const waitsSuperseded = (chainId || isThread)
      ? supersedeTakeoverWaits(db, { ...(chainId ? { chainId } : {}), ...(isThread ? { sessionId: task.sessionId } : {}) }, now) > 0
      : false
    return { task, followers: [], waitsSuperseded }
  })
}

export function claimTask(...args: Parameters<typeof claimScheduledTask>) {
  return claimScheduledTask(...args)?.task
}

export function queuedTaskLane(db: DatabaseSync, sessionId: string, blocked: readonly QueueLane[] = [],
  busyThreads: readonly string[] = [], now = Date.now(), waitUntil?: (dueAt: number) => void): QueueLane | undefined {
  const queue = blocked.includes('router') ? undefined : inspectRouterQueue(db, sessionId, now)
  if (queue?.dueAt !== undefined) waitUntil?.(queue.dueAt)
  const routerId = queue?.dueAt === undefined ? queue?.head.id ?? null : null
  const sources = (['worker', 'background'] as const).filter((lane) => !blocked.includes(lane)).map((lane) => laneSources[lane])
  const row = db.prepare(`
    SELECT t.source ${queueFrom} AND ${taskChainSchemaAvailable(db) ? unlockedTaskChain : '1'} AND (t.id = ? ${sources.map((source) => ' OR ' + source).join('')})
    ORDER BY ${queueOrder} LIMIT 1
  `).get(sessionId, sessionId, JSON.stringify(busyThreads), routerId)
  if (!row) return
  if (row.source === 'router') return 'router'
  return row.source === 'routine' || row.source === 'heartbeat' ? 'background' : 'worker'
}

export function taskActivity(db: DatabaseSync, task: TurnV2, now: number) {
  db.prepare("UPDATE turns SET heartbeat_at_ms = ? WHERE id = ? AND generation = ? AND execution_status = 'running'")
    .run(now, task.id, task.generation)
}

export function saveTaskUsage(db: DatabaseSync, task: TurnV2, usage: Record<string, number>) {
  db.prepare("UPDATE turns SET usage = ? WHERE id = ? AND generation = ? AND execution_status = 'running'")
    .run(JSON.stringify(usage), task.id, task.generation)
}

export function recordTaskConfig(db: DatabaseSync, task: TurnV2, config: SessionConfig & { execution: ModelExecution }) {
  db.prepare("UPDATE turns SET provider_config = ? WHERE id = ? AND generation = ? AND execution_status = 'running'")
    .run(JSON.stringify(config), task.id, task.generation)
}

export function readTurnInput(db: DatabaseSync, turnId: string) {
  const row = db.prepare('SELECT * FROM turn_inputs WHERE turn_id = ?').get(turnId)
  if (typeof row?.instruction !== 'string' || typeof row.attachment_ids !== 'string') throw new Error('任务缺少输入')
  return {
    routing: modelRoutingInput(row),
    instruction: row.instruction, attachmentIds: attachmentIdsSchema.parse(JSON.parse(row.attachment_ids)),
    desktop: row.desktop === 1, allowDesktop: row.allow_desktop === 1, allowWorkbenchTools: row.allow_workbench_tools === 1,
    operationKind: row.operation_kind === 'compact' ? 'compact' as const : 'message' as const,
  }
}

type TurnInput = {
  instruction: string
  attachmentIds: string[]
  desktop?: boolean
  allowDesktop?: boolean
  allowWorkbenchTools?: boolean
  replyToMessageId?: string
  quotedItemId?: string
  routing?: RoutingInput
  routerBatch?: RouterBatchAdmission
  operationKind?: 'message' | 'compact'
}

export function storeTurnInput(db: DatabaseSync, task: TurnV2, input: TurnInput) {
  const context = task.parentTurnId
    ? db.prepare('SELECT context FROM turn_inputs WHERE turn_id = ?').get(task.parentTurnId)?.context ?? null
    : JSON.stringify({ ...freezeHistory(db, task, input.replyToMessageId, input.quotedItemId), routerBatch: input.routerBatch })
  const routing = input.routing ?? freezeModelRouting(db)
  const storedModel = routing.routingMode === 'pinned' ? routing.pinnedModel : (routing.preferredModel ?? null)
  const storedThoughtLevel = routing.routingMode === 'pinned' ? routing.pinnedThoughtLevel : (routing.preferredThoughtLevel ?? null)
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= taskThreadsV2Version) {
    db.prepare(`
      INSERT INTO turn_inputs (turn_id, instruction, attachment_ids, desktop, context, allow_workbench_tools, allow_desktop,
        routing_mode, pinned_model, pinned_thought_level, complexity_score, operation_kind)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(task.id, input.instruction, JSON.stringify(input.attachmentIds), Number(input.desktop ?? false), context,
      Number(input.allowWorkbenchTools ?? false), Number(input.allowDesktop ?? false), routing.routingMode, storedModel,
      storedThoughtLevel, routing.complexityScore ?? null, input.operationKind ?? 'message')
    return
  }
  db.prepare(`
    INSERT INTO turn_inputs (turn_id, instruction, attachment_ids, desktop, context, allow_workbench_tools, allow_desktop,
      routing_mode, pinned_model, pinned_thought_level, complexity_score)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(task.id, input.instruction, JSON.stringify(input.attachmentIds), Number(input.desktop ?? false), context,
    Number(input.allowWorkbenchTools ?? false), Number(input.allowDesktop ?? false), routing.routingMode, storedModel,
    storedThoughtLevel, routing.complexityScore ?? null)
}

export function appendOpening(db: DatabaseSync, turn: TurnV2, text: string, now: number, segment = 0) {
  if (!text.trim() || db.prepare('SELECT 1 FROM opening_receipts WHERE turn_id = ? AND generation = ? AND segment_no = ?')
    .get(turn.id, turn.generation, segment)) return
  const message = insertTimelineMessage(db, {
    id: randomUUID(), sessionId: turn.sessionId, turnId: turn.id, role: 'assistant', kind: 'receipt', text,
    localId: null, createdAtMs: now, attachments: [],
  })
  db.prepare('INSERT INTO opening_receipts VALUES (?, ?, ?, ?)').run(turn.id, turn.generation, segment, message.id)
  return message
}

export function readRootOpening(db: DatabaseSync, task: TurnV2) {
  const row = db.prepare(`
    SELECT m.text FROM opening_receipts r JOIN messages m ON m.id = r.message_id
    JOIN turns t ON t.id = r.turn_id
    WHERE t.user_message_id = ? AND t.session_id = ? AND t.source = 'router'
      AND t.parent_turn_id IS NULL AND r.segment_no = 0 ORDER BY r.generation DESC LIMIT 1
  `).get(task.userMessageId, task.sessionId)
  return typeof row?.text === 'string' ? row.text : undefined
}

function systemNotice(db: DatabaseSync, task: TurnV2, now: number, reason: string, attachments: Attachment[], forgotten = false) {
  const previous = db.prepare("SELECT * FROM messages WHERE session_id=? AND turn_id=? AND kind='system_notice' ORDER BY seq LIMIT 1")
    .get(task.sessionId, task.id)
  const text = forgotten ? reason : task.title + '：' + reason
  if (!previous) return insertTimelineMessage(db, {
    id: randomUUID(), sessionId: task.sessionId, turnId: task.id, role: 'system', kind: 'system_notice',
    localId: null, createdAtMs: now, attachments, text,
  })
  const notice = timelineMessageFrom(db, previous)
  const files = forgotten ? [] : [...notice.attachments, ...attachments]
  db.prepare('UPDATE messages SET text=?, attachments=? WHERE id=?').run(text, JSON.stringify(files), notice.id)
  return { ...notice, text, attachments: files }
}

function terminalTaskInTransaction(db: DatabaseSync, task: TurnV2, status: 'completed' | 'cancelled' | 'failed' | 'interrupted_unknown',
  now: number, reason: string | null, reply?: { text: string; attachments: AttachmentV2[]; cards?: MessageCard[]; reportExtract?: string; endTurn?: boolean; autoDeliverReason?: 'stale_background_after_text' }, deferArchive = false,
  compactNotice?: string, takeoverWait?: PendingDesktopTakeover, commandWait?: PendingCommandWait) {
  const forgotten = deliveryExternallyForgotten(db, task)
  if (forgotten) {
    status = 'interrupted_unknown'
    reason = '记忆已遗忘，已中断本轮'
    reply = undefined
    takeoverWait = undefined
  }
  const row = db.prepare(`
    UPDATE turns SET execution_status = ?, reason = ?, ended_at_ms = max(started_at_ms, ?)
    WHERE id = ? AND generation = ? AND run_epoch = ?
      AND (execution_status = 'running' OR (execution_status = 'cancelling' AND (? <> 'completed' OR
        (source = 'worker' AND ?) OR (source = 'router' AND EXISTS (SELECT 1 FROM router_decisions d WHERE d.router_turn_id = turns.id AND d.phase = 'committed')))))
    RETURNING *
  `).get(status, reason, now, task.id, task.generation, task.runEpoch, status, Number(Boolean((reply?.endTurn || reply?.autoDeliverReason === 'stale_background_after_text') && (reply.text.trim() || reply.attachments.length || reply.cards?.length))))
  if (!row) return
  if (forgotten && task.source === 'worker') {
    db.prepare("UPDATE attachments SET stored=0 WHERE turn_id=? AND origin='report' AND message_id IS NULL").run(task.id)
  }
  const isCompact = task.source === 'worker'
    && Number(db.prepare('PRAGMA user_version').get()?.user_version) >= taskThreadsV2Version
    && Boolean(db.prepare("SELECT 1 FROM turn_inputs WHERE turn_id = ? AND operation_kind = 'compact'").get(task.id))
  const permissions = cancelPendingForTurn(db, task.id, now)
  const waiting = status === 'completed' && commandWait && !takeoverWait && !isCompact
    ? insertCommandWait(db, task, commandWait, now) : false
  if (waiting && commandWait && !reply?.text.trim()) reply = { ...reply, text: commandWait.message, attachments: reply?.attachments ?? [] }
  const cancelledWorker = !reply && task.source === 'worker' && (status === 'cancelled' || deferArchive)
  const subsession = task.source === 'worker' && Number(db.prepare('PRAGMA user_version').get()?.user_version) >= interactiveSubsessionVersion
    && db.prepare('SELECT 1 FROM task_threads WHERE session_id=?').get(task.sessionId)
  const collectReports = cancelledWorker || (task.parentTurnId && subsession) || (subsession && !reply && status !== 'completed')
  const partial = !forgotten && collectReports ? db.prepare(`WITH RECURSIVE chain(id) AS (
    SELECT ? UNION ALL SELECT t.parent_turn_id FROM turns t JOIN chain c ON c.id=t.id
    WHERE t.parent_turn_id IS NOT NULL AND ? AND t.session_id=?
  ) SELECT * FROM attachments WHERE turn_id IN (SELECT id FROM chain) AND session_id=?
    AND origin='report' AND stored=1 AND message_id IS NULL ORDER BY rowid`).all(task.id, Number(Boolean(subsession)), task.sessionId, task.sessionId)
    .map((attachment) => attachmentLink(attachmentFromRow(attachment)))
    .filter(file => !reply?.attachments.some(item => item.id === file.id)) : []
  const redirected = cancelledWorker && db.prepare("SELECT 1 FROM steer_queue WHERE target_turn_id=? AND expected_generation=? AND status='pending'").get(task.id, task.generation)
  const appendRedirect = subsession && redirected && status === 'cancelled' && !db.prepare(`SELECT 1 FROM steer_queue
    WHERE target_turn_id=? AND expected_generation=? AND status='pending' AND kind <> 'append'`).get(task.id, task.generation)
  const notice = reason ?? (cancelledWorker ? redirected ? '已改向' : '已停止' : undefined)
  const message = isCompact
    ? (status === 'completed' && compactNotice ? systemNotice(db, task, now, compactNotice, [])
      : notice && (cancelledWorker || status === 'failed' || status === 'interrupted_unknown') ? systemNotice(db, task, now, notice, partial, forgotten) : undefined)
    : reply ? insertTimelineMessage(db, {
      id: randomUUID(), sessionId: task.sessionId, turnId: task.id, role: 'assistant',
      ...(['worker', 'routine'].includes(task.source) && { kind: 'worker_result' }), localId: null, createdAtMs: now, text: reply.text, attachments: [...reply.attachments, ...partial],
    }) : !appendRedirect && notice && (cancelledWorker || status === 'failed' || status === 'interrupted_unknown') ? systemNotice(db, task, now, notice, partial, forgotten) : undefined
  if (message && subsession && !isCompact && !forgotten) {
    const { steps } = readTurnSteps(db, task.id)
    if (steps.length) {
      message.steps = steps
      db.prepare('UPDATE messages SET steps_json=? WHERE id=?').run(JSON.stringify(steps), message.id)
    }
  }
  if (message && reply?.cards?.length && !isCompact && !forgotten) {
    const insertedCards = insertMessageCards(db, {
      messageId: message.id,
      sessionId: task.sessionId,
      cards: reply.cards,
      now,
    })
    if (insertedCards.cards.length > 0) message.cards = insertedCards.cards
    if (insertedCards.cardStates.length > 0) message.cardStates = insertedCards.cardStates
  }
  if (message && !(redirected && status === 'cancelled') && !isCompact) recordRouterBatchReply(db, task.sessionId, task.userMessageId, message.id)
  if (message && partial.length) bindAttachments(db, partial.map(({ id }) => id), task.sessionId, message.id, task.id, now)
  if (message && reply && !isCompact) {
    if (task.source !== 'router' && reply.attachments.length) {
      bindAttachments(db, reply.attachments.map(({ id }) => id), task.sessionId, message.id, task.id, now)
    }
    const dispatched = task.source === 'router' && db.prepare('SELECT 1 FROM worker_dispatches WHERE router_turn_id = ?').get(task.id)
    if (!dispatched && !waiting) insertOutbox(db, {
      kind: 'done', sessionId: task.sessionId, dedupeKey: task.id, payload: { messageId: message.id }, now,
    })
  }
  const completionNotice = !isCompact && status === 'completed' && reason ? systemNotice(db, task, now, reason, []) : undefined
  if (!isCompact) {
    if (status === 'completed') {
      reconcileModelFeedback(db, task.id, reply?.text.trim() || reply?.attachments.length || reply?.cards?.length ? 'completed' : 'failed', now)
    } else if (status === 'failed') reconcileModelFeedback(db, task.id, 'failed', now)
    if (task.source === 'worker') recordWorkerHandoff(db, task.id, now, reply?.reportExtract)
    if (!deferArchive) settleContextEntry(db, task.sessionId, task.userMessageId, now)
  }
  const completedTask = turnV2From(row)
  const takeoverWaitCreated = status === 'completed' && takeoverWait
    ? insertTakeoverWaitInTransaction(db, completedTask, takeoverWait, now)
    : false
  if (takeoverWaitCreated && supervisorSchemaAvailable(db)) {
    db.prepare("DELETE FROM task_thread_supervisor_jobs WHERE source_turn_id = ? AND status = 'pending'").run(task.id)
  }
  const hasPendingSteer = Boolean(db.prepare("SELECT 1 FROM steer_queue WHERE target_turn_id=? AND expected_generation=? AND status='pending'")
    .get(task.id, task.generation))
  if (subsession && !isCompact && !redirected && !hasPendingSteer && !takeoverWaitCreated && !waiting
    && (status === 'completed' || status === 'failed' || status === 'interrupted_unknown')) {
    enqueueSupervisorJobInTransaction(db, {
      sourceTurnId: task.id,
      threadSessionId: task.sessionId,
      sourceStatus: status,
      sourceReason: typeof row.reason === 'string' ? row.reason : null,
      now,
    })
  }
  const autoDelivered = status === 'completed' && reply?.autoDeliverReason === 'stale_background_after_text'
  settleWorkerDelivery(db, task, status, autoDelivered ? 'stale_background_auto_deliver' : undefined, isCompact, autoDelivered)
  touchSession(db, task.sessionId, now)
  return { task: completedTask, message, permissions, completionNotice, takeoverWaitCreated }
}

export function terminalTask(db: DatabaseSync, task: TurnV2, status: 'completed' | 'cancelled' | 'failed' | 'interrupted_unknown',
  now: number, reason: string | null, reply?: { text: string; attachments: AttachmentV2[]; cards?: MessageCard[]; reportExtract?: string; endTurn?: boolean; autoDeliverReason?: 'stale_background_after_text' }, deferArchive = false,
  compactNotice?: string) {
  const result = terminalTaskInTransaction(db, task, status, now, reason, reply, deferArchive, compactNotice)
  if (!result) return
  return {
    task: result.task,
    message: result.message,
    permissions: result.permissions,
    completionNotice: result.completionNotice,
  }
}

export function completeTask(
  db: DatabaseSync,
  task: Parameters<typeof terminalTask>[1],
  status: Parameters<typeof terminalTask>[2],
  now: Parameters<typeof terminalTask>[3],
  reason: Parameters<typeof terminalTask>[4],
  reply?: Parameters<typeof terminalTask>[5],
  deferArchive?: Parameters<typeof terminalTask>[6],
  compactNotice?: Parameters<typeof terminalTask>[7],
  takeoverWait?: PendingDesktopTakeover,
  commandWait?: PendingCommandWait,
) {
  return transaction(db, () => terminalTaskInTransaction(
    db, task, status, now, reason, reply, deferArchive, compactNotice, takeoverWait, commandWait,
  ))
}
