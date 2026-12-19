import { hasExternalForget, turnForgotMemory } from './memory-privacy.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { z } from 'zod'
import { memoryTailLimitBytes } from '../memory-format.ts'
import { transaction } from './database.ts'
import { interactiveSubsessionVersion } from './migration-interactive-subsession.ts'
import { memoryV2Version } from './migration-memory-v2.ts'
import { sessionCacheV3Version } from './migration-session-cache-v3.ts'
import { sessionCacheV4Version } from './migration-session-cache-v4.ts'
import { sessionCacheV5Version } from './migration-session-cache-v5.ts'
import { taskThreadsV2Version } from './migration-task-threads-v2.ts'
import { taskChainId, taskChainSchemaAvailable } from './task-chains.ts'
import { readValidTaskThreadCompaction } from './task-threads.ts'

function maintenanceGuard(db: DatabaseSync) {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= interactiveSubsessionVersion ? ' AND auto_compact_epoch IS NULL' : ''
}

function hasPurgedAtMs(db: DatabaseSync) {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= sessionCacheV4Version
}

const storedBinding = z.object({
  home_scope: z.uuid(), status: z.enum(['new', 'ready', 'busy', 'draining']),
  account_id: z.string(), credential_fingerprint: z.string(), storage_backend: z.string(), cwd: z.string(),
  project_identity: z.string().nullable(), agy_session_id: z.string().nullable(), provider_version: z.string().nullable(),
  negotiated_model: z.string().nullable(), thought_level: z.string().nullable(), report_scope: z.string().nullable(),
  tool_profile: z.string(), mcp_signature: z.string(), environment_digest: z.string(),
  last_run_epoch: z.string().nullable().optional(),
  last_model_call_ms: z.int().nullable(), estimated_context_tokens: z.int().nullable(),
  committed_privacy_revision: z.int().optional(), memory_reseed_pending: z.int().optional(), auto_compacted_at_ms: z.int().nullable().optional(), version: z.int(),
})
export type StoredBinding = z.infer<typeof storedBinding>
export type BindingEnvironment = {
  account: string; credential: string; backend: string; cwd: string; project: string | null; reportScope: string
  profile: string; mcp: string; digest: string
}
export type BindingFence = {
  chainId: string; homeScope: string; fence: number; deliveryId: string; turn: Pick<TurnV2, 'id' | 'generation' | 'runEpoch'>
}
type Selection = { accept: (binding: StoredBinding) => string | undefined; inputDigest: string }

function owner({ homeScope, fence, turn }: BindingFence) {
  return [homeScope, fence, turn.id, turn.generation, turn.runEpoch] as const
}

const matches = `home_scope=? AND version=? AND owner_turn_id=? AND owner_generation=? AND owner_epoch=?
  AND status IN ('busy','draining')`
const running = `EXISTS (SELECT 1 FROM turns t WHERE t.id=owner_turn_id AND t.generation=owner_generation
  AND t.run_epoch=owner_epoch AND t.execution_status='running')`

export function readyWorkerBinding(db: DatabaseSync, chainId: string) {
  const row = db.prepare("SELECT * FROM session_bindings WHERE chain_id=? AND status IN ('new','ready')").get(chainId)
  return row && storedBinding.parse(row)
}

export function claimWorkerBinding(db: DatabaseSync, task: TurnV2, attempt: number, env: BindingEnvironment, selection: Selection) {
  return transaction(db, () => claimInTransaction(db, task, attempt, env, selection))
}

function claimInTransaction(db: DatabaseSync, task: TurnV2, attempt: number, env: BindingEnvironment, selection: Selection, deliveryId?: string) {
  const chainId = taskChainId(db, task.id)
  const actual = db.prepare(`
    SELECT m.id, m.seq, (SELECT id FROM steer_queue WHERE successor_turn_id=t.id AND status='consumed') AS steer
    FROM turns t JOIN messages m ON m.id=t.user_message_id AND m.session_id=t.session_id
    WHERE t.id=? AND t.generation=? AND t.run_epoch=? AND t.execution_status='running' AND t.source='worker'
  `).get(task.id, task.generation, task.runEpoch)
  if (!chainId || !actual) return
  const row = db.prepare("SELECT * FROM session_bindings WHERE chain_id=? AND status<>'invalid'").get(chainId)
  if (row?.auto_compact_epoch) return
  let previous = row && storedBinding.parse(row)
  if (previous?.status === 'busy' || previous?.status === 'draining') return
  const reason = previous && selection.accept(previous)
  let invalidated: string | undefined
  if (previous && reason) {
    invalidated = previous.home_scope
    db.prepare("UPDATE session_bindings SET status='invalid', invalidation_reason=?, version=version+1 WHERE home_scope=?")
      .run(reason, invalidated)
    previous = undefined
  }
  const homeScope = previous?.home_scope ?? randomUUID()
  if (!previous) db.prepare(`
    INSERT INTO session_bindings(home_scope,chain_id,account_id,credential_fingerprint,storage_backend,cwd,project_identity,
      report_scope,tool_profile,mcp_signature,environment_digest,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,'new')
  `).run(homeScope, chainId, env.account, env.credential, env.backend, env.cwd, env.project, env.reportScope, env.profile, env.mcp, env.digest)
  const claimed = db.prepare(`
    UPDATE session_bindings SET status='busy',version=version+1,report_scope=?,mcp_signature=?,owner_turn_id=?,owner_generation=?,owner_epoch=?,
      last_process_id=NULL,last_process_generation=NULL
    WHERE home_scope=? AND status IN ('new','ready') AND version=? ${maintenanceGuard(db)} RETURNING version
  `).get(env.reportScope, env.mcp, task.id, task.generation, task.runEpoch, homeScope, previous?.version ?? 0)
  if (typeof claimed?.version !== 'number') throw new Error('session_binding_claim_conflict')
  const fence = claimed.version
  const id = deliveryId ?? randomUUID()
  if (deliveryId) {
    const updated = db.prepare("UPDATE session_deliveries SET home_scope=?,fence=?,target_json=json_set(target_json,'$.reportScope',?) WHERE id=? AND state='prepared'").run(homeScope, fence, env.reportScope, id)
    if (updated.changes !== 1) throw new Error('session_delivery_rebind_conflict')
  } else db.prepare(`
    INSERT INTO session_deliveries(id,home_scope,turn_id,generation,attempt_no,run_epoch,fence,origin_message_id,members_json,target_json,state)
    VALUES(?,?,?,?,?,?,?,?,?,?,'prepared')
  `).run(id, homeScope, task.id, task.generation, attempt, task.runEpoch, fence, String(actual.id),
    JSON.stringify([{ messageId: String(actual.id), seq: Number(actual.seq), ...(typeof actual.steer === 'string' && { steerId: actual.steer }) }]),
    JSON.stringify({ seq: task.inputWatermarkSeq, revision: task.memoryRevision, inputDigest: selection.inputDigest, reportScope: env.reportScope }))
  const lease: BindingFence = { chainId, homeScope, fence, deliveryId: id, turn: task }
  return { lease, previous, invalidated }
}

