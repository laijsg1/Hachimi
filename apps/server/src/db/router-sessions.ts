import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { TurnV2 } from '@hachimi/protocol'
import { z } from 'zod'
import { transaction } from './database.ts'
import { hasExternalForget } from './memory-privacy.ts'
import { overlaySelfMemory } from './memory-diff.ts'
import { findRouterBatch, startRouterBatchPrompt } from './router-batches.ts'
import { readFrozenContext } from './frozen-task-context.ts'
import { sessionCacheV4Version } from './migration-session-cache-v4.ts'
import { liveRouter } from './router-owner.ts'
import { hasNewAmbientExposureForTurn } from './router-ambient.ts'
import { readState } from './runtime-state.ts'
import { taskChainSchemaAvailable } from './task-chains.ts'

const digests = z.record(z.string(), z.string())
export const routerProjection = z.strictObject({
  privacy: z.int(), vault: z.boolean(), radar: digests, tasks: digests, memory: digests, ambient: digests, memoryIndexPending: z.boolean().optional(),
  memoryTailBytes: z.int().nonnegative().optional(), memoryTailOverBudget: z.boolean().optional(),
})
const targetSchema = z.strictObject({
  seq: z.int().nonnegative(), settled: z.int().nonnegative(), memory: z.int().nonnegative(), ambient: z.int().nonnegative(),
  previousSeq: z.int().nonnegative(), previousSettled: z.int().nonnegative(), previousMemory: z.int().nonnegative(),
  previousAmbient: z.int().nonnegative(), inputDigest: z.string(), tasksDigest: z.string(), projection: routerProjection,
  eventSeed: z.boolean().optional(),
  exposedMemoryRevisions: z.array(z.int().nonnegative()).min(1).max(8).optional(),
})
export type RouterProjection = z.infer<typeof routerProjection>
export type RouterTarget = z.infer<typeof targetSchema>
const membersSchema = z.array(z.strictObject({ messageId: z.string(), seq: z.int().positive() })).min(1).max(4)
type Member = z.infer<typeof membersSchema>[number]
type Environment = { account: string; credential: string; backend: string; cwd: string; digest: string; mcp: string }
export type RouterOwner =
  | { kind: 'turn'; routerId: string; task: TurnV2 }
  | {
      kind: 'event'
      routerId: string
      ownerTurnId: string
      generation: number
      epoch: string
      originMessageId: string
      originSeq: number
      jobTurnIds: readonly string[]
    }
type Lease = { homeScope: string; fence: number; deliveryId: string; owner?: RouterOwner; task?: TurnV2 }
export type RouterLease = Lease

function leaseOwner(lease: Lease): RouterOwner {
  if (lease.owner) return lease.owner
  if (!lease.task) throw new Error('router_lease_owner_missing')
  return { kind: 'turn', routerId: lease.task.sessionId, task: lease.task }
}

function toRouterOwner(input: TurnV2 | RouterOwner): RouterOwner {
  return 'kind' in input ? input : { kind: 'turn', routerId: input.sessionId, task: input }
}

function ownerIds(input: RouterOwner) {
  return input.kind === 'turn'
    ? { routerId: input.routerId, ownerTurnId: input.task.id, generation: input.task.generation, epoch: input.task.runEpoch, originMessageId: input.task.userMessageId }
    : { routerId: input.routerId, ownerTurnId: input.ownerTurnId, generation: input.generation, epoch: input.epoch, originMessageId: input.originMessageId }
}

export function readRouterSession(db: DatabaseSync, sessionId: string) {
  const row = db.prepare('SELECT * FROM router_sessions WHERE primary_session_id=?').get(sessionId)
  return {
    seq: Number(row?.last_consumed_seq ?? 0), settled: Number(row?.settled_order ?? 0),
    memory: Number(row?.memory_revision ?? 0), ambient: Number(row?.ambient_revision ?? 0),
    projection: routerProjection.safeParse(JSON.parse(String(row?.projection_json ?? '{}'))).data,
  }
}

