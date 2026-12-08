import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { transaction } from './database.ts'
import { turnV2From } from './rows.ts'
import { taskChainSchemaAvailable } from './task-chains.ts'
import { sessionCacheV3Version } from './migration-session-cache-v3.ts'
import { cancelPendingForTurn } from './permissions.ts'

export type ReadyWorkerBinding = {
  homeScope: string
  chainId: string
  accountId: string
  credentialFingerprint: string
  storageBackend: string
  agySessionId: string
  lastRunEpoch: string | null
  lastModelCallMs: number | null
  estimatedContextTokens: number | null
}

function handbackTableAvailable(db: DatabaseSync) {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= sessionCacheV3Version
}

export function invalidateRouterCacheState(db: DatabaseSync, reason: string) {
  if (!taskChainSchemaAvailable(db)) return
  transaction(db, () => {
    db.exec(`
      UPDATE session_deliveries
      SET state = CASE state WHEN 'sending' THEN 'unknown' ELSE 'abandoned' END
      WHERE state IN ('prepared', 'sending')
        AND home_scope IN (SELECT home_scope FROM session_bindings WHERE router_id IS NOT NULL)
    `)
    db.prepare(`
      UPDATE session_bindings
      SET status = 'invalid', invalidation_reason = ?, version = version + 1,
        owner_turn_id = NULL, owner_generation = NULL, owner_epoch = NULL
      WHERE router_id IS NOT NULL AND status <> 'invalid'
    `).run(reason)
    db.exec(`
      UPDATE router_sessions
      SET last_consumed_seq = 0, settled_order = 0, memory_revision = 0, ambient_revision = 0,
        active_tasks_digest = NULL, projection_json = '{}'
    `)
  })
}

export function listStaleRunningWorkers(db: DatabaseSync, runEpoch: string): TurnV2[] {
  return db.prepare(`
    SELECT * FROM turns
    WHERE run_epoch <> ? AND source = 'worker' AND execution_status IN ('running', 'cancelling')
    ORDER BY rowid
  `).all(runEpoch).map(turnV2From)
}

export function workerRecoveryCandidateInfo(db: DatabaseSync, task: TurnV2, now: number) {
  const row = db.prepare('SELECT started_at_ms, heartbeat_at_ms FROM turns WHERE id = ?').get(task.id)
  const startedAt = typeof row?.started_at_ms === 'number' ? row.started_at_ms : task.startedAtMs
  const heartbeatAt = typeof row?.heartbeat_at_ms === 'number' ? row.heartbeat_at_ms : null
  const ageExceeded = now - startedAt > 15 * 60_000 || (heartbeatAt !== null && now - heartbeatAt > 15 * 60_000)

  const hasReceipt = Boolean(db.prepare('SELECT 1 FROM operation_receipts WHERE turn_id = ? LIMIT 1').get(task.id))
  const hasApproval = Boolean(db.prepare('SELECT 1 FROM broker_approvals WHERE turn_id = ? LIMIT 1').get(task.id))
  const hasApprovedPermission = Boolean(db.prepare(
    "SELECT 1 FROM permission_requests WHERE turn_id = ? AND status = 'approved' LIMIT 1",
  ).get(task.id))
  const hasUnsafeDelivery = Boolean(db.prepare(`
    SELECT 1 FROM session_deliveries d
    JOIN session_bindings sb ON sb.home_scope = d.home_scope
    WHERE d.turn_id = ? AND sb.chain_id IS NOT NULL AND d.state IN ('sending', 'unknown') LIMIT 1
  `).get(task.id))
  const hasAbandonedDelivery = Boolean(db.prepare(`
    SELECT 1 FROM session_deliveries d
    JOIN session_bindings sb ON sb.home_scope = d.home_scope
    WHERE d.turn_id = ? AND sb.chain_id IS NOT NULL AND d.state = 'abandoned' LIMIT 1
  `).get(task.id))
  const hasHandback = handbackTableAvailable(db) && Boolean(db.prepare(
    'SELECT 1 FROM worker_handbacks WHERE worker_turn_id = ? LIMIT 1',
  ).get(task.id))

  const homeScopes = new Set<string>()
  const reportScopes = new Set<string>([task.id])
  if (taskChainSchemaAvailable(db)) {
    for (const b of db.prepare('SELECT home_scope, report_scope FROM session_bindings WHERE owner_turn_id = ? AND chain_id IS NOT NULL').all(task.id)) {
      if (typeof b.home_scope === 'string') homeScopes.add(b.home_scope)
      if (typeof b.report_scope === 'string') reportScopes.add(b.report_scope)
    }
    for (const d of db.prepare(`
      SELECT d.home_scope FROM session_deliveries d
      JOIN session_bindings sb ON sb.home_scope = d.home_scope
      WHERE d.turn_id = ? AND sb.chain_id IS NOT NULL
    `).all(task.id)) {
      if (typeof d.home_scope === 'string') homeScopes.add(d.home_scope)
    }
  }

  const dbUnsafe = task.executionStatus !== 'running' || ageExceeded || hasReceipt || hasApproval
    || hasApprovedPermission || hasUnsafeDelivery || hasAbandonedDelivery || hasHandback
  return { dbUnsafe, homeScopes: [...homeScopes], reportScopes: [...reportScopes] }
}