export function claimCompactWorkerBinding(
  db: DatabaseSync,
  task: TurnV2,
  attempt: number,
  buildEnv: (previous: StoredBinding) => BindingEnvironment,
  accept: (previous: StoredBinding, env: BindingEnvironment) => string | undefined,
  inputDigest: string,
) {
  return transaction(db, () => {
    const chainId = taskChainId(db, task.id)
    const actual = db.prepare(`
      SELECT m.id, m.seq FROM turns t JOIN messages m ON m.id=t.user_message_id AND m.session_id=t.session_id
      WHERE t.id=? AND t.generation=? AND t.run_epoch=? AND t.execution_status='running' AND t.source='worker'
    `).get(task.id, task.generation, task.runEpoch)
    if (!chainId || !actual) return { status: 'none' as const }
    const row = db.prepare("SELECT * FROM session_bindings WHERE chain_id=? AND status<>'invalid'").get(chainId)
    if (row?.auto_compact_epoch) return { status: 'busy' as const }
    const previous = row && storedBinding.parse(row)
    if (!previous) return { status: 'none' as const }
    if (previous.status === 'busy' || previous.status === 'draining') return { status: 'busy' as const }
    const env = buildEnv(previous)
    const reason = accept(previous, env)
    if (reason) {
      db.prepare("UPDATE session_bindings SET status='invalid', invalidation_reason=?, version=version+1 WHERE home_scope=?")
        .run(reason, previous.home_scope)
      return { status: 'incompatible' as const, reason, invalidated: previous.home_scope }
    }
    const homeScope = previous.home_scope
    const claimed = db.prepare(`
      UPDATE session_bindings SET status='busy',version=version+1,report_scope=?,mcp_signature=?,owner_turn_id=?,owner_generation=?,owner_epoch=?,
        last_process_id=NULL,last_process_generation=NULL
      WHERE home_scope=? AND status='ready' AND version=? ${maintenanceGuard(db)} RETURNING version
    `).get(env.reportScope, env.mcp, task.id, task.generation, task.runEpoch, homeScope, previous.version)
    if (typeof claimed?.version !== 'number') throw new Error('session_binding_claim_conflict')
    const fence = claimed.version
    const deliveryId = randomUUID()
    const committedRevision = committedWorkerMemoryRevision(db, homeScope)
    db.prepare(`
      INSERT INTO session_deliveries(id,home_scope,turn_id,generation,attempt_no,run_epoch,fence,origin_message_id,members_json,target_json,state)
      VALUES(?,?,?,?,?,?,?,?,?,?,'prepared')
    `).run(deliveryId, homeScope, task.id, task.generation, attempt, task.runEpoch, fence, String(actual.id),
      JSON.stringify([{ messageId: String(actual.id), seq: Number(actual.seq) }]),
      JSON.stringify({ seq: task.inputWatermarkSeq, revision: committedRevision, inputDigest, reportScope: env.reportScope }))
    const lease: BindingFence = { chainId, homeScope, fence, deliveryId, turn: task }
    return { status: 'claimed' as const, lease, previous, env }
  })
}

export function invalidateChainBindings(db: DatabaseSync, chainId: string, reason: string) {
  return transaction(db, () => {
    return db.prepare(`
      UPDATE session_bindings SET status='invalid', invalidation_reason=COALESCE(invalidation_reason, ?), version=version+1
      WHERE chain_id=? AND status IN ('new','ready') ${maintenanceGuard(db)}
    `).run(reason, chainId).changes
  })
}