export function readRouterBinding(db: DatabaseSync, sessionId: string) {
  const row = db.prepare("SELECT * FROM session_bindings WHERE router_id=? AND status<>'invalid'").get(sessionId)
  if (!row) return
  return {
    homeScope: String(row.home_scope), version: Number(row.version), status: String(row.status),
    reseedPending: row.memory_reseed_pending === 1, storageConfirmed: row.storage_confirmed === 1, cancelledNotice: row.cancelled_notice === 1,
    processId: typeof row.last_process_id === 'string' ? row.last_process_id : undefined,
    processGeneration: typeof row.last_process_generation === 'number' ? row.last_process_generation : undefined,
    sessionId: typeof row.agy_session_id === 'string' ? row.agy_session_id : undefined,
    model: typeof row.negotiated_model === 'string' ? row.negotiated_model : null,
    thought: typeof row.thought_level === 'string' ? row.thought_level : null,
    providerVersion: typeof row.provider_version === 'string' ? row.provider_version : null,
    time: typeof row.last_model_call_ms === 'number' ? row.last_model_call_ms : undefined,
    tokens: typeof row.estimated_context_tokens === 'number' ? row.estimated_context_tokens : undefined,
    account: String(row.account_id), credential: String(row.credential_fingerprint),
    backend: String(row.storage_backend), cwd: String(row.cwd), digest: String(row.environment_digest), mcp: String(row.mcp_signature),
  }
}

const fence = 'home_scope=? AND version=? AND owner_turn_id=? AND owner_generation=? AND owner_epoch=?'
const turnRunning = `EXISTS(SELECT 1 FROM turns WHERE id=owner_turn_id AND generation=owner_generation
  AND run_epoch=owner_epoch AND execution_status='running')`
const eventRunning = `EXISTS(SELECT 1 FROM task_thread_supervisor_jobs WHERE source_turn_id=owner_turn_id AND status IN ('running','auto_replied','silent'))`
const runningSql = (routerOwner: RouterOwner) => routerOwner.kind === 'turn' ? turnRunning : eventRunning
const owner = (lease: Lease) => {
  const ids = ownerIds(leaseOwner(lease))
  return [lease.homeScope, lease.fence, ids.ownerTurnId, ids.generation, ids.epoch] as const
}

export function routerFenceLive(db: DatabaseSync, lease: Lease) {
  const routerOwner = leaseOwner(lease)
  const ids = ownerIds(routerOwner)
  return Boolean(db.prepare(`SELECT 1 FROM session_bindings WHERE ${fence} AND router_id=? AND status='busy' AND ${runningSql(routerOwner)}`)
    .get(...owner(lease), ids.routerId))
}

