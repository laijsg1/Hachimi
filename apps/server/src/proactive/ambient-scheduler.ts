import type { AgyUsageResponse } from '@hachimi/protocol'
import { ambientGrants, ambientInteractive, currentAmbientGrant, recordAmbientReadFailure } from '../db/ambient.ts'
import type { AmbientDatabase, AmbientGrant } from '../db/ambient.ts'
import { ambientClaimLive, claimAmbientWatch, commitAmbientCheck, commitAmbientPage, hasDueWatch, releaseAmbientClaim } from '../db/ambient-watch.ts'
import type { IngestWorker } from '../services/ambient-ingest.ts'
import type { PatrolWorker, PublicSnapshot } from '../services/ambient-patrol.ts'
import type { PublicQuery } from '../services/ambient-query.ts'
import { duringActiveHours } from './heartbeat-policy.ts'
import type { ActiveHours } from './heartbeat-policy.ts'

type Scheduler = {
  db: AmbientDatabase; ingest?: IngestWorker; patrol: PatrolWorker; sessionId: string
  pollEveryMs?: number; activeHours: ActiveHours; live: (grant: AmbientGrant) => boolean; changed: () => void
  now: () => number; quota: () => Promise<AgyUsageResponse | undefined>; signal: AbortSignal
  publish: (message: NonNullable<ReturnType<typeof commitAmbientCheck>>['message']) => void
  allowPublic: (plan: PublicQuery) => boolean
  compare: (anchor: string, previous: PublicSnapshot | undefined, snapshot: PublicSnapshot, signal: AbortSignal) =>
    Promise<NonNullable<Parameters<typeof commitAmbientCheck>[4]>>
  audit: (reason: 'read_denied' | 'public_query_denied' | 'read_failed' | 'public_query_failed') => void
}

function lowQuota(usage?: AgyUsageResponse) {
  return usage?.groups.some(({ buckets }) => buckets.some(({ window, id, name, description, remainingFraction }) =>
    remainingFraction < 0.25 && /(?:^|[^\d])5[\s_-]*(?:h(?:ours?)?|小时)(?:\b|$)/iu.test([window, id, name, description].join(' '))))
}

export function createAmbientScheduler(ctx: Scheduler) {
  const { db, sessionId, now, live, signal } = ctx
  let timer: ReturnType<typeof setTimeout> | undefined
  let running: Promise<void> | undefined
  let quotaAt = -Infinity
  let multiplier = 1

  function idle() {
    return !signal.aborted && duringActiveHours(now(), ctx.activeHours) && !ambientInteractive(db)
  }

  function sourceDue(grant: AmbientGrant, time: number, factor: number) {
    return grant.enabled && (grant.lastSyncAtMs === null || grant.lastSyncAtMs + grant.intervalMs * factor <= time)
  }

  async function read(grant: AmbientGrant, ingest: IngestWorker) {
    function valid() { return currentAmbientGrant(db, grant) && live(grant) }
    function fence() {
      if (!idle() || !valid()) {
        ctx.audit('read_denied')
        throw new Error('ambient_read_denied')
      }
    }
    try {
      fence()
      const page = await ingest.collect(grant, now(), signal, fence)
      if (valid() && idle() && commitAmbientPage(db, grant, page, now())) ctx.changed()
    } catch {
      if (valid() && idle() && recordAmbientReadFailure(db, grant, now())) {
        ctx.audit('read_failed')
        ctx.changed()
      }
    }
  }

  async function patrol() {
    const claim = claimAmbientWatch(db, now(), multiplier)
    if (!claim) return
    const { watch, grant, userContextAnchor, priorSnapshot } = claim
    const { entityKind, entityId, queryTemplate, resolvedPublicQuery, publicSearchQuery } = watch
    const request: PublicQuery = { entityKind, entityId, queryTemplate, resolvedPublicQuery, publicSearchQuery }
    const valid = () => ambientClaimLive(db, claim, now()) && live(grant)
    function fence() {
      if (!idle() || !valid() || !ctx.allowPublic(request)) {
        ctx.audit('public_query_denied')
        throw new Error('ambient_public_query_denied')
      }
    }
    try {
      fence()
      const snapshot = await ctx.patrol.check(request, signal, fence)
      if (!valid() || !idle()) return releaseAmbientClaim(db, claim, now() + 30_000)
      const comparison = snapshot && await ctx.compare(userContextAnchor, priorSnapshot, snapshot, signal)
      if (!valid() || !idle()) return releaseAmbientClaim(db, claim, now() + 30_000)
      const result = commitAmbientCheck(db, claim, now(), sessionId, comparison)
      if (result?.message) ctx.publish(result.message)
      if (result) ctx.changed()
    } catch {
      if (!valid() || !idle()) return releaseAmbientClaim(db, claim, now() + 30_000)
      releaseAmbientClaim(db, claim, now() + claim.interval * multiplier)
      ctx.audit('public_query_failed')
    }
  }

  async function run() {
    if (!idle()) return
    const { ingest } = ctx
    const eligible = ingest ? ambientGrants(db).filter((grant) => sourceDue(grant, now(), 1)) : []
    if (!eligible.length && !hasDueWatch(db, now())) return
    if (now() - quotaAt >= 15 * 60_000) {
      quotaAt = now()
      const usage = await ctx.quota().catch(() => undefined)
      if (usage) multiplier = lowQuota(usage) ? 4 : 1
    }
    for (const grant of eligible) {
      if (!idle()) return
      if (ingest && sourceDue(grant, now(), multiplier)) await read(grant, ingest)
    }
    if (idle()) await patrol()
  }

  function tick() {
    running ??= run().finally(() => { running = undefined })
    return running
  }

  function start() {
    timer ??= setInterval(() => {
      void tick().catch(() => ctx.audit('read_failed'))
    }, ctx.pollEveryMs ?? 5000).unref()
  }

  return { start, tick, async close() { clearInterval(timer); await running } }
}
