import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { transaction } from './database.ts'
import { insertTask } from './primary-tasks.ts'
import { readState } from './runtime-state.ts'
import { sessionCacheV3Version } from './migration-session-cache-v3.ts'
import { turnV2From } from './rows.ts'
import { taskChainId, taskChainSchemaAvailable } from './task-chains.ts'
import { cancelPendingForTurn } from './permissions.ts'
import { settleWorkerDelivery } from './session-bindings.ts'
import { touchSession } from './sessions.ts'

export type HandbackReason = 'wrong_chain' | 'wrong_scope' | 'missing_context' | 'misrouted_control'
export type HandbackSuggestedAction = 'direct_reply' | 'new_chain' | 'open_task_thread' | 'clarify' | 'other_chain'

export type HandbackInput = {
  reason: HandbackReason
  summary: string
  suggestedAction?: HandbackSuggestedAction
  suggestedChainId?: string
}

export type WorkerHandbackRecord = {
  id: string
  workerTurnId: string
  workerGeneration: number
  chainId: string | null
  primarySessionId: string
  originUserMessageId: string
  reason: HandbackReason
  summary: string
  suggestedAction: HandbackSuggestedAction | null
  suggestedChainId: string | null
  routerTurnId: string
  createdAtMs: number
}

function handbackSchemaAvailable(db: DatabaseSync) {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= sessionCacheV3Version
}

export function isPrimaryWorkerTurn(db: DatabaseSync, task: TurnV2) {
  if (task.source !== 'worker' || !handbackSchemaAvailable(db)) return false
  const primaryId = readState(db, 'primary_session_id')
  if (typeof primaryId !== 'string' || task.sessionId !== primaryId) return false
  return !db.prepare('SELECT 1 FROM task_threads WHERE session_id = ?').get(task.sessionId)
}

function workerLineageTurnIds(db: DatabaseSync, task: TurnV2) {
  const chainId = taskChainSchemaAvailable(db) ? (taskChainId(db, task.id) ?? null) : null
  const rows = db.prepare(`
    WITH RECURSIVE lineage(id) AS (
      SELECT ?
      UNION
      SELECT t.parent_turn_id FROM turns t JOIN lineage l ON t.id = l.id
      WHERE t.parent_turn_id IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM turns p WHERE p.id = t.parent_turn_id AND p.source = 'worker'
            AND p.session_id = ? AND p.user_message_id = ?
        )
    ),
    same_origin(id) AS (
      SELECT id FROM lineage
      UNION
      SELECT t.id FROM turns t
      ${chainId ? 'LEFT JOIN task_chain_turns ct ON ct.turn_id = t.id' : ''}
      WHERE t.session_id = ? AND t.user_message_id = ? AND t.source = 'worker'
        ${chainId ? 'AND (ct.chain_id IS NULL OR ct.chain_id = ?)' : ''}
    )
    SELECT id FROM same_origin
  `).all(task.id, task.sessionId, task.userMessageId, task.sessionId, task.userMessageId, ...(chainId ? [chainId] : []))
  return rows.flatMap(({ id }) => typeof id === 'string' ? [id] : [])
}

function sideEffectRejection(db: DatabaseSync, turnIds: readonly string[]): HandbackEligibility | undefined {
  if (!turnIds.length) return
  const idsJson = JSON.stringify(turnIds)
  const receipt = db.prepare(`
    SELECT status FROM operation_receipts
    WHERE turn_id IN (SELECT value FROM json_each(?))
    ORDER BY CASE status WHEN 'dispatched_unknown' THEN 0 ELSE 1 END, rowid DESC LIMIT 1
  `).get(idsJson)
  if (receipt) {
    return receipt.status === 'dispatched_unknown'
      ? { ok: false, error: 'unknown_external_operation', requiresReview: true }
      : { ok: false, error: 'external_operation_already_recorded' }
  }
  if (db.prepare('SELECT 1 FROM broker_approvals WHERE turn_id IN (SELECT value FROM json_each(?)) LIMIT 1').get(idsJson)) {
    return { ok: false, error: 'broker_approval_already_recorded' }
  }
  if (db.prepare("SELECT 1 FROM permission_requests WHERE turn_id IN (SELECT value FROM json_each(?)) AND status = 'approved' LIMIT 1").get(idsJson)) {
    return { ok: false, error: 'approved_permission_already_recorded' }
  }
}

export function handbackEnabled(db: DatabaseSync, task: TurnV2) {
  if (!isPrimaryWorkerTurn(db, task)) return false
  if (db.prepare('SELECT 1 FROM worker_handbacks WHERE origin_user_message_id = ?').get(task.userMessageId)) return false
  const priorTurnIds = workerLineageTurnIds(db, task).filter((id) => id !== task.id)
  return !sideEffectRejection(db, priorTurnIds)
}

export type HandbackEligibility =
  | { ok: true }
  | { ok: false; error: string; requiresReview?: boolean }

export function checkHandbackEligibility(db: DatabaseSync, task: TurnV2): HandbackEligibility {
  if (!isPrimaryWorkerTurn(db, task)) return { ok: false, error: 'handback_not_primary_worker' }
  const live = db.prepare(`
    SELECT 1 FROM turns WHERE id = ? AND generation = ? AND run_epoch = ? AND source = 'worker' AND execution_status = 'running'
  `).get(task.id, task.generation, task.runEpoch)
  if (!live) return { ok: false, error: 'handback_turn_not_live' }
  if (db.prepare('SELECT 1 FROM worker_handbacks WHERE origin_user_message_id = ?').get(task.userMessageId)) {
    return { ok: false, error: 'already_handed_back' }
  }
  return sideEffectRejection(db, workerLineageTurnIds(db, task)) ?? { ok: true }
}