export function prepareRouterDelivery(db: DatabaseSync, taskOrOwner: TurnV2 | RouterOwner, env: Environment,
  members: Member[], target: RouterTarget, previous: ReturnType<typeof readRouterBinding>, reason?: string) {
  const routerOwner = toRouterOwner(taskOrOwner)
  const ids = ownerIds(routerOwner)
  return transaction(db, () => {
    if (readState(db, 'primary_session_id') !== ids.routerId) return
    let membersJson: string
    if (routerOwner.kind === 'turn') {
      const { task } = routerOwner
      if (!liveRouter(db, task)) return
      const batch = findRouterBatch(db, task.sessionId, task.userMessageId)
      membersJson = JSON.stringify(membersSchema.parse(members))
      const actual = batch ? db.prepare('SELECT message_id AS messageId, seq FROM router_batch_members WHERE leader_id=? ORDER BY seq').all(batch.leaderId)
        : db.prepare("SELECT id AS messageId, seq FROM messages WHERE id=? AND session_id=? AND role='user'").all(task.userMessageId, task.sessionId)
      if (membersJson !== JSON.stringify(actual) || members.at(-1)?.seq !== target.seq || target.seq > task.inputWatermarkSeq
        || target.memory !== Math.max(task.memoryRevision, target.previousMemory) || target.settled !== (batch?.maxSettledOrder ?? readFrozenContext(db, task.id).maxSettledOrder)) {
        throw new Error('router_delivery_input_changed')
      }
    } else {
      const jobRunning = db.prepare(`
        SELECT 1 FROM task_thread_supervisor_jobs WHERE source_turn_id=? AND primary_session_id=? AND status='running'
      `).get(ids.ownerTurnId, ids.routerId)
      if (!jobRunning) return
      membersJson = JSON.stringify(membersSchema.parse(members))
    }
    const current = readRouterBinding(db, ids.routerId)
    if (current?.homeScope !== previous?.homeScope || current?.version !== previous?.version
      || (current && current.status !== 'ready')) return
    if (current && reason) db.prepare(`
      UPDATE session_bindings SET status='invalid',invalidation_reason=?,version=version+1 WHERE home_scope=? AND version=?
    `).run(reason, current.homeScope, current.version)
    const reuse = current && !reason ? current : undefined
    const homeScope = reuse?.homeScope ?? randomUUID()
    db.prepare('INSERT INTO router_sessions(primary_session_id) VALUES(?) ON CONFLICT DO NOTHING').run(ids.routerId)
    if (!reuse) db.prepare(`
      INSERT INTO session_bindings(home_scope,router_id,account_id,credential_fingerprint,storage_backend,cwd,
        tool_profile,mcp_signature,environment_digest,status) VALUES(?,?,?,?,?,?,'router_coord',?,?,'new')
    `).run(homeScope, ids.routerId, env.account, env.credential, env.backend, env.cwd, env.mcp, env.digest)
    const claimed = db.prepare(`
      UPDATE session_bindings SET status='busy',storage_confirmed=0,version=version+1,owner_turn_id=?,owner_generation=?,owner_epoch=?,
        last_process_id=CASE WHEN storage_confirmed=0 THEN last_process_id END,last_process_generation=NULL
      WHERE home_scope=? AND version=? AND status IN ('new','ready') RETURNING version
    `).get(ids.ownerTurnId, ids.generation, ids.epoch, homeScope, reuse?.version ?? 0)
    if (typeof claimed?.version !== 'number') throw new Error('router_binding_claim_conflict')
    const deliveryId = randomUUID()
    db.prepare(`
      INSERT INTO session_deliveries(id,home_scope,turn_id,generation,attempt_no,run_epoch,fence,origin_message_id,members_json,target_json,state)
      VALUES(?,?,?,?,(SELECT coalesce(max(attempt_no),0)+1 FROM session_deliveries WHERE turn_id=? AND generation=?),?,?,?,?,?,'prepared')
    `).run(deliveryId, homeScope, ids.ownerTurnId, ids.generation, ids.ownerTurnId, ids.generation, ids.epoch, claimed.version,
      ids.originMessageId, membersJson, JSON.stringify(targetSchema.parse(target)))
    return { homeScope, fence: claimed.version, deliveryId, owner: routerOwner, ...(routerOwner.kind === 'turn' && { task: routerOwner.task }) }
  })
}

export function restoreUnstartedRouter(db: DatabaseSync, lease: Lease, previous: NonNullable<ReturnType<typeof readRouterBinding>>) {
  return transaction(db, () => {
    if (!routerFenceLive(db, lease) || previous.homeScope !== lease.homeScope || previous.version + 1 !== lease.fence) return false
    const result = db.prepare("UPDATE session_deliveries SET state='abandoned' WHERE id=? AND state='prepared' AND fence=?")
      .run(lease.deliveryId, lease.fence)
    if (!result.changes) return false
    db.prepare(`
      UPDATE session_bindings SET status='ready', storage_confirmed=?, last_process_id=?, last_process_generation=?,
        owner_turn_id=NULL, owner_generation=NULL, owner_epoch=NULL, version=version+1 WHERE ${fence}
    `).run(Number(previous.storageConfirmed), previous.processId ?? null, previous.processGeneration ?? null, ...owner(lease))
    return true
  })
}

export function activateRouterProcess(db: DatabaseSync, lease: Lease, processId: string) {
  const routerOwner = leaseOwner(lease)
  const ids = ownerIds(routerOwner)
  return db.prepare(`UPDATE session_bindings SET last_process_id=?,storage_confirmed=0
    WHERE ${fence} AND router_id=? AND status='busy' AND ${runningSql(routerOwner)}`).run(processId, ...owner(lease), ids.routerId).changes === 1
}