export function rebindWorkerDelivery(db: DatabaseSync, prior: BindingFence, task: TurnV2, attempt: number,
  env: BindingEnvironment, inputDigest: string) {
  return transaction(db, () => {
    // A drained negotiation can already have returned the untouched HOME to its prior owner.
    // Reuse the same delivery row only while that exact restoration still owns the chain.
    const restored = db.prepare(`UPDATE session_deliveries SET state='prepared'
      WHERE id=? AND home_scope=? AND fence=? AND state='abandoned' AND EXISTS (
        SELECT 1 FROM session_bindings WHERE home_scope=? AND status='ready' AND version=? ${maintenanceGuard(db)}
      ) AND EXISTS (SELECT 1 FROM turns WHERE id=? AND generation=? AND run_epoch=? AND execution_status='running')`)
      .run(prior.deliveryId, prior.homeScope, prior.fence, prior.homeScope, prior.fence + 1, task.id, task.generation, task.runEpoch)
    if (!restored.changes) {
      if (!db.prepare(`SELECT 1 FROM session_bindings WHERE ${matches} AND status='busy' AND ${running}
        AND EXISTS(SELECT 1 FROM session_deliveries WHERE id=? AND state='prepared')`).get(...owner(prior), prior.deliveryId)) return
      if (!releaseBinding(db, prior, false, 'resume_setup_failed')) return
    }
    const next = claimInTransaction(db, task, attempt, env, { inputDigest, accept: () => 'resume_setup_failed' }, prior.deliveryId)
    if (!next) throw new Error('session_delivery_rebind_conflict')
    return next.lease
  })
}

export function restoreUnsentWorkerBinding(db: DatabaseSync, lease: BindingFence, previous: StoredBinding) {
  return transaction(db, () => {
    const restored = db.prepare(`UPDATE session_bindings SET status='ready', owner_turn_id=NULL, owner_epoch=NULL,
      owner_generation=NULL, report_scope=?, mcp_signature=?, version=version+1
      WHERE ${matches} AND invalidation_reason IS NULL AND EXISTS (
        SELECT 1 FROM session_deliveries WHERE id=? AND fence=? AND state='prepared')`)
      .run(previous.report_scope, previous.mcp_signature, ...owner(lease), lease.deliveryId, lease.fence)
    if (restored.changes) db.prepare("UPDATE session_deliveries SET state='abandoned' WHERE id=?").run(lease.deliveryId)
  })
}

export function startWorkerDelivery(db: DatabaseSync, lease: BindingFence, setup: {
  path?: 'new' | 'resume'; sessionId: string; providerVersion: string | null; model: string | null; thought: string | null
}) {
  return transaction(db, () => {
    if (!db.prepare(`
      UPDATE session_bindings SET agy_session_id=?,provider_version=?,negotiated_model=?,thought_level=?
      WHERE ${matches} AND status='busy' AND ${running} RETURNING home_scope
    `).get(setup.sessionId, setup.providerVersion, setup.model, setup.thought, ...owner(lease))) return false
    const result = db.prepare("UPDATE session_deliveries SET state='sending',target_json=json_set(target_json,'$.setupPath',?) WHERE id=? AND fence=? AND state='prepared'")
      .run(setup.path === 'resume' ? 'resume' : 'new', lease.deliveryId, lease.fence)
    if (result.changes !== 1) throw new Error('session_delivery_start_conflict')
    return true
  })
}

export function workerFenceLive(db: DatabaseSync, lease: BindingFence) {
  return Boolean(db.prepare(`SELECT 1 FROM session_bindings WHERE ${matches} AND status='busy' AND ${running}`).get(...owner(lease)))
}

export function recordWorkerQuiescence(db: DatabaseSync, lease: BindingFence, proof: {
  processId: string; processGeneration: number; modelCallMs: number; contextTokens: number
}) {
  return db.prepare(`
    UPDATE session_bindings SET last_process_id=?, last_process_generation=?, last_model_call_ms=?, estimated_context_tokens=?
      ${maintenanceGuard(db) ? ', auto_compact_failures=0, auto_compact_failed_at_ms=NULL' : ''}
    WHERE ${matches} AND EXISTS(SELECT 1 FROM session_deliveries WHERE id=? AND fence=? AND state='sending')
  `).run(proof.processId, proof.processGeneration, proof.modelCallMs, proof.contextTokens, ...owner(lease), lease.deliveryId, lease.fence).changes === 1
}

function releaseBinding(db: DatabaseSync, lease: BindingFence, ready: boolean, reason: string) {
  const hasLastRunEpoch = Number(db.prepare('PRAGMA user_version').get()?.user_version) >= sessionCacheV3Version
  if (hasLastRunEpoch) {
    return db.prepare(`
      UPDATE session_bindings SET status=?, invalidation_reason=?,
        last_run_epoch=CASE WHEN ? THEN ? ELSE last_run_epoch END,
        owner_turn_id=NULL,owner_generation=NULL,owner_epoch=NULL,version=version+1
      WHERE ${matches} RETURNING home_scope
    `).get(ready ? 'ready' : 'invalid', ready ? null : reason, Number(ready), lease.turn.runEpoch, ...owner(lease))
  }
  return db.prepare(`
    UPDATE session_bindings SET status=?, invalidation_reason=?,
      owner_turn_id=NULL,owner_generation=NULL,owner_epoch=NULL,version=version+1
    WHERE ${matches} RETURNING home_scope
  `).get(ready ? 'ready' : 'invalid', ready ? null : reason, ...owner(lease))
}

