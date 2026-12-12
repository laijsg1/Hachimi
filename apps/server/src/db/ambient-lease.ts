import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { currentAmbientGrant } from './ambient.ts'
import type { AmbientGrant } from './ambient.ts'
import { reserveAmbientBudget } from './ambient-backfill.ts'
import type { AmbientBudget, AmbientBudgetLane } from './ambient-backfill.ts'
import { transaction } from './database.ts'
import { readState, saveState } from './runtime-state.ts'

export const ingestLeaseMs = 90_000
const backfillKey = 'ambient.backfill.lease'

export type AmbientIngestLease = { grant: AmbientGrant; token: string; mode: 'live' | 'backfill' }

export function ingestLeaseGrant(db: DatabaseSync, lease: AmbientIngestLease, now: number) {
  const { grant, token, mode } = lease
  const live = currentAmbientGrant(db, grant)
  if (live?.ingestToken !== token || (live.ingestUntil ?? 0) <= now) return
  if (mode === 'live' && live.cursor === grant.cursor && live.lastSyncAtMs === grant.lastSyncAtMs) return live
  if (mode === 'backfill' && live.backfillState?.runId === grant.backfillState?.runId
    && live.backfillState?.revision === grant.backfillState?.revision && live.backfillState?.status === 'running') return live
}

export function claimAmbientIngest(db: DatabaseSync, expected: AmbientGrant, mode: AmbientIngestLease['mode'], now: number) {
  return transaction(db, (): AmbientIngestLease | undefined => {
    const grant = currentAmbientGrant(db, expected)
    if (!grant || (grant.ingestUntil ?? 0) > now || grant.cursor !== expected.cursor || grant.lastSyncAtMs !== expected.lastSyncAtMs) return
    if (mode === 'backfill') {
      if (grant.backfillState?.status !== 'running' || (grant.nextBackfillAt ?? 0) > now
        || grant.backfillState.runId !== expected.backfillState?.runId || grant.backfillState.revision !== expected.backfillState.revision) return
      if (db.prepare('SELECT 1 FROM ambient_source_grants WHERE ingest_claim_token = ? AND ingest_claim_until_ms > ?')
        .get(readState(db, backfillKey) ?? null, now)) return
    }
    const token = randomUUID()
    db.prepare('UPDATE ambient_source_grants SET ingest_claim_token = ?, ingest_claim_until_ms = ? WHERE id = ?')
      .run(token, now + ingestLeaseMs, grant.id)
    if (mode === 'backfill') saveState(db, backfillKey, token)
    return { grant, token, mode }
  })
}

export function renewAmbientIngest(db: DatabaseSync, lease: AmbientIngestLease, now: number) {
  return transaction(db, () => {
    if (!ingestLeaseGrant(db, lease, now)) return false
    db.prepare('UPDATE ambient_source_grants SET ingest_claim_until_ms = ? WHERE id = ?').run(now + ingestLeaseMs, lease.grant.id)
    return true
  })
}

export function releaseAmbientIngest(db: DatabaseSync, lease: AmbientIngestLease) {
  db.prepare('UPDATE ambient_source_grants SET ingest_claim_token = NULL, ingest_claim_until_ms = NULL WHERE id = ? AND ingest_claim_token = ?')
    .run(lease.grant.id, lease.token)
}

export class AmbientBudgetExceeded extends Error {}

export function reserveAmbientIngest(
  db: DatabaseSync,
  lease: AmbientIngestLease,
  now: number,
  delta: AmbientBudget,
  lane: AmbientBudgetLane = 'radar',
) {
  return transaction(db, () => {
    const grant = ingestLeaseGrant(db, lease, now)
    if (!grant) throw new Error('ambient_ingest_expired')
    const backfill = lease.mode === 'backfill' && lane === 'radar' ? grant.backfillState : undefined
    if (!reserveAmbientBudget(db, now, delta, backfill, lane)) throw new AmbientBudgetExceeded('ambient_budget_exhausted')
    if (backfill) db.prepare('UPDATE ambient_source_grants SET backfill_json = ? WHERE id = ?')
      .run(JSON.stringify(backfill), grant.id)
  })
}