export function startRouterDelivery(db: DatabaseSync, lease: Lease, setup: {
  sessionId: string; providerVersion: string | null; model: string | null; thought: string | null; processId?: string; processGeneration?: number
}) {
  const routerOwner = leaseOwner(lease)
  const ids = ownerIds(routerOwner)
  return transaction(db, () => {
    if (db.prepare('SELECT 1 FROM session_bindings WHERE router_id IS NOT NULL AND agy_session_id=? AND home_scope<>?')
      .get(setup.sessionId, lease.homeScope)) return false
    if (!db.prepare(`
      UPDATE session_bindings SET agy_session_id=?,provider_version=?,negotiated_model=?,thought_level=?,last_process_id=?
      WHERE ${fence} AND router_id=? AND status='busy' AND ${runningSql(routerOwner)} RETURNING home_scope
    `).get(setup.sessionId, setup.providerVersion, setup.model, setup.thought, setup.processId ?? null, ...owner(lease), ids.routerId)) return false
    if (db.prepare("UPDATE session_deliveries SET state='sending' WHERE id=? AND fence=? AND state='prepared'")
      .run(lease.deliveryId, lease.fence).changes !== 1 || (routerOwner.kind === 'turn' && !startRouterBatchPrompt(db, routerOwner.task))) {
      throw new Error('router_delivery_start_conflict')
    }
    return true
  })
}

export function confirmRouterDelivery(db: DatabaseSync, lease: Lease, proof: {
  processId: string; processGeneration: number; modelCallMs: number | null; contextTokens: number | null; reason?: string
}) {
  const routerOwner = leaseOwner(lease)
  const ids = ownerIds(routerOwner)
  return db.prepare(`
    UPDATE session_bindings SET last_process_id=?,last_process_generation=?,last_model_call_ms=?,estimated_context_tokens=?,invalidation_reason=?
    WHERE ${fence} AND router_id=? AND status='busy' AND ${runningSql(routerOwner)}
      AND EXISTS(SELECT 1 FROM session_deliveries WHERE id=? AND fence=? AND state='sending')
  `).run(proof.processId, proof.processGeneration, proof.modelCallMs, proof.contextTokens, proof.reason ?? null, ...owner(lease), ids.routerId, lease.deliveryId, lease.fence).changes === 1
}

export function drainRouterDelivery(db: DatabaseSync, lease: Lease, reason: string) {
  db.prepare(`UPDATE session_bindings SET status='draining',invalidation_reason=? WHERE ${fence}
    AND (status='busy' OR (status='draining' AND invalidation_reason='router_storage_unconfirmed' AND ?='router_prompt_unconfirmed_drained'))`)
    .run(reason, ...owner(lease), reason)
}