export function settleWorkerDelivery(db: DatabaseSync, task: TurnV2, status: string, overrideReason?: string, compact = false, forceInvalidate = false) {
  if (task.source !== 'worker' || !taskChainSchemaAvailable(db)) return
  const row = db.prepare(`
    SELECT b.*,d.id AS delivery_id,d.state AS delivery_state,json_extract(d.target_json,'$.privacy') AS delivered_privacy,json_extract(d.target_json,'$.setupPath') AS setup_path,EXISTS (
      SELECT 1 FROM operation_receipts r WHERE r.turn_id=d.turn_id AND r.generation=d.generation AND r.status='dispatched_unknown'
    ) AS operation_unconfirmed FROM session_bindings b JOIN session_deliveries d
      ON d.home_scope=b.home_scope AND d.fence=b.version AND d.turn_id=b.owner_turn_id
      AND d.generation=b.owner_generation AND d.run_epoch=b.owner_epoch
    WHERE b.owner_turn_id=? AND b.owner_generation=? AND b.owner_epoch=? AND d.state IN ('prepared','sending')
  `).get(task.id, task.generation, task.runEpoch)
  if (!row) return
  const lease = {
    chainId: String(row.chain_id), homeScope: String(row.home_scope), fence: Number(row.version),
    deliveryId: String(row.delivery_id), turn: task,
  }
  const sent = row.delivery_state === 'sending'
  const operationUnconfirmed = Boolean(row.operation_unconfirmed)
  const selfForget = row.committed_privacy_revision !== undefined && turnForgotMemory(db, lease.homeScope, task.id)
  const ready = !forceInvalidate && !selfForget && sent && typeof row.last_process_id === 'string' && typeof row.negotiated_model === 'string'
    && row.invalidation_reason === null && !operationUnconfirmed && (status === 'completed' || (status === 'cancelled' && row.setup_path === 'resume'))
  const final = !sent ? 'abandoned' : status === 'interrupted_unknown' ? 'unknown' : 'committed'
  db.prepare('UPDATE session_deliveries SET state=? WHERE id=?').run(final, lease.deliveryId)
  // Quiescence proves the process drained even on cancellation. Only a completed
  // business delivery with that proof changes what this reusable HOME remembers.
  if (ready && status === 'completed' && row.memory_reseed_pending !== undefined && row.memory_reseed_pending !== Number(compact)) {
    db.prepare('UPDATE session_bindings SET memory_reseed_pending=? WHERE home_scope=? AND version=?')
      .run(Number(compact), lease.homeScope, lease.fence)
  }
  if (ready && status === 'completed' && typeof row.delivered_privacy === 'number') {
    db.prepare('UPDATE session_bindings SET committed_privacy_revision=? WHERE home_scope=? AND version=?')
      .run(row.delivered_privacy, lease.homeScope, lease.fence)
  }
  const reason = overrideReason ?? (selfForget ? 'worker_self_forget' : status === 'completed' && operationUnconfirmed ? 'worker_operation_unconfirmed'
    : row.status === 'draining' && sent && status === 'cancelled' && !ready ? 'worker_cancel_unsettled' : 'worker_' + status)
  releaseBinding(db, lease, ready, String(row.invalidation_reason ?? reason))
}

export function abandonFailedWorkerAttempt(db: DatabaseSync, task: TurnV2, reason?: string) {
  transaction(db, () => settleWorkerDelivery(db, task, 'failed', reason))
}

export function drainWorkerBinding(db: DatabaseSync, task: TurnV2) {
  if (task.source !== 'worker' || !taskChainSchemaAvailable(db)) return
  db.prepare(`
    UPDATE session_bindings SET status='draining'
    WHERE owner_turn_id=? AND owner_generation=? AND owner_epoch=? AND status='busy'
  `).run(task.id, task.generation, task.runEpoch)
}

export function workerDeliveryUnknown(db: DatabaseSync, task: TurnV2) {
  return task.source === 'worker' && taskChainSchemaAvailable(db) && Boolean(db.prepare(`
    SELECT 1 FROM session_deliveries WHERE turn_id=? AND generation=? AND state IN ('sending','unknown')
  `).get(task.id, task.generation))
}

export function invalidateSessionBindings(db: DatabaseSync, reason: string) {
  transaction(db, () => {
    db.exec("UPDATE session_deliveries SET state=CASE state WHEN 'sending' THEN 'unknown' ELSE 'abandoned' END WHERE state IN ('prepared','sending')")
    db.prepare(`
      UPDATE session_bindings SET status='invalid',invalidation_reason=COALESCE(invalidation_reason,?),version=version+1,
        owner_turn_id=NULL,owner_generation=NULL,owner_epoch=NULL WHERE status<>'invalid'
    `).run(reason)
  })
}

export function retireWorkerBindings(db: DatabaseSync, cutoff: number) {
  db.prepare(`
    UPDATE session_bindings SET status='invalid',invalidation_reason='idle_timeout',version=version+1
    WHERE chain_id IS NOT NULL AND status='ready' AND last_model_call_ms < ? ${maintenanceGuard(db)}
  `).run(cutoff)
  const skipPurged = hasPurgedAtMs(db) ? ' AND purged_at_ms IS NULL' : ''
  return db.prepare(`
    SELECT home_scope,storage_backend,report_scope,cwd,chain_id,invalidation_reason FROM session_bindings
    WHERE chain_id IS NOT NULL AND status='invalid'${skipPurged}${maintenanceGuard(db)}
  `).all().map(({ home_scope, storage_backend, report_scope, cwd, chain_id, invalidation_reason }) => ({
    homeScope: String(home_scope),
    backend: String(storage_backend),
    reportScope: typeof report_scope === 'string' ? report_scope : null,
    cwd: String(cwd),
    chainId: typeof chain_id === 'string' ? chain_id : null,
    invalidationReason: typeof invalidation_reason === 'string' ? invalidation_reason : null,
  }))
}

