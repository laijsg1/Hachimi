import type { DatabaseSync } from 'node:sqlite'
import { desktopTakeoverReasonSchema, desktopTakeoverWaitSchema } from '@hachimi/protocol'
import type { DesktopTakeoverReason, DesktopTakeoverWait, TurnV2 } from '@hachimi/protocol'
import { transaction } from './database.ts'
import {
  desktopTakeoverSchemaAvailable, desktopTakeoverWaitTtlMs, insertTakeoverWaitInTransaction, supersedeTakeoverWaits,
} from './desktop-takeover-ops.ts'
import type { PendingDesktopTakeover } from './desktop-takeover-ops.ts'
import { taskThreadsV2Version } from './migration-task-threads-v2.ts'
import { freezeModelRouting } from './model-routing-input.ts'
import type { RoutingInput } from './model-routing-input.ts'
import { findTask, insertTask, readTurnInput, storeTurnInput } from './primary-tasks.ts'
import { findRouterBatch } from './router-batches.ts'
import { ensureTaskChain } from './task-chains.ts'

export {
  desktopTakeoverSchemaAvailable,
  desktopTakeoverWaitTtlMs,
  insertTakeoverWaitInTransaction,
  supersedeTakeoverWaits,
  type PendingDesktopTakeover,
}

export type TakeoverResumeContext = {
  pausedTurnId: string
  reason: DesktopTakeoverReason
  summary: string | null
}

export type ConsumeTakeoverError =
  | 'takeover_wait_missing'
  | 'takeover_wait_stale'
  | 'takeover_wait_expired'
  | 'takeover_window_lost'
  | 'takeover_chain_busy'
  | 'takeover_desktop_denied'

export type ConsumeTakeoverResult =
  | { ok: true; task: TurnV2 }
  | { ok: false; error: ConsumeTakeoverError }

export function listActiveTakeoverWaits(db: DatabaseSync, now = Date.now()): DesktopTakeoverWait[] {
  if (!desktopTakeoverSchemaAvailable(db)) return []
  const rows = db.prepare(`
    SELECT w.id, w.scope_id, w.session_id, t.title, w.reason, w.summary, w.created_at_ms, w.expires_at_ms
    FROM desktop_takeover_waits w
    JOIN turns t ON t.id = w.turn_id
    WHERE w.status = 'waiting' AND w.expires_at_ms > ?
    ORDER BY w.created_at_ms DESC, w.rowid DESC
  `).all(now)
  return rows.map((row) => desktopTakeoverWaitSchema.parse({
    id: row.id,
    scopeId: row.scope_id,
    sessionId: row.session_id,
    title: row.title,
    reason: row.reason,
    summary: row.summary,
    createdAtMs: row.created_at_ms,
    expiresAtMs: row.expires_at_ms,
  }))
}

export function findTakeoverWait(db: DatabaseSync, waitId: string) {
  if (!desktopTakeoverSchemaAvailable(db)) return undefined
  const row = db.prepare(`
    SELECT id, scope_id, session_id, chain_id, turn_id, status, expires_at_ms
    FROM desktop_takeover_waits WHERE id = ?
  `).get(waitId)
  if (!row) return undefined
  return {
    id: String(row.id),
    scopeId: String(row.scope_id),
    sessionId: String(row.session_id),
    chainId: String(row.chain_id),
    turnId: String(row.turn_id),
    status: String(row.status),
    expiresAtMs: Number(row.expires_at_ms),
  }
}