export function settleRouterDelivery(db: DatabaseSync, taskOrOwner: TurnV2 | RouterOwner, outcome: 'completed' | 'invalid' | 'unknown' | 'abandoned', transportFinished = false):
  { settled: boolean; committed: boolean; stale: boolean; reason?: string } | undefined {
  if (!taskChainSchemaAvailable(db)) return
  const routerOwner = toRouterOwner(taskOrOwner)
  const ids = ownerIds(routerOwner)
  const row = db.prepare(`
    SELECT b.home_scope,b.version,b.status,b.last_process_id,b.last_process_generation,b.invalidation_reason,b.negotiated_model,
      d.id,d.state,d.target_json FROM session_bindings b JOIN session_deliveries d
        ON d.home_scope=b.home_scope AND d.fence=b.version AND d.turn_id=b.owner_turn_id
        AND d.generation=b.owner_generation AND d.run_epoch=b.owner_epoch
    WHERE b.router_id=? AND b.owner_turn_id=? AND b.owner_generation=? AND b.owner_epoch=? AND d.state IN ('prepared','sending')
  `).get(ids.routerId, ids.ownerTurnId, ids.generation, ids.epoch)
  if (!row) {
    const latest = db.prepare(`
      SELECT d.home_scope, d.target_json, b.invalidation_reason
      FROM session_deliveries d
      LEFT JOIN session_bindings b ON b.home_scope = d.home_scope
      WHERE d.turn_id = ? AND d.generation = ? AND d.run_epoch = ?
      ORDER BY d.attempt_no DESC, d.rowid DESC
      LIMIT 1
    `).get(ids.ownerTurnId, ids.generation, ids.epoch)
    if (latest) {
      const parsed = targetSchema.safeParse(JSON.parse(String(latest.target_json)))
      const forgotten = latest.invalidation_reason === 'router_privacy_changed'
        || (parsed.success && hasExternalForget(db, parsed.data.projection.privacy, String(latest.home_scope), parsed.data.memory))
      if (forgotten) {
        return { settled: false, committed: false, stale: true, reason: 'router_privacy_changed' }
      }
    }
    return
  }
  const target = targetSchema.parse(JSON.parse(String(row.target_json)))
  const privacyDrifted = row.invalidation_reason === 'router_privacy_changed'
    || hasExternalForget(db, target.projection.privacy, String(row.home_scope), target.memory)
  if (row.invalidation_reason === 'router_transport_draining' && !transportFinished) {
    return privacyDrifted ? { settled: false, committed: false, stale: true, reason: 'router_privacy_changed' } : undefined
  }
  const sending = row.state === 'sending'
  let committed = false
  let stale = privacyDrifted
  let rejectionReason: string | undefined = privacyDrifted ? 'router_privacy_changed' : undefined
  if (sending && outcome === 'completed' && !privacyDrifted && row.status === 'busy' && typeof row.last_process_id === 'string' && typeof row.last_process_generation === 'number') {
    const ownerValid = routerOwner.kind !== 'event' || (
      readState(db, 'primary_session_id') === ids.routerId
      && Boolean(db.prepare(`
        SELECT 1 FROM task_thread_supervisor_jobs
        WHERE source_turn_id=? AND primary_session_id=? AND status IN ('running','auto_replied','silent')
      `).get(ids.ownerTurnId, ids.routerId))
    )
    if (!ownerValid) {
      stale = true
      rejectionReason = 'router_delivery_owner_changed'
    } else {
      const projection = target.projection.memoryIndexPending ? { ...target.projection, memory: {}, tasks: {}, ambient: {} } : target.projection
      if (!target.projection.memoryIndexPending) {
        const known = overlaySelfMemory(db, new Set(Object.keys(projection.memory)), String(row.home_scope), target.memory, String(row.id))
        projection.memory = Object.fromEntries([...known].map(k => [k, k]))
      }
      if (routerOwner.kind === 'event') {
        if (target.eventSeed) {
          committed = db.prepare(`
            UPDATE router_sessions SET active_tasks_digest=?,projection_json=?
            WHERE primary_session_id=? AND last_consumed_seq=? AND settled_order=?
              AND memory_revision=? AND ambient_revision=?
          `).run(target.tasksDigest, JSON.stringify(projection),
            ids.routerId, target.previousSeq, target.previousSettled, target.previousMemory, target.previousAmbient).changes === 1
        } else {
          committed = Boolean(db.prepare(`
            SELECT 1 FROM router_sessions
            WHERE primary_session_id=? AND last_consumed_seq=? AND settled_order=?
              AND memory_revision=? AND ambient_revision=?
          `).get(ids.routerId, target.previousSeq, target.previousSettled, target.previousMemory, target.previousAmbient))
        }
      } else {
        committed = db.prepare(`
          UPDATE router_sessions SET last_consumed_seq=?,settled_order=?,memory_revision=?,ambient_revision=?,
            active_tasks_digest=?,projection_json=? WHERE primary_session_id=? AND last_consumed_seq=? AND settled_order=?
              AND memory_revision=? AND ambient_revision=?
        `).run(target.seq, target.settled, target.memory, target.ambient, target.tasksDigest, JSON.stringify(projection),
          ids.routerId, target.previousSeq, target.previousSettled, target.previousMemory, target.previousAmbient).changes === 1
      }
      if (!committed) throw new Error('router_watermark_conflict')
      db.prepare('UPDATE session_bindings SET memory_reseed_pending=0, committed_privacy_revision=? WHERE home_scope=?')
        .run(projection.privacy, String(row.home_scope))
    }
  }
  const ready = committed && row.invalidation_reason === null && typeof row.negotiated_model === 'string'
  const state = !sending ? 'abandoned' : committed || (outcome === 'invalid' && row.invalidation_reason !== 'router_prompt_unconfirmed_drained') ? 'committed' : 'unknown'
  const delivery = db.prepare('UPDATE session_deliveries SET state=? WHERE id=? AND fence=? AND state=?')
    .run(state, String(row.id), Number(row.version), String(row.state))
  if (delivery.changes !== 1) throw new Error('router_delivery_settle_conflict')
  const clearCancelledNotice = Number(committed && routerOwner.kind === 'turn')
  const effectiveReason = privacyDrifted ? 'router_privacy_changed' : String(row.invalidation_reason ?? rejectionReason ?? 'router_' + outcome)
  const released = db.prepare(`
    UPDATE session_bindings SET status=?,invalidation_reason=?,cancelled_notice=CASE WHEN ? THEN 0 ELSE cancelled_notice END,version=version+1,owner_turn_id=NULL,owner_generation=NULL,owner_epoch=NULL
    WHERE ${fence}
  `).run(ready ? 'ready' : 'invalid', ready ? null : effectiveReason, clearCancelledNotice,
    String(row.home_scope), Number(row.version), ids.ownerTurnId, ids.generation, ids.epoch)
  if (released.changes !== 1) throw new Error('router_binding_release_conflict')
  return { settled: true, committed, stale, ...(rejectionReason && { reason: rejectionReason }) }
}