export function canRemoveChainWorkdir(db: DatabaseSync, chainId: string | null, excludeTurnId?: string): boolean {
  if (!chainId || !taskChainSchemaAvailable(db)) return false
  const hasActiveTurn = Boolean(db.prepare(`
    SELECT 1 FROM task_chain_turns c JOIN turns t ON t.id=c.turn_id
    WHERE c.chain_id=? AND ((? IS NULL AND t.execution_status='queued')
      OR (t.id IS NOT ? AND t.execution_status IN ('running','cancelling'))) LIMIT 1
  `).get(chainId, excludeTurnId ?? null, excludeTurnId ?? null))
  if (hasActiveTurn) return false
  const hasLiveBinding = Boolean(db.prepare(`
    SELECT 1 FROM session_bindings WHERE chain_id=? AND status<>'invalid' LIMIT 1
  `).get(chainId))
  return !hasLiveBinding
}

export function finishPurgedBinding(db: DatabaseSync, homeScope: string, now: number) {
  if (!taskChainSchemaAvailable(db)) return false
  return transaction(db, () => {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= sessionCacheV5Version && db.prepare(`
      SELECT 1 FROM session_bindings WHERE home_scope=? AND chain_id IS NOT NULL
        AND (home_purged_at_ms IS NULL OR workdir_purged_at_ms IS NULL)
    `).get(homeScope)) return false
    const referenced = Boolean(
      db.prepare('SELECT 1 FROM session_deliveries WHERE home_scope=? LIMIT 1').get(homeScope)
      || db.prepare('SELECT 1 FROM usage_calls WHERE home_scope=? LIMIT 1').get(homeScope),
    )
    if (!referenced) {
      return db.prepare("DELETE FROM session_bindings WHERE home_scope=? AND status='invalid'").run(homeScope).changes === 1
    }
    if (!hasPurgedAtMs(db)) return false
    return db.prepare("UPDATE session_bindings SET purged_at_ms=? WHERE home_scope=? AND status='invalid' AND purged_at_ms IS NULL")
      .run(now, homeScope).changes === 1
  })
}

const unresolvedOperationWarning =
  '存在尚未核对结果的外部写入操作（dispatched_unknown）。在确认实际执行结果并完成核对前，严禁盲目重放或重复发起这些外部写入。'

function hasOperationReceiptsTable(db: DatabaseSync) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='operation_receipts'").get())
}

function isTaskThreadSession(db: DatabaseSync, sessionId: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task_threads'").get()) return false
  return Boolean(db.prepare('SELECT 1 FROM task_threads WHERE session_id = ?').get(sessionId))
}

const maxCapsuleBytes = 9 * 1024
const maxUnresolvedReceipts = 10

function formatUnresolvedOperations(rows: Record<string, SQLOutputValue>[]) {
  return rows.map((receipt) => ({
    id: String(receipt.id),
    turnId: String(receipt.turn_id),
    generation: Number(receipt.generation),
    toolCallId: String(receipt.tool_call_id),
    targetSummary: typeof receipt.target_summary === 'string' ? receipt.target_summary.slice(0, 120) : null,
    status: 'dispatched_unknown' as const,
    createdAtMs: Number(receipt.created_at_ms),
    updatedAtMs: Number(receipt.updated_at_ms),
  }))
}

function unresolvedChainOperations(db: DatabaseSync, chain: string, task: TurnV2) {
  if (!hasOperationReceiptsTable(db)) return { total: 0, operations: [] as ReturnType<typeof formatUnresolvedOperations> }
  const total = Number(db.prepare(`
    SELECT count(*) AS count
    FROM task_chain_turns c
    JOIN turns t ON t.id = c.turn_id
    JOIN messages m ON m.id = t.user_message_id
    JOIN operation_receipts r ON r.turn_id = t.id AND r.generation = t.generation
    WHERE c.chain_id = ? AND t.id <> ? AND t.session_id = ? AND m.seq <= ?
      AND r.status = 'dispatched_unknown'
  `).get(chain, task.id, task.sessionId, task.inputWatermarkSeq)?.count ?? 0)
  if (!total) return { total: 0, operations: [] as ReturnType<typeof formatUnresolvedOperations> }
  const rows = db.prepare(`
    SELECT r.id, r.turn_id, r.generation, r.tool_call_id, r.target_summary, r.status, r.created_at_ms, r.updated_at_ms
    FROM task_chain_turns c
    JOIN turns t ON t.id = c.turn_id
    JOIN messages m ON m.id = t.user_message_id
    JOIN operation_receipts r ON r.turn_id = t.id AND r.generation = t.generation
    WHERE c.chain_id = ? AND t.id <> ? AND t.session_id = ? AND m.seq <= ?
      AND r.status = 'dispatched_unknown'
    ORDER BY r.updated_at_ms DESC, r.rowid DESC LIMIT ?
  `).all(chain, task.id, task.sessionId, task.inputWatermarkSeq, maxUnresolvedReceipts)
  return { total, operations: formatUnresolvedOperations(rows) }
}

