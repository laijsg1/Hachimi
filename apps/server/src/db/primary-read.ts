import type { DatabaseSync } from 'node:sqlite'
import type { PrimaryBootstrap, TurnV2 } from '@hachimi/protocol'
import { z } from 'zod'
import { freezeReplyTarget } from './message-references.ts'
import { sanitizeInheritedContext } from './context-suppression.ts'
import { readTransaction } from './database.ts'
import { attachmentIdsForMessage } from './attachments.ts'
import { findRouterBatch, routerBatchSources } from './router-batches.ts'
import { readFrozenContext } from './frozen-task-context.ts'
import { findTask, listTasks } from './primary-tasks.ts'
import { deliveryExternallyForgotten } from './memory-privacy.ts'
import { memoryV2Version } from './migration-memory-v2.ts'
import { taskChainId, taskChainSchemaAvailable } from './task-chains.ts'
import { readDirectTurnDraft } from './turn-steps.ts'
import { operationReceiptFrom } from './rows.ts'
import { getSession, listMessagesV2, pendingForSession } from './sessions.ts'
import { workerMemoryAt, memoryRevision } from './memory-items.ts'
import { listTaskThreads, recentTaskDirectories } from './task-threads.ts'
import { readTakeoverResumeContext } from './desktop-takeover.ts'
import { interactiveSubsessionVersion } from './migration-interactive-subsession.ts'
import { taskThreadsV2Version } from './migration-task-threads-v2.ts'
import { readSessionConfig } from './workbench-state.ts'
import { readRouterForward } from './subsession-supervisor-meta.ts'
import { chatRadarSlotLimit, chatWatchVisibility } from './ambient-watch-chat.ts'
import { readFrozenMessageItemQuote } from './task-thread-items.ts'

export { readFrozenContext } from './frozen-task-context.ts'

export function originSequence(db: DatabaseSync, task: TurnV2) {
  const row = db.prepare('SELECT seq FROM messages WHERE id = ? AND session_id = ?').get(task.userMessageId, task.sessionId)
  return typeof row?.seq === 'number' ? row.seq : task.inputWatermarkSeq
}

export function wasPreviousTurnCompact(db: DatabaseSync, task: TurnV2): boolean {
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < taskThreadsV2Version) return false
  const row = db.prepare(`
    SELECT i.operation_kind FROM turns t
    JOIN turn_inputs i ON i.turn_id = t.id
    WHERE t.session_id = ? AND t.id <> ? AND t.execution_status = 'completed'
    ORDER BY t.ended_at_ms DESC, t.rowid DESC LIMIT 1
  `).get(task.sessionId, task.id)
  return row?.operation_kind === 'compact'
}

export function bootstrapPrimaryInTransaction(db: DatabaseSync, sessionId: string, epoch: string, limit: number, taskLimit: number, now: number, taskThreads = false): PrimaryBootstrap {
  const session = getSession(db, sessionId)
  if (!session) throw new Error('主会话不存在')
  const tailMessages = listMessagesV2(db, sessionId, { limit })
  const { tasks, total } = listTasks(db, sessionId, taskLimit, 0, false, false, now)
  const pendingReceipts = db.prepare(`
    SELECT r.* FROM operation_receipts r JOIN turns t ON t.id = r.turn_id
    WHERE t.session_id = ? AND r.status = 'dispatched_unknown'
    ORDER BY r.updated_at_ms DESC, r.id DESC LIMIT 20
  `).all(sessionId).map(operationReceiptFrom)
  return {
    session, tailMessages, syncedSeq: tailMessages.at(-1)?.seq ?? 0, oldestLoadedSeq: tailMessages[0]?.seq ?? 0,
    activeTasks: tasks, activeTasksTotal: total, pendingPermissions: pendingForSession(db, sessionId, now, epoch),
    pendingReceipts, memoryRevision: memoryRevision(db), config: readSessionConfig(db),
    ...(taskThreads && { taskThreads: listTaskThreads(db, sessionId, now), recentDirectories: recentTaskDirectories(db, sessionId) }),
  }
}