export function routerDeliveryPossiblySent(db: DatabaseSync, task: TurnV2) {
  return taskChainSchemaAvailable(db) && Boolean(db.prepare(`
    SELECT 1 FROM session_deliveries WHERE turn_id=? AND generation=? AND state IN ('sending','unknown')
  `).get(task.id, task.generation))
}

export function invalidRouterScopes(db: DatabaseSync) {
  const skipPurged = Number(db.prepare('PRAGMA user_version').get()?.user_version) >= sessionCacheV4Version
    ? ' AND purged_at_ms IS NULL' : ''
  return db.prepare(`SELECT home_scope,storage_backend FROM session_bindings WHERE router_id IS NOT NULL AND status='invalid'${skipPurged}`)
    .all().map((row) => ({ homeScope: String(row.home_scope), backend: String(row.storage_backend) }))
}

export function invalidateReadyRouter(db: DatabaseSync, session: string, reason: string) {
  db.prepare(`
    UPDATE session_bindings SET status='invalid',invalidation_reason=?,version=version+1
    WHERE router_id=? AND status='ready'
  `).run(reason, session)
}

export function routerDeliveryDrained(db: DatabaseSync, taskOrOwner: TurnV2 | RouterOwner) {
  if (!taskChainSchemaAvailable(db)) return false
  const ids = ownerIds(toRouterOwner(taskOrOwner))
  return Boolean(db.prepare(`
    SELECT 1 FROM session_bindings WHERE router_id=? AND owner_turn_id=? AND owner_generation=? AND owner_epoch=?
      AND status='draining' AND invalidation_reason='router_prompt_unconfirmed_drained'
  `).get(ids.routerId, ids.ownerTurnId, ids.generation, ids.epoch))
}

export function deferRouterDeliveryRelease(db: DatabaseSync, taskOrOwner: TurnV2 | RouterOwner) {
  if (!taskChainSchemaAvailable(db)) return
  const ids = ownerIds(toRouterOwner(taskOrOwner))
  db.prepare(`
    UPDATE session_bindings SET status='draining',invalidation_reason='router_transport_draining'
    WHERE router_id=? AND owner_turn_id=? AND owner_generation=? AND owner_epoch=? AND status IN ('busy','draining')
  `).run(ids.routerId, ids.ownerTurnId, ids.generation, ids.epoch)
}