function unresolvedSessionOperations(db: DatabaseSync, task: TurnV2) {
  if (!hasOperationReceiptsTable(db)) return { total: 0, operations: [] as ReturnType<typeof formatUnresolvedOperations> }
  const total = Number(db.prepare(`
    SELECT count(*) AS count
    FROM turns t
    JOIN messages m ON m.id = t.user_message_id
    JOIN operation_receipts r ON r.turn_id = t.id AND r.generation = t.generation
    WHERE t.session_id = ? AND t.id <> ? AND m.seq <= ?
      AND r.status = 'dispatched_unknown'
  `).get(task.sessionId, task.id, task.inputWatermarkSeq)?.count ?? 0)
  if (!total) return { total: 0, operations: [] as ReturnType<typeof formatUnresolvedOperations> }
  const rows = db.prepare(`
    SELECT r.id, r.turn_id, r.generation, r.tool_call_id, r.target_summary, r.status, r.created_at_ms, r.updated_at_ms
    FROM turns t
    JOIN messages m ON m.id = t.user_message_id
    JOIN operation_receipts r ON r.turn_id = t.id AND r.generation = t.generation
    WHERE t.session_id = ? AND t.id <> ? AND m.seq <= ?
      AND r.status = 'dispatched_unknown'
    ORDER BY r.updated_at_ms DESC, r.rowid DESC LIMIT ?
  `).all(task.sessionId, task.id, task.inputWatermarkSeq, maxUnresolvedReceipts)
  return { total, operations: formatUnresolvedOperations(rows) }
}

function unresolvedOperationsPayload(result: { total: number; operations: ReturnType<typeof formatUnresolvedOperations> }) {
  return result.operations.length > 0 ? {
    unresolvedExternalOperationsWarning: unresolvedOperationWarning,
    unresolvedExternalOperations: result.operations,
    ...(result.total > result.operations.length && { unresolvedExternalOperationsTotal: result.total }),
  } : undefined
}

function serializeCapsuleWithBudget(
  base: Record<string, unknown>,
  compactSummary?: string,
) {
  if (compactSummary === undefined) return JSON.stringify(base)
  const candidate = JSON.stringify({ ...base, compactSummary })
  if (Buffer.byteLength(candidate) <= maxCapsuleBytes) return candidate
  const overhead = Buffer.byteLength(JSON.stringify({ ...base, compactSummary: '' }))
  const remaining = Math.max(256, maxCapsuleBytes - overhead - 32)
  let trimmed = compactSummary
  while (trimmed.length > 0 && Buffer.byteLength(JSON.stringify(trimmed)) > remaining) {
    trimmed = trimmed.slice(0, Math.floor(trimmed.length * 0.85))
  }
  return JSON.stringify({ ...base, compactSummary: trimmed + '…' })
}

export function coldWorkerCapsule(
  db: DatabaseSync,
  task: TurnV2,
  compaction?: ReturnType<typeof readValidTaskThreadCompaction>,
) {
  const unresolvedPayload = isTaskThreadSession(db, task.sessionId)
    ? unresolvedOperationsPayload(unresolvedSessionOperations(db, task))
    : undefined
  if (!compaction && !unresolvedPayload) return undefined
  return serializeCapsuleWithBudget({ ...unresolvedPayload }, compaction?.summary)
}

export function workerCapsule(db: DatabaseSync, chain: string, task: TurnV2, includeHandoff: boolean) {
  const hasV24 = Number(db.prepare('PRAGMA user_version').get()?.user_version) >= taskThreadsV2Version
  const compaction = includeHandoff ? readValidTaskThreadCompaction(db, task.sessionId, task.inputWatermarkSeq) : undefined
  const unresolvedPayload = unresolvedOperationsPayload(unresolvedChainOperations(db, chain, task))
  const row = db.prepare(`
    SELECT t.id,t.execution_status,m.seq,m.text,m.role,h.headline,h.key_facts,h.report_manifest
    FROM task_chain_turns c JOIN turns t ON t.id=c.turn_id JOIN messages m ON m.id=t.user_message_id
    ${hasV24 ? "JOIN turn_inputs ti ON ti.turn_id=t.id" : ''}
    LEFT JOIN worker_handoffs h ON h.worker_turn_id=t.id
    WHERE c.chain_id=? AND t.id<>? AND t.session_id=? AND m.seq<=?
      ${hasV24 ? "AND coalesce(ti.operation_kind, 'message') = 'message'" : ''}
      AND t.execution_status IN ('completed','cancelled','failed','interrupted_unknown')
      AND coalesce(t.reason, '') <> 'handed_back_to_router'
    ORDER BY t.rowid DESC LIMIT 1
  `).get(chain, task.id, task.sessionId, task.inputWatermarkSeq)
  const freshAfterCompaction = row && (!compaction || Number(row.seq) > compaction.watermarkSeq)
  if (!row && !compaction) {
    return unresolvedPayload ? JSON.stringify(unresolvedPayload) : undefined
  }
  if (compaction && !freshAfterCompaction) {
    return serializeCapsuleWithBudget({ ...unresolvedPayload }, compaction.summary)
  }
  if (!row) {
    return serializeCapsuleWithBudget({ ...unresolvedPayload }, compaction?.summary)
  }
  return serializeCapsuleWithBudget({
    ...unresolvedPayload,
    turnId: row.id, status: row.execution_status,
    originalUserRequest: row.role === 'user' ? String(row.text).slice(0, 4096) : undefined,
    ...(includeHandoff && { headline: row.headline, facts: row.key_facts, reports: row.report_manifest }),
  }, compaction?.summary)
}

export function recordWorkerMemoryTarget(db: DatabaseSync, lease: BindingFence, revision: number, privacy: number,
  updateBytes: number, reseed: boolean) {
  const previous = reseed ? undefined : db.prepare(`SELECT json_extract(d.target_json,'$.memoryTailBytes') AS bytes
    FROM session_deliveries d JOIN turns t ON t.id=d.turn_id AND t.generation=d.generation
    WHERE d.home_scope=? AND d.state='committed' AND t.execution_status='completed'
    ORDER BY d.rowid DESC LIMIT 1`).get(lease.homeScope)
  const tail = Number(previous?.bytes ?? 0) + updateBytes
  db.prepare(`UPDATE session_deliveries SET target_json=json_set(target_json,'$.revision',?,
    '$.privacy',?,'$.memoryTailBytes',?,'$.memoryTailOverBudget',?) WHERE id=? AND fence=? AND state='prepared'`)
    .run(revision, privacy, tail, Number(tail > memoryTailLimitBytes), lease.deliveryId, lease.fence)
}