export function requeueUntouchedWorker(db: DatabaseSync, task: TurnV2, runEpoch: string, now: number) {
  return transaction(db, () => {
    const { dbUnsafe } = workerRecoveryCandidateInfo(db, task, now)
    if (dbUnsafe) return false
    if (taskChainSchemaAvailable(db)) {
      db.prepare(`
        UPDATE session_deliveries SET state = 'abandoned'
        WHERE turn_id = ? AND state = 'prepared'
          AND home_scope IN (SELECT home_scope FROM session_bindings WHERE chain_id IS NOT NULL)
      `).run(task.id)
      const bindings = db.prepare('SELECT home_scope, agy_session_id, negotiated_model, last_run_epoch, invalidation_reason FROM session_bindings WHERE owner_turn_id = ? AND chain_id IS NOT NULL').all(task.id)
      for (const b of bindings) {
        const canKeepReady = b.invalidation_reason === null && typeof b.agy_session_id === 'string' && typeof b.negotiated_model === 'string' && typeof b.last_run_epoch === 'string'
        db.prepare(`
          UPDATE session_bindings
          SET status = ?, invalidation_reason = coalesce(invalidation_reason, ?), report_scope = CASE WHEN invalidation_reason IS NOT NULL THEN report_scope END,
            owner_turn_id = NULL, owner_generation = NULL, owner_epoch = NULL, version = version + 1
          WHERE home_scope = ?
        `).run(canKeepReady ? 'ready' : 'invalid', canKeepReady ? null : 'worker_requeued_pre_prompt', String(b.home_scope))
      }
    }
    cancelPendingForTurn(db, task.id, now)
    const result = db.prepare(`
      UPDATE turns SET execution_status = 'queued', run_epoch = ?, heartbeat_at_ms = NULL, started_at_ms = queued_at_ms
      WHERE id = ? AND execution_status = 'running' AND run_epoch <> ?
    `).run(runEpoch, task.id, runEpoch)
    return result.changes === 1
  })
}

export function invalidateWorkerScopes(db: DatabaseSync, homeScopes: readonly string[], reason: string) {
  if (!taskChainSchemaAvailable(db) || !homeScopes.length) return
  transaction(db, () => {
    for (const scope of homeScopes) {
      db.prepare("UPDATE session_deliveries SET state = CASE state WHEN 'sending' THEN 'unknown' ELSE 'abandoned' END WHERE home_scope = ? AND state IN ('prepared', 'sending')").run(scope)
      db.prepare(`
        UPDATE session_bindings
        SET status = 'invalid', invalidation_reason = coalesce(invalidation_reason, ?), version = version + 1,
          owner_turn_id = NULL, owner_generation = NULL, owner_epoch = NULL
        WHERE home_scope = ? AND status <> 'invalid'
      `).run(reason, scope)
    }
  })
}

export function listReadyWorkerBindings(db: DatabaseSync): ReadyWorkerBinding[] {
  if (!taskChainSchemaAvailable(db)) return []
  return db.prepare(`
    SELECT home_scope, chain_id, account_id, credential_fingerprint, storage_backend,
      agy_session_id, last_run_epoch, last_model_call_ms, estimated_context_tokens
    FROM session_bindings
    WHERE chain_id IS NOT NULL AND status = 'ready'
  `).all().map((row) => ({
    homeScope: String(row.home_scope),
    chainId: String(row.chain_id),
    accountId: String(row.account_id),
    credentialFingerprint: String(row.credential_fingerprint),
    storageBackend: String(row.storage_backend),
    agySessionId: String(row.agy_session_id),
    lastRunEpoch: typeof row.last_run_epoch === 'string' ? row.last_run_epoch : null,
    lastModelCallMs: typeof row.last_model_call_ms === 'number' ? row.last_model_call_ms : null,
    estimatedContextTokens: typeof row.estimated_context_tokens === 'number' ? row.estimated_context_tokens : null,
  }))
}

export function invalidateWorkerBinding(db: DatabaseSync, homeScope: string, reason: string) {
  if (!taskChainSchemaAvailable(db)) return
  db.prepare(`
    UPDATE session_bindings
    SET status = 'invalid', invalidation_reason = coalesce(invalidation_reason, ?), version = version + 1,
      owner_turn_id = NULL, owner_generation = NULL, owner_epoch = NULL
    WHERE home_scope = ? AND status <> 'invalid'
  `).run(reason, homeScope)
}

export function invalidateNonReadyWorkerBindings(db: DatabaseSync, reason: string) {
  if (!taskChainSchemaAvailable(db)) return
  transaction(db, () => {
    db.exec(`
      UPDATE session_deliveries
      SET state = CASE state WHEN 'sending' THEN 'unknown' ELSE 'abandoned' END
      WHERE state IN ('prepared', 'sending')
        AND home_scope IN (SELECT home_scope FROM session_bindings WHERE chain_id IS NOT NULL)
    `)
    db.prepare(`
      UPDATE session_bindings
      SET status = 'invalid', invalidation_reason = coalesce(invalidation_reason, ?), version = version + 1,
        owner_turn_id = NULL, owner_generation = NULL, owner_epoch = NULL
      WHERE chain_id IS NOT NULL AND status IN ('new', 'busy', 'draining')
    `).run(reason)
  })
}