// Settlement increments the claim fence exactly once. A later claim or another
// physical process must never publish (or revoke) this generation's receipt.
export function routerStorageResult(db: DatabaseSync, lease: Lease, processId: string, generation: number, stored: boolean) {
  const matching = `home_scope=? AND (last_process_generation IS NULL OR last_process_generation=?) AND last_process_id=?
    AND ((version=? AND status='busy') OR (version=? AND status='ready'))`
  const args = [lease.homeScope, generation, processId, lease.fence, lease.fence + 1] as const
  if (stored) db.prepare(`UPDATE session_bindings SET storage_confirmed=1 WHERE ${matching}`).run(...args)
  else db.prepare(`
    UPDATE session_bindings SET invalidation_reason='router_storage_unconfirmed',
      version=version+CASE WHEN status='ready' THEN 1 ELSE 0 END,
      status=CASE WHEN status='ready' THEN 'invalid' ELSE 'draining' END
    WHERE storage_confirmed=0 AND (${matching} OR (
      home_scope=? AND last_process_id=? AND version=? AND status='busy'
      AND EXISTS(SELECT 1 FROM session_deliveries d WHERE d.home_scope=session_bindings.home_scope
        AND d.fence=session_bindings.version AND d.state='prepared')
    ))
  `).run(...args, lease.homeScope, processId, lease.fence + 2)
}

export function invalidateRouterGeneration(db: DatabaseSync, lease: Lease, reason: string) {
  drainRouterDelivery(db, lease, reason)
  db.prepare(`UPDATE session_bindings SET status='invalid',invalidation_reason=?,version=version+1
    WHERE home_scope=? AND version=? AND status='ready'`).run(reason, lease.homeScope, lease.fence + 1)
}

export type RouterCancellationProof = {
  source: 'user_cancel'; lease: RouterLease; processId: string; processGeneration: number
  live(): boolean
  discard(): Promise<void>
}

export function settleCancelledRouter(db: DatabaseSync, task: TurnV2, proof: RouterCancellationProof, allowKeep: boolean) {
  const { lease } = proof
  const routerOwner = leaseOwner(lease)
  if (routerOwner.kind !== 'turn' || routerOwner.task.id !== task.id || routerOwner.task.generation !== task.generation || routerOwner.task.runEpoch !== task.runEpoch) return
  const row = db.prepare(`SELECT b.status,b.invalidation_reason,d.target_json FROM session_bindings b
    JOIN session_deliveries d ON d.id=? AND d.home_scope=b.home_scope AND d.fence=b.version
    WHERE b.${fence} AND b.last_process_id=? AND d.state='sending'`)
    .get(lease.deliveryId, ...owner(lease), proof.processId)
  if (!row || row.invalidation_reason === 'router_transport_draining') return
  const previous = readRouterSession(db, task.sessionId)
  const target = targetSchema.parse(JSON.parse(String(row.target_json)))
  const base = previous.projection
  const exposed = target.projection
  const keep = allowKeep && proof.source === 'user_cancel' && row.status === 'busy' && !row.invalidation_reason && proof.live() && base
    && previous.seq === target.previousSeq && previous.memory === target.previousMemory
    && previous.ambient === target.previousAmbient && previous.settled === target.previousSettled
    && (base.privacy === exposed.privacy || !hasExternalForget(db, base.privacy, lease.homeScope, target.memory)) && (!exposed.vault || base.vault)
    && (['radar','ambient','memory','tasks'] as const).every((group) =>
      Object.entries(exposed[group]).every(([id, digest]) => base[group][id] === digest))
    && !hasNewAmbientExposureForTurn(db, lease.homeScope, task.id)
    && !db.prepare("SELECT 1 FROM router_checks WHERE router_turn_id=? AND state<>'done'").get(task.id)
    && db.prepare("SELECT phase FROM router_decisions WHERE router_turn_id=?").get(task.id)?.phase === 'pending'
  db.prepare("UPDATE session_deliveries SET state='cancelled' WHERE id=?").run(lease.deliveryId)
  db.prepare(`UPDATE session_bindings SET status=?,cancelled_notice=CASE WHEN ? THEN 1 ELSE cancelled_notice END,invalidation_reason=?,last_process_generation=?,
    version=version+1,owner_turn_id=NULL,owner_generation=NULL,owner_epoch=NULL WHERE ${fence}`)
    .run(keep ? 'ready' : 'invalid', Number(Boolean(keep)), keep ? null : row.invalidation_reason ?? 'router_cancelled',
      proof.processGeneration, ...owner(lease))
}