export function committedWorkerMemoryRevision(db: DatabaseSync, homeScope: string) {
  return Number(db.prepare(`
    SELECT max(json_extract(d.target_json,'$.revision')) AS revision FROM session_deliveries d
    JOIN turns t ON t.id=d.turn_id AND t.generation=d.generation
    WHERE d.home_scope=? AND d.state='committed' AND t.execution_status='completed'
  `).get(homeScope)?.revision ?? 0)
}

export function exposedWorkerMemoryRevision(db: DatabaseSync, homeScope: string) {
  return Number(db.prepare(`SELECT max(json_extract(target_json,'$.revision')) AS revision FROM session_deliveries
    WHERE home_scope=? AND state IN ('sending','committed','unknown','cancelled')`).get(homeScope)?.revision ?? 0)
}

export type WorkerRecallDeliveryState =
  | { status: 'live'; memoryRevision: number }
  | { status: 'stateless'; memoryRevision: number }
  | { status: 'denied' }

export function resolveWorkerRecallDelivery(
  db: DatabaseSync,
  turn: Pick<TurnV2, 'id' | 'generation' | 'runEpoch' | 'memoryRevision'>,
  mode: 'cached' | 'stateless' = 'cached',
): WorkerRecallDeliveryState {
  if (mode === 'stateless') {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < memoryV2Version) {
      return { status: 'stateless', memoryRevision: turn.memoryRevision }
    }
    if (taskChainSchemaAvailable(db)) {
      const cachedBindingOrDelivery = db.prepare(`
        SELECT 1 FROM session_deliveries WHERE turn_id = ? AND generation = ? AND run_epoch = ?
        UNION ALL
        SELECT 1 FROM session_bindings WHERE owner_turn_id = ? AND owner_generation = ? AND owner_epoch = ?
        LIMIT 1
      `).get(turn.id, turn.generation, turn.runEpoch, turn.id, turn.generation, turn.runEpoch)
      if (cachedBindingOrDelivery) return { status: 'denied' }
    }
    const prompt = db.prepare('SELECT privacy FROM stateless_router_prompts WHERE turn_id = ? AND generation = ? AND run_epoch = ?')
      .get(turn.id, turn.generation, turn.runEpoch)
    if (typeof prompt?.privacy !== 'number') return { status: 'denied' }
    return { status: 'stateless', memoryRevision: turn.memoryRevision }
  }
  if (!taskChainSchemaAvailable(db)) return { status: 'denied' }
  const delivery = db.prepare(`
    SELECT d.home_scope, d.fence, d.state AS delivery_state,
           json_extract(d.target_json, '$.revision') AS revision,
           b.status AS binding_status, b.version AS binding_version,
           b.owner_turn_id, b.owner_generation, b.owner_epoch
    FROM session_deliveries d
    LEFT JOIN session_bindings b ON b.home_scope = d.home_scope
    WHERE d.turn_id = ? AND d.generation = ? AND d.run_epoch = ?
    ORDER BY d.attempt_no DESC, d.rowid DESC
    LIMIT 1
  `).get(turn.id, turn.generation, turn.runEpoch) as {
    home_scope?: unknown
    fence?: unknown
    delivery_state?: unknown
    revision?: unknown
    binding_status?: unknown
    binding_version?: unknown
    owner_turn_id?: unknown
    owner_generation?: unknown
    owner_epoch?: unknown
  } | undefined
  if (!delivery || typeof delivery.home_scope !== 'string') return { status: 'denied' }
  const fenceMatches = typeof delivery.binding_version === 'number'
    && typeof delivery.fence === 'number'
    && delivery.binding_version === delivery.fence
  const ownerMatches = delivery.owner_turn_id === turn.id
    && delivery.owner_generation === turn.generation
    && delivery.owner_epoch === turn.runEpoch
  const stateValid = delivery.binding_status === 'busy'
    && (delivery.delivery_state === 'sending' || delivery.delivery_state === 'committed')
  if (!fenceMatches || !ownerMatches || !stateValid) return { status: 'denied' }
  const committed = committedWorkerMemoryRevision(db, delivery.home_scope)
  const expectedRevision = Math.max(turn.memoryRevision, committed)
  if (typeof delivery.revision !== 'number' || !Number.isSafeInteger(delivery.revision) || delivery.revision < expectedRevision || delivery.revision <= 0) {
    return { status: 'denied' }
  }
  return { status: 'live', memoryRevision: delivery.revision }
}