export function bootstrapPrimary(db: DatabaseSync, sessionId: string, epoch: string, limit: number, taskLimit: number, now: number, taskThreads = false): PrimaryBootstrap {
  return readTransaction(db, () => bootstrapPrimaryInTransaction(db, sessionId, epoch, limit, taskLimit, now, taskThreads))
}

const privacyInvalidationReasons = new Set([
  'memory_forgotten', 'worker_self_forget', 'worker_privacy_changed', 'worker_account_changed',
  'worker_permissions_changed', 'agy_auth_changed', 'key_loss', 'backup_restore',
])

const interruptedParentStatuses = new Set(['cancelled', 'failed', 'interrupted_unknown'])

export function readValidatedInterruptedDraft(
  db: DatabaseSync,
  task: TurnV2,
  expectedIdentity?: { account?: string; credential?: string },
): string | undefined {
  if (!task.parentTurnId) return undefined
  const parent = findTask(db, task.parentTurnId)
  if (!parent || parent.sessionId !== task.sessionId || !interruptedParentStatuses.has(parent.executionStatus)) {
    return undefined
  }
  if (taskChainSchemaAvailable(db)) {
    const parentChain = taskChainId(db, task.parentTurnId)
    const childChain = taskChainId(db, task.id)
    if (parentChain && (!childChain || childChain !== parentChain)) return undefined
    const parentBinding = db.prepare(`
      SELECT b.rowid AS binding_rowid, b.invalidation_reason, b.account_id, b.credential_fingerprint
      FROM session_deliveries d JOIN session_bindings b USING(home_scope)
      WHERE d.turn_id = ?
      ORDER BY d.rowid DESC LIMIT 1
    `).get(task.parentTurnId)
    if (parentBinding) {
      if (typeof parentBinding.invalidation_reason === 'string' && privacyInvalidationReasons.has(parentBinding.invalidation_reason)) {
        return undefined
      }
      if (expectedIdentity?.account !== undefined && parentBinding.account_id !== expectedIdentity.account) {
        return undefined
      }
      if (expectedIdentity?.credential !== undefined && parentBinding.credential_fingerprint !== expectedIdentity.credential) {
        return undefined
      }
    }
    if (parentChain) {
      const minRowid = typeof parentBinding?.binding_rowid === 'number' ? parentBinding.binding_rowid : 0
      const latestInvalidated = db.prepare(`
        SELECT 1 FROM session_bindings
        WHERE chain_id = ? AND rowid >= ? AND invalidation_reason IN (
          'memory_forgotten','worker_self_forget','worker_privacy_changed','worker_account_changed',
          'worker_permissions_changed','agy_auth_changed','key_loss','backup_restore'
        ) LIMIT 1
      `).get(parentChain, minRowid)
      if (latestInvalidated) return undefined
    }
  }
  const forgetAfterParent = Boolean(
    Number(db.prepare('PRAGMA user_version').get()?.user_version) >= memoryV2Version
    && db.prepare("SELECT 1 FROM memory_events WHERE op = 'forget' AND (revision > ? OR created_at_ms >= ?) LIMIT 1")
      .get(parent.memoryRevision, parent.startedAtMs),
  )
  if (forgetAfterParent || deliveryExternallyForgotten(db, parent)) return undefined
  return readDirectTurnDraft(db, parent.id)?.text
}