export function consumeTakeoverWaitAndEnqueue(
  db: DatabaseSync,
  params: {
    waitId: string
    scopeId: string
    daemonInstanceId: string
    browserEpoch: number
    scopeIncarnation: number
    windowAlive: boolean
    runEpoch: string
    now: number
  },
): ConsumeTakeoverResult {
  return transaction(db, () => {
    if (!desktopTakeoverSchemaAvailable(db)) return { ok: false, error: 'takeover_wait_missing' }
    const wait = db.prepare(`
      SELECT * FROM desktop_takeover_waits WHERE id = ? AND scope_id = ?
    `).get(params.waitId, params.scopeId)
    if (!wait) return { ok: false, error: 'takeover_wait_missing' }
    if (wait.status !== 'waiting') return { ok: false, error: 'takeover_wait_stale' }
    if (Number(wait.expires_at_ms) <= params.now) {
      db.prepare(`
        UPDATE desktop_takeover_waits SET status = 'expired', updated_at_ms = ?
        WHERE id = ? AND status = 'waiting'
      `).run(params.now, String(wait.id))
      return { ok: false, error: 'takeover_wait_expired' }
    }
    if (
      !params.windowAlive
      || String(wait.daemon_instance_id) !== params.daemonInstanceId
      || Number(wait.browser_epoch) !== params.browserEpoch
      || Number(wait.scope_incarnation) !== params.scopeIncarnation
    ) {
      db.prepare(`
        UPDATE desktop_takeover_waits SET status = 'expired', updated_at_ms = ?
        WHERE id = ? AND status = 'waiting'
      `).run(params.now, String(wait.id))
      return { ok: false, error: 'takeover_window_lost' }
    }

    const pausedTurn = findTask(db, String(wait.turn_id))
    const pausedRow = db.prepare('SELECT rowid FROM turns WHERE id = ?').get(String(wait.turn_id))
    if (!pausedTurn || pausedTurn.executionStatus !== 'completed' || typeof pausedRow?.rowid !== 'number') {
      return { ok: false, error: 'takeover_wait_stale' }
    }

    const chainId = String(wait.chain_id)
    const chainTurnConflict = db.prepare(`
      SELECT 1 FROM task_chain_turns m JOIN turns t ON t.id = m.turn_id
      WHERE m.chain_id = ? AND t.id <> ? AND (t.execution_status IN ('queued','running','cancelling') OR t.rowid > ?)
      LIMIT 1
    `).get(chainId, pausedTurn.id, pausedRow.rowid)
    const chainSteerConflict = db.prepare(`
      SELECT 1 FROM task_chain_turns m JOIN steer_queue s ON s.target_turn_id = m.turn_id
      WHERE m.chain_id = ? AND s.status IN ('pending','dispatching') LIMIT 1
    `).get(chainId)
    const chainBindingConflict = db.prepare(`
      SELECT 1 FROM session_bindings WHERE chain_id = ? AND status IN ('busy','draining') LIMIT 1
    `).get(chainId)
    if (chainTurnConflict || chainSteerConflict || chainBindingConflict) {
      return { ok: false, error: 'takeover_chain_busy' }
    }

    const hasV24 = Number(db.prepare('PRAGMA user_version').get()?.user_version) >= taskThreadsV2Version
    const thread = hasV24
      ? db.prepare('SELECT routing_mode, pinned_model, pinned_thought_level FROM task_threads WHERE session_id = ?').get(pausedTurn.sessionId)
      : undefined
    if (thread) {
      const threadTurnConflict = db.prepare(`
        SELECT 1 FROM turns WHERE session_id = ? AND id <> ? AND (execution_status IN ('queued','running','cancelling') OR rowid > ?)
        LIMIT 1
      `).get(pausedTurn.sessionId, pausedTurn.id, pausedRow.rowid)
      const threadSteerConflict = db.prepare(`
        SELECT 1 FROM turns t JOIN steer_queue s ON s.target_turn_id = t.id
        WHERE t.session_id = ? AND s.status IN ('pending','dispatching') LIMIT 1
      `).get(pausedTurn.sessionId)
      if (threadTurnConflict || threadSteerConflict) {
        return { ok: false, error: 'takeover_chain_busy' }
      }
    }

    const pausedInput = readTurnInput(db, pausedTurn.id)
    if (!pausedInput.allowDesktop) {
      return { ok: false, error: 'takeover_desktop_denied' }
    }

    const routing: RoutingInput = thread ? {
      routingMode: thread.routing_mode === 'pinned' ? 'pinned' : 'auto',
      pinnedModel: typeof thread.pinned_model === 'string' ? thread.pinned_model : null,
      pinnedThoughtLevel: typeof thread.pinned_thought_level === 'string' ? thread.pinned_thought_level : null,
      complexityScore: pausedInput.routing.complexityScore,
    } : {
      ...freezeModelRouting(db),
      complexityScore: pausedInput.routing.complexityScore,
    }

    const successor = insertTask(db, {
      sessionId: pausedTurn.sessionId,
      userMessageId: pausedTurn.userMessageId,
      parentTurnId: pausedTurn.id,
      generation: pausedTurn.generation + 1,
      source: 'worker',
      title: pausedTurn.title,
      inputWatermarkSeq: pausedTurn.inputWatermarkSeq,
      memoryRevision: pausedTurn.memoryRevision,
      runEpoch: params.runEpoch,
      now: params.now,
    })
    storeTurnInput(db, successor, { ...pausedInput, routing })
    ensureTaskChain(db, successor, pausedTurn.id)

    const updated = db.prepare(`
      UPDATE desktop_takeover_waits
      SET status = 'resumed', resumed_turn_id = ?, updated_at_ms = ?
      WHERE id = ? AND status = 'waiting'
    `).run(successor.id, params.now, String(wait.id))
    if (updated.changes !== 1) throw new Error('desktop_takeover_consume_conflict')

    // Clear the interim pause-turn archive so settleContextEntry re-archives the final resumed reply.
    const batch = findRouterBatch(db, pausedTurn.sessionId, pausedTurn.userMessageId)
    if (batch) {
      db.prepare(`
        DELETE FROM archived_exchanges
        WHERE user_message_id IN (SELECT message_id FROM router_batch_members WHERE leader_id = ?)
      `).run(batch.leaderId)
      db.prepare('UPDATE router_batches SET reply_id = NULL WHERE leader_id = ?').run(batch.leaderId)
    } else {
      db.prepare('DELETE FROM archived_exchanges WHERE user_message_id = ?').run(pausedTurn.userMessageId)
    }

    return { ok: true, task: successor }
  })
}