export function retireWorkerPrivacyBindings(db: DatabaseSync, since?: number, origin?: { homeScope?: string; minCreatedRevision?: number }) {
  const affected = new Set<string>()
  const candidates = db.prepare(`SELECT b.home_scope, b.status,
    (SELECT max(json_extract(target_json,'$.revision')) FROM session_deliveries d
      WHERE d.home_scope=b.home_scope AND d.state IN ('prepared','sending')) AS target
    FROM session_bindings b WHERE chain_id IS NOT NULL AND status<>'invalid'`).all()
  for (const row of candidates) {
    const scope = String(row.home_scope)
    const sent = exposedWorkerMemoryRevision(db, scope)
    const exposed = !sent && row.status === 'busy' ? Number.MAX_SAFE_INTEGER : Math.max(sent, Number(row.target ?? 0))
    if (since !== undefined) {
      // The event log is authoritative when notifications coalesce. In particular,
      // an origin exemption must never hide another writer's intervening forget.
      if (!hasExternalForget(db, since, scope, exposed)) continue
    } else if (scope === origin?.homeScope || exposed < (origin?.minCreatedRevision ?? 0)) continue
    affected.add(scope)
  }
  db.prepare(`
    UPDATE session_bindings
    SET version=version+CASE WHEN status IN ('new','ready') THEN 1 ELSE 0 END,
      status=CASE WHEN status IN ('new','ready') THEN 'invalid' ELSE 'draining' END,
      invalidation_reason=CASE WHEN invalidation_reason IN
        ('memory_forgotten','worker_privacy_changed','agy_auth_changed','key_loss','backup_restore')
        THEN invalidation_reason ELSE 'memory_forgotten' END
    WHERE home_scope IN (SELECT value FROM json_each(?)) AND (status IN ('new','ready','draining') OR (status='busy' AND EXISTS(
      SELECT 1 FROM session_deliveries d WHERE d.home_scope=session_bindings.home_scope AND d.state IN ('sending','committed')
    )))
  `).run(JSON.stringify([...affected]))
  return affected
}

type AutoCompactLimits = { idleMs: number; autoCompactIdleMs: number; autoCompactThresholdTokens: number }

const compactCandidates = `FROM session_bindings b JOIN task_chains c ON c.id=b.chain_id
  JOIN task_threads th ON th.session_id=c.thread_session_id
  WHERE th.launch_state='started' AND b.status='ready' AND b.auto_compact_epoch IS NULL
    AND b.last_model_call_ms <= $idle AND b.last_model_call_ms > $expiry
    AND b.estimated_context_tokens >= $tokens AND b.auto_compact_failures<2
    AND (b.auto_compacted_at_ms IS NULL OR b.auto_compacted_at_ms<b.last_model_call_ms)
    AND (b.auto_compact_failed_at_ms IS NULL OR b.auto_compact_failed_at_ms <= $retry)
    AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.session_id=th.session_id
      AND t.execution_status IN ('queued','running','cancelling'))`

function compactCutoffs(now: number, limits: AutoCompactLimits) {
  return { idle: now - limits.autoCompactIdleMs, expiry: now - limits.idleMs + 5 * 60_000,
    tokens: limits.autoCompactThresholdTokens, retry: now - 15 * 60_000 }
}

export function autoCompactCandidates(db: DatabaseSync, now: number, limits: AutoCompactLimits) {
  if (!limits.autoCompactIdleMs) return []
  return db.prepare('SELECT th.session_id ' + compactCandidates + ' ORDER BY b.last_model_call_ms')
    .all(compactCutoffs(now, limits)).map(row => String(row.session_id))
}

export function claimAutoCompactBinding(db: DatabaseSync, sessionId: string, now: number, limits: AutoCompactLimits) {
  if (!limits.autoCompactIdleMs) return
  return transaction(db, () => {
    const row = db.prepare('SELECT b.* ' + compactCandidates + ' AND th.session_id=$sessionId')
      .get({ ...compactCutoffs(now, limits), sessionId })
    if (!row) return
    const previous = storedBinding.parse(row)
    const epoch = randomUUID()
    const version = previous.version + 1
    const updated = db.prepare(`UPDATE session_bindings SET auto_compact_epoch=?, version=?
      WHERE home_scope=? AND version=? AND status='ready' AND auto_compact_epoch IS NULL`)
      .run(epoch, version, previous.home_scope, previous.version)
    if (updated.changes) return { previous, version, epoch, sessionId, chainId: String(row.chain_id) }
  })
}

export type AutoCompactFence = NonNullable<ReturnType<typeof claimAutoCompactBinding>>
const maintenanceOwner = "home_scope=? AND auto_compact_epoch=? AND version=? AND status='ready'"
const maintenanceKey = (lease: AutoCompactFence) => [lease.previous.home_scope, lease.epoch, lease.version] as const

export function verifyAutoCompactFence(db: DatabaseSync, lease: AutoCompactFence) {
  return Boolean(db.prepare('SELECT 1 FROM session_bindings WHERE ' + maintenanceOwner).get(...maintenanceKey(lease)))
}

// Called inside the same transaction as the completion notice.
export function commitAutoCompactBinding(db: DatabaseSync, lease: AutoCompactFence, tokens?: number) {
  return Boolean(db.prepare(`UPDATE session_bindings SET last_run_epoch=?, estimated_context_tokens=coalesce(?,estimated_context_tokens),
    memory_reseed_pending=1, auto_compacted_at_ms=last_model_call_ms, auto_compact_failures=0, auto_compact_failed_at_ms=NULL,
    auto_compact_epoch=NULL, version=version+1 WHERE ${maintenanceOwner}`)
    .run(lease.epoch, tokens ?? null, ...maintenanceKey(lease)).changes)
}

export function releaseAutoCompactBinding(db: DatabaseSync, lease: AutoCompactFence, failed: boolean, now: number) {
  db.prepare(`UPDATE session_bindings SET auto_compact_epoch=NULL, version=version+1,
    auto_compact_failures=auto_compact_failures+?, auto_compact_failed_at_ms=CASE WHEN ? THEN ? ELSE auto_compact_failed_at_ms END
    WHERE home_scope=? AND auto_compact_epoch=?`)
    .run(Number(failed), Number(failed), now, lease.previous.home_scope, lease.epoch)
}