export function readTaskContext(db: DatabaseSync, task: TurnV2) {
  return readTransaction(db, () => {
    const snapshot = readFrozenContext(db, task.id)
    const origin = db.prepare(`
      SELECT m.role, m.text FROM messages m WHERE m.id = ? AND m.session_id = ? AND m.seq <= ?
    `).get(task.userMessageId, task.sessionId, task.inputWatermarkSeq)
    const hasSource = Number(db.prepare('PRAGMA user_version').get()?.user_version) >= interactiveSubsessionVersion
    const steering = db.prepare(`
      WITH RECURSIVE chain(id, depth) AS (
        SELECT ?, 0 UNION ALL
        SELECT t.parent_turn_id, c.depth + 1 FROM turns t JOIN chain c ON c.id = t.id WHERE c.depth < 32 AND t.parent_turn_id IS NOT NULL
      )
      SELECT s.instruction, s.kind, s.target_turn_id, s.expected_generation, ${hasSource ? 's.source_message_id' : 'NULL'} AS source_message_id, c.depth FROM chain c JOIN steer_queue s ON s.successor_turn_id = c.id
      WHERE s.status = 'consumed' ORDER BY c.depth DESC, COALESCE(s.source_message_seq, 9223372036854775807) ASC, s.created_at_ms ASC, s.rowid ASC
    `).all(task.id)
    const hasV24 = Number(db.prepare('PRAGMA user_version').get()?.user_version) >= taskThreadsV2Version
    const thread = db.prepare(`
      SELECT th.inherited_context, ${hasV24 ? 'th.initial_brief' : 'NULL AS initial_brief'}, th.primary_session_id, th.source_message_id, t.user_message_id AS initial_origin
      FROM task_threads th LEFT JOIN turns t ON t.id = th.initial_turn_id WHERE th.session_id = ?
    `).get(task.sessionId)
    const isInitialTurn = Boolean(thread && thread.initial_origin === task.userMessageId)
    const inherited = Boolean(
      isInitialTurn && typeof thread?.source_message_id === 'string' && typeof thread?.primary_session_id === 'string'
      && (origin?.role === 'system' || typeof thread?.initial_brief === 'string' || typeof thread?.inherited_context === 'string'),
    )
    const sourceSession = inherited ? String(thread!.primary_session_id) : task.sessionId
    const sourceMessage = inherited ? String(thread!.source_message_id) : task.userMessageId
    const batch = findRouterBatch(db, sourceSession, sourceMessage)
    const batchSources = batch && batch.count > 1 ? routerBatchSources(db, sourceSession, sourceMessage) : []
    const inheritedAttachmentIds = inherited && !batchSources.length ? attachmentIdsForMessage(db, sourceMessage) : []
    const batchOriginText = batchSources.length ? batchSources.map(({ text }) => text).join('\n\n') : ''
    const originText = batchSources.length && !inherited ? batchOriginText
      : origin?.role === 'user' ? String(origin.text) : batchOriginText
    function items(current: boolean) {
      return steering.filter(row => (row.depth === 0) === current && row.kind === 'append' && row.source_message_id !== task.userMessageId)
        .map(row => {
          const id = row.source_message_id
          const message = typeof id === 'string' && db.prepare('SELECT text, seq, reply_to_message_id FROM messages WHERE id=? AND session_id=?')
            .get(id, task.sessionId)
          const replyTo = message && typeof message.reply_to_message_id === 'string'
            ? freezeReplyTarget(db, task.sessionId, message.reply_to_message_id, Number(message.seq), snapshot.maxSettledOrder) : undefined
          const quotedItem = typeof id === 'string' ? readFrozenMessageItemQuote(db, task.sessionId, id) : undefined
          const routerForward = typeof id === 'string' ? readRouterForward(db, id) : undefined
          return { text: message ? String(message.text) : String(row.instruction), seq: message ? Number(message.seq) : null,
            attachmentIds: typeof id === 'string' ? attachmentIdsForMessage(db, id) : [], replyTo,
            ...(quotedItem && { quotedItem }),
            replyImages: replyTo?.imageIds ?? [],
            ...(routerForward && { routerForward }) }
        })
    }
    // A quick interrupt can land before an independent request reaches an existing hot HOME.
    // A committed delivery for another origin proves that this HOME predates the unsent request.
    const unsentOrigin = Boolean(thread && hasSource && task.parentTurnId && db.prepare(`SELECT 1 FROM session_bindings b
      JOIN task_chain_turns c ON c.chain_id=b.chain_id WHERE c.turn_id=? AND b.status IN ('ready','busy')
      AND EXISTS (SELECT 1 FROM session_deliveries d WHERE d.home_scope=b.home_scope AND d.state='committed')
      AND NOT EXISTS (SELECT 1 FROM session_deliveries d WHERE d.home_scope=b.home_scope AND d.origin_message_id=?
        AND d.state IN ('sending','committed','unknown'))`).get(task.id, task.userMessageId))
    const appendItems = items(true)
    const priorAppendItems = items(false)
    const currentRows = steering.filter(({ depth }) => depth === 0)
    const lastSteer = currentRows.filter(({ kind }) => kind !== 'append').at(-1)
    const steer = lastSteer ? String(lastSteer.instruction) : undefined
    const append = appendItems.length ? appendItems.map(({ text }) => text || '请处理这条消息中的附件。').join('\n\n') : undefined
    const currentControl = lastSteer ?? currentRows.at(-1)
    const takeoverResume = readTakeoverResumeContext(db, task.id)
    const steerConfirmedOperations = currentControl ? db.prepare(`
      SELECT turn_id AS turnId, tool_call_id AS id, target_summary AS target FROM operation_receipts
      WHERE turn_id = ? AND generation = ? AND status = 'succeeded' ORDER BY rowid LIMIT 32
    `).all(currentControl.target_turn_id ?? null, currentControl.expected_generation ?? null) : []
    const pausedConfirmedOperations = takeoverResume ? db.prepare(`
      WITH RECURSIVE takeover_ancestors(turn_id) AS (
        SELECT ?
        UNION
        SELECT w.turn_id FROM desktop_takeover_waits w
        JOIN takeover_ancestors a ON w.resumed_turn_id = a.turn_id
      )
      SELECT r.turn_id AS turnId, r.tool_call_id AS id, r.target_summary AS target FROM operation_receipts r
      JOIN turns t ON t.id = r.turn_id AND t.generation = r.generation
      JOIN takeover_ancestors a ON a.turn_id = r.turn_id
      WHERE r.status = 'succeeded' ORDER BY r.rowid LIMIT 32
    `).all(takeoverResume.pausedTurnId) : []
    const seenOperations = new Set<string>()
    const confirmedOperations = [...steerConfirmedOperations, ...pausedConfirmedOperations].filter((op) => {
      const key = `${String(op.turnId)}:${String(op.id)}`
      if (seenOperations.has(key)) return false
      seenOperations.add(key)
      return true
    }).map(({ id, target }) => ({ id, target }))
    const priorTurnIds = [...new Set(steering.map(({ target_turn_id }) => typeof target_turn_id === 'string' ? target_turn_id : '').filter(Boolean))]
    const partialReports = priorTurnIds.length ? [...new Set(db.prepare(`
      SELECT a.name FROM attachments a
      JOIN json_each(?) t ON t.value = a.turn_id
      WHERE a.session_id = ? AND a.origin = 'report' AND a.stored = 1
      ORDER BY a.rowid
    `).all(JSON.stringify(priorTurnIds), task.sessionId).map(({ name }) => String(name)))] : []
    const previousInputs = steering.filter(row => row.depth !== 0).map(row => String(row.instruction))
    const previousSteers = steering.filter(({ depth, kind }) => depth !== 0 && kind !== 'append').map(({ instruction }) => String(instruction))
    const hasDirectOrigin = inherited && origin?.role === 'user'
    const threadBrief = isInitialTurn
      ? (typeof thread?.initial_brief === 'string' && thread.initial_brief
        ? thread.initial_brief
        : origin?.role === 'system' ? String(origin.text) : undefined)
      : undefined
    const parentSeeds = hasDirectOrigin && batchOriginText
      ? [batchOriginText, originText, ...previousInputs]
      : [originText, ...previousInputs]
    const interruptedDraft = readValidatedInterruptedDraft(db, task)
    return { ...snapshot, unsentOrigin, appendItems, priorAppendItems, isThread: Boolean(thread), batchSources, inheritedAttachmentIds, originText,
      originIsUser: origin?.role === 'user',
      ...(batch && !inherited && { maxSettledOrder: batch.maxSettledOrder }),
      hasDirectOrigin,
      threadBrief,
      threadInheritance: sanitizeInheritedContext(db, typeof thread?.inherited_context === 'string' ? thread.inherited_context : undefined),
      parentInput: parentSeeds.filter(Boolean).join('\n\n'),
      previousSteers, steer, append, confirmedOperations, takeoverResume, partialReports, interruptedDraft, memory: workerMemoryAt(db, task.memoryRevision) }
  })
}