export function cancelTakeoverWait(db: DatabaseSync, waitId: string, now = Date.now()): boolean {
  if (!desktopTakeoverSchemaAvailable(db)) return false
  const result = db.prepare(`
    UPDATE desktop_takeover_waits
    SET status = 'cancelled', updated_at_ms = ?
    WHERE id = ? AND status = 'waiting'
  `).run(now, waitId)
  return Number(result.changes) > 0
}

export type ExpireStaleTakeoverParams = {
  now: number
  daemonConnected: boolean
  daemonInstanceId?: string
  browserEpoch?: number
  views?: readonly { scopeId: string; incarnation: number; windowAlive: boolean }[]
  activeTakeoverScopeId?: string
}

export function rebaseTakeoverWaitsEpoch(db: DatabaseSync, params: {
  now: number; daemonInstanceId: string; previousEpoch: number; browserEpoch: number
  views: readonly { scopeId: string; incarnation: number; windowAlive: boolean }[]
}) {
  return transaction(db, () => {
    if (!desktopTakeoverSchemaAvailable(db)) return
    const update = db.prepare(`
      UPDATE desktop_takeover_waits SET browser_epoch = ?, updated_at_ms = ?
      WHERE status = 'waiting' AND daemon_instance_id = ? AND browser_epoch >= ? AND browser_epoch < ?
        AND scope_id = ? AND scope_incarnation = ?
    `)
    for (const view of params.views) {
      if (view.windowAlive) update.run(params.browserEpoch, params.now, params.daemonInstanceId,
        params.previousEpoch, params.browserEpoch, view.scopeId, view.incarnation)
    }
  })
}

export function expireStaleTakeoverWaits(db: DatabaseSync, params: ExpireStaleTakeoverParams): number {
  return transaction(db, () => {
    if (!desktopTakeoverSchemaAvailable(db)) return 0
    const rows = db.prepare(`
      SELECT id, scope_id, daemon_instance_id, browser_epoch, scope_incarnation, expires_at_ms
      FROM desktop_takeover_waits
      WHERE status = 'waiting'
    `).all()
    if (!rows.length) return 0

    let expired = 0
    const expireStmt = db.prepare(`
      UPDATE desktop_takeover_waits SET status = 'expired', updated_at_ms = ?
      WHERE id = ? AND status = 'waiting'
    `)
    const extendStmt = db.prepare(`
      UPDATE desktop_takeover_waits SET expires_at_ms = ?, updated_at_ms = ?
      WHERE id = ? AND status = 'waiting'
    `)

    for (const row of rows) {
      const id = String(row.id)
      const scopeId = String(row.scope_id)
      const isTakingOver = params.activeTakeoverScopeId !== undefined && scopeId === params.activeTakeoverScopeId

      if (params.daemonConnected) {
        const daemonMismatch = params.daemonInstanceId !== undefined && String(row.daemon_instance_id) !== params.daemonInstanceId
        const epochMismatch = params.browserEpoch !== undefined && Number(row.browser_epoch) !== params.browserEpoch
        const view = params.views?.find((candidate) => candidate.scopeId === scopeId)
        const viewLost = params.views !== undefined && (!view || !view.windowAlive || view.incarnation !== Number(row.scope_incarnation))
        if (daemonMismatch || epochMismatch || viewLost) {
          expired += Number(expireStmt.run(params.now, id).changes)
          continue
        }
      }

      if (isTakingOver) {
        if (Number(row.expires_at_ms) < params.now + 5 * 60_000) {
          extendStmt.run(params.now + desktopTakeoverWaitTtlMs, params.now, id)
        }
        continue
      }

      if (params.daemonConnected && Number(row.expires_at_ms) <= params.now) {
        expired += Number(expireStmt.run(params.now, id).changes)
      } else if (!params.daemonConnected && params.daemonInstanceId === 'local' && Number(row.expires_at_ms) <= params.now) {
        expired += Number(expireStmt.run(params.now, id).changes)
      }
    }
    return expired
  })
}

export function readTakeoverResumeContext(db: DatabaseSync, turnId: string): TakeoverResumeContext | undefined {
  if (!desktopTakeoverSchemaAvailable(db)) return undefined
  const row = db.prepare(`
    SELECT turn_id, reason, summary
    FROM desktop_takeover_waits
    WHERE resumed_turn_id = ?
    LIMIT 1
  `).get(turnId)
  if (!row) return undefined
  const reason = desktopTakeoverReasonSchema.safeParse(row.reason)
  if (!reason.success) return undefined
  return {
    pausedTurnId: String(row.turn_id),
    reason: reason.data,
    summary: typeof row.summary === 'string' ? row.summary : null,
  }
}