function copyOriginRouterInputs(db: DatabaseSync, task: TurnV2, routerTurnId: string) {
  const source = db.prepare(`
    SELECT * FROM turn_inputs WHERE turn_id = COALESCE(
      (SELECT router_turn_id FROM worker_dispatches WHERE worker_turn_id = ?),
      (SELECT id FROM turns WHERE user_message_id = ? AND session_id = ? AND source = 'router' ORDER BY rowid ASC LIMIT 1),
      ?,
      ?
    )
  `).get(task.id, task.userMessageId, task.sessionId, task.parentTurnId ?? task.id, task.id)
  if (!source) throw new Error('handback_origin_input_missing')
  const context = typeof source.context === 'string'
    ? String(db.prepare("SELECT CASE WHEN json_valid(?) THEN json_remove(?, '$.routerBatch') ELSE ? END AS value")
      .get(source.context, source.context, source.context)?.value ?? source.context)
    : null
  db.prepare(`
    INSERT INTO turn_inputs (turn_id, instruction, attachment_ids, desktop, context, allow_workbench_tools, allow_desktop,
      routing_mode, pinned_model, pinned_thought_level, complexity_score)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    routerTurnId,
    String(source.instruction),
    String(source.attachment_ids),
    Number(source.desktop),
    context,
    Number(source.allow_workbench_tools),
    Number(source.allow_desktop),
    String(source.routing_mode),
    source.pinned_model ?? null,
    source.pinned_thought_level ?? null,
    source.complexity_score ?? null,
  )
}

export function commitWorkerHandback(db: DatabaseSync, task: TurnV2, handback: HandbackInput, now: number, epoch: string) {
  return transaction(db, () => {
    if (!checkHandbackEligibility(db, task).ok) return
    const chainId = taskChainSchemaAvailable(db) ? taskChainId(db, task.id) ?? null : null
    const wasPrompted = chainId && Boolean(db.prepare(`
      SELECT 1 FROM session_deliveries WHERE turn_id = ? AND generation = ? AND state IN ('sending','committed','unknown') LIMIT 1
    `).get(task.id, task.generation))

    const updated = db.prepare(`
      UPDATE turns SET execution_status = 'cancelled', reason = 'handed_back_to_router', ended_at_ms = max(started_at_ms, ?)
      WHERE id = ? AND generation = ? AND run_epoch = ? AND source = 'worker' AND execution_status = 'running'
      RETURNING *
    `).get(now, task.id, task.generation, task.runEpoch)
    if (!updated) return
    const permissions = cancelPendingForTurn(db, task.id, now)
    settleWorkerDelivery(db, task, 'cancelled', wasPrompted ? 'handed_back_to_router' : undefined)
    if (wasPrompted && chainId) {
      db.prepare(`
        UPDATE session_bindings SET status = 'invalid', invalidation_reason = 'handed_back_to_router', version = version + 1,
          owner_turn_id = NULL, owner_generation = NULL, owner_epoch = NULL
        WHERE chain_id = ? AND status <> 'invalid'
      `).run(chainId)
    }

    const routerTurn = insertTask(db, {
      sessionId: task.sessionId,
      userMessageId: task.userMessageId,
      parentTurnId: task.id,
      source: 'router',
      title: '请求',
      generation: 1,
      inputWatermarkSeq: task.inputWatermarkSeq,
      memoryRevision: task.memoryRevision,
      runEpoch: epoch,
      now,
    })
    copyOriginRouterInputs(db, task, routerTurn.id)

    const suggestedChainId = taskChainSchemaAvailable(db) && handback.suggestedAction === 'other_chain' && handback.suggestedChainId
      && db.prepare('SELECT 1 FROM task_chains WHERE id = ? AND primary_session_id = ? AND thread_session_id IS NULL')
        .get(handback.suggestedChainId, task.sessionId)
      ? handback.suggestedChainId : null

    db.prepare(`
      INSERT INTO worker_handbacks (id, worker_turn_id, worker_generation, chain_id, primary_session_id,
        origin_user_message_id, reason, summary, suggested_action, suggested_chain_id, router_turn_id, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(randomUUID(), task.id, task.generation, chainId, task.sessionId, task.userMessageId,
      handback.reason, handback.summary, handback.suggestedAction ?? null, suggestedChainId, routerTurn.id, now)

    db.prepare(`
      INSERT INTO router_decisions (router_turn_id, origin_user_message_id, phase, allow_fallback_dispatch, updated_at_ms)
      VALUES (?, ?, 'pending', 0, ?)
    `).run(routerTurn.id, task.userMessageId, now)

    touchSession(db, task.sessionId, now)
    return { cancelledTask: turnV2From(updated), routerTurn, permissions }
  })
}

export function readRouterHandback(db: DatabaseSync, routerTurnId: string): WorkerHandbackRecord | undefined {
  if (!handbackSchemaAvailable(db)) return
  const row = db.prepare('SELECT * FROM worker_handbacks WHERE router_turn_id = ?').get(routerTurnId)
  if (!row) return
  return {
    id: String(row.id),
    workerTurnId: String(row.worker_turn_id),
    workerGeneration: Number(row.worker_generation),
    chainId: typeof row.chain_id === 'string' ? row.chain_id : null,
    primarySessionId: String(row.primary_session_id),
    originUserMessageId: String(row.origin_user_message_id),
    reason: row.reason as HandbackReason,
    summary: String(row.summary),
    suggestedAction: typeof row.suggested_action === 'string' ? row.suggested_action as HandbackSuggestedAction : null,
    suggestedChainId: typeof row.suggested_chain_id === 'string' ? row.suggested_chain_id : null,
    routerTurnId: String(row.router_turn_id),
    createdAtMs: Number(row.created_at_ms),
  }
}