const radarRow = z.object({
  id: z.string(), title: z.string(), user_context_anchor: z.string(), evidence_at_ms: z.int().nullable(),
  time_unknown: z.int().optional(), granted_read_tools: z.string(), connector_kind: z.string(),
  public_snapshot_json: z.string().nullable(),
})
const radarAnchor = z.union([z.string(), z.array(z.string()).transform((parts) => parts.join(' '))])

export function readAmbientRadar(db: DatabaseSync, now: number, options?: { excludeChat?: boolean }) {
  const vis = chatWatchVisibility(db, 'w', 'g')
  const excludeChatSql = options?.excludeChat ? "AND g.connector_kind <> 'chat'" : ''
  return db.prepare(`
    WITH ranked AS (
      SELECT w.id, w.title, w.user_context_anchor, g.granted_read_tools, g.connector_kind, w.public_snapshot_json,
        w.last_evidence_at_ms,
        coalesce((SELECT max(CASE WHEN json_valid(p.summary) AND json_extract(p.summary, '$.timeUnknown') = 1 THEN 1 ELSE 0 END)
          FROM watch_sources s JOIN ambient_spill p ON p.source_grant_id = s.source_grant_id AND p.source_object_id = s.source_object_id
          WHERE s.watch_id = w.id AND s.grant_generation = w.grant_generation), 0) AS time_unknown,
        coalesce((SELECT max(CASE WHEN json_valid(p.summary) THEN json_extract(p.summary, '$.evidenceAt') END)
          FROM watch_sources s JOIN ambient_spill p ON p.source_grant_id = s.source_grant_id AND p.source_object_id = s.source_object_id
          WHERE s.watch_id = w.id AND s.grant_generation = w.grant_generation), w.last_evidence_at_ms) AS evidence_at_ms,
        row_number() OVER (
          PARTITION BY CASE WHEN g.connector_kind = 'chat' THEN 'chat' ELSE 'ext' END
          ORDER BY w.last_evidence_at_ms DESC, w.id
        ) AS kind_rank
      FROM watch_items w JOIN ambient_source_grants g ON g.id = w.source_grant_id AND g.grant_generation = w.grant_generation
      WHERE g.enabled = 1 AND g.last_status NOT IN ('paused','revoked','stale')
        AND w.approval_status='approved' AND w.status IN ('watching','notified') AND w.expires_at_ms > ?
        AND trim(replace(w.title, char(12288), ' ')) <> ''
        ${excludeChatSql}
        AND ${vis.sql}
    )
    SELECT id, title, user_context_anchor, granted_read_tools, connector_kind, public_snapshot_json, time_unknown, evidence_at_ms
    FROM ranked
    WHERE connector_kind <> 'chat' OR kind_rank <= ?
    ORDER BY last_evidence_at_ms DESC, id
    LIMIT 12
  `).all(now, ...vis.params, chatRadarSlotLimit).map((row) => {
    const value = radarRow.parse(row)
    const timeUnknown = value.time_unknown === 1 || value.evidence_at_ms === null
    const snapshot = value.public_snapshot_json && z.object({ text: z.string() }).safeParse(JSON.parse(value.public_snapshot_json)).data
    return { id: value.id, title: value.title, anchor: radarAnchor.parse(JSON.parse(value.user_context_anchor)),
      evidenceAt: timeUnknown ? null : value.evidence_at_ms, timeUnknown,
      connectorKind: value.connector_kind,
      tools: z.array(z.string()).parse(JSON.parse(value.granted_read_tools)), progress: snapshot ? snapshot.text : undefined }
  })
}
