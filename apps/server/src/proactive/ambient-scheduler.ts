import type { AgyUsageResponse, MessageV2, SupportedLocale } from '@hachimi/protocol'
import { ambientGrants, ambientInteractive, ambientPrimaryInteractive, recordAmbientReadFailure } from '../db/ambient.ts'
import type { AmbientDatabase, AmbientGrant } from '../db/ambient.ts'
import {
  buildPatrolCompareContext,
  captureAmbientPrivacy,
  isAmbientPrivacyCurrent,
  isNonBlankSnapshotText,
  type CapturedAmbientPrivacy,
  type CompareAmbientContext,
} from '../db/ambient-patrol-context.ts'
import { ambientClaimLive, claimAmbientWatch, commitAmbientBackfill, commitAmbientCheck, commitAmbientPageWithAlerts, hasDueWatch, releaseAmbientClaim } from '../db/ambient-watch.ts'
import type { WatchQueryIdentity } from '../db/watch-anchor-merge.ts'
import { claimAmbientIngest, ingestLeaseGrant, releaseAmbientIngest, renewAmbientIngest, reserveAmbientIngest } from '../db/ambient-lease.ts'
import { advanceBackfill, backfillWindow, failBackfill } from './ambient-backfill.ts'
import type { AmbientBudget, AmbientBudgetLane } from '../db/ambient-backfill.ts'
import { formatAmbientAlertsMessage } from '../services/ambient-alerts.ts'
import type { IngestWorker } from '../services/ambient-ingest.ts'
import type { PatrolWorker, PublicSnapshot } from '../services/ambient-patrol.ts'
import { projectAmbientText } from '../services/ambient-public-data.ts'
import type { PublicQuery } from '../services/ambient-query.ts'
import { ambientAdapterByTool } from '../services/ambient-sources.ts'
import { duringActiveHours } from './heartbeat-policy.ts'
import type { ActiveHours } from './heartbeat-policy.ts'

type Scheduler = {
  db: AmbientDatabase; ingest?: IngestWorker; patrol: PatrolWorker; sessionId: string
  pollEveryMs?: number; activeHours: ActiveHours; live: (grant: AmbientGrant) => boolean; changed: () => void
  vaultReady?: () => boolean
  scrub?: <T>(use: (redact: (text: string) => string) => T) => T
  now: () => number; quota: () => Promise<AgyUsageResponse | undefined>; signal: AbortSignal
  publish: (message: MessageV2) => void
  summarize?: Parameters<typeof commitAmbientBackfill>[5]
  alertSourceLabel?: (grant: AmbientGrant) => string
  alertLocale?: () => SupportedLocale
  allowPublic: (plan: PublicQuery) => boolean
  compare: (
    anchor: string,
    previous: PublicSnapshot | undefined,
    snapshot: PublicSnapshot,
    signal: AbortSignal,
    watchTarget?: { entityKind?: string; entityId?: string; publicSearchQuery?: string | null },
    context?: CompareAmbientContext,
    beforePrompt?: () => void,
  ) => Promise<NonNullable<Parameters<typeof commitAmbientCheck>[4]>>
  audit: (reason: 'read_denied' | 'public_query_denied' | 'read_failed' | 'public_query_failed') => void
}

function lowQuota(usage?: AgyUsageResponse) {
  return usage?.groups.some(({ buckets }) => buckets.some(({ window, id, name, description, remainingFraction }) =>
    remainingFraction < 0.25 && /(?:^|[^\d])5[\s_-]*(?:h(?:ours?)?|小时)(?:\b|$)/iu.test([window, id, name, description].join(' '))))
}

function baseLiveInterval(grant: AmbientGrant) {
  const adapterMs = Object.keys(grant.tools)
    .map((tool) => ambientAdapterByTool(tool)?.liveIntervalMs)
    .find((ms): ms is number => typeof ms === 'number')
  return Math.min(grant.intervalMs, adapterMs ?? grant.intervalMs)
}

function isPriorityAlertSource(grant: AmbientGrant) {
  if (grant.connectorKind === 'chat') return false
  return Object.keys(grant.tools).some((tool) => typeof ambientAdapterByTool(tool)?.liveIntervalMs === 'number')
}

export function effectiveLiveInterval(grant: AmbientGrant, factor: number, quotaKnown = true) {
  const base = baseLiveInterval(grant)
  const effectiveFactor = isPriorityAlertSource(grant)
    ? (factor >= 4 ? 2 : !quotaKnown ? 1 : factor)
    : factor
  return base * effectiveFactor
}

const maxLiveContinuationPages = 3

function hasCursorToken(cursorJson: string) {
  try {
    const parsed = JSON.parse(cursorJson) as { token?: unknown }
    return typeof parsed?.token === 'string' && parsed.token.length > 0
  } catch {
    return false
  }
}

export function createAmbientScheduler(ctx: Scheduler) {
  const { db, sessionId, now, live, signal } = ctx
  let timer: ReturnType<typeof setTimeout> | undefined
  let running: Promise<void> | undefined
  let quotaAt = -Infinity
  let multiplier = 1
  let quotaKnown = false
  const continuationCounts = new Map<string, number>()

  function idle() {
    return !signal.aborted && duringActiveHours(now(), ctx.activeHours) && !ambientInteractive(db)
  }

  function alertOnlyAllowed() {
    const time = now()
    return !signal.aborted && duringActiveHours(time, ctx.activeHours) && !ambientPrimaryInteractive(db, time)
  }

  function hasLiveContinuation(grant: AmbientGrant) {
    return hasCursorToken(grant.cursor)
  }

  function liveDue(grant: AmbientGrant, time: number, factor: number, known = true) {
    if (grant.connectorKind === 'chat') return false
    const last = grant.lastSyncAtMs
    const interval = effectiveLiveInterval(grant, factor, known)
    return grant.enabled && (grant.nextLiveAt ?? 0) <= time
      && (hasLiveContinuation(grant) || last === null || last + interval <= time)
      && (grant.ingestUntil ?? 0) <= time
  }

  function historyDue(grant: AmbientGrant, time: number) {
    if (grant.connectorKind === 'chat') return false
    return grant.enabled && grant.backfillState?.status === 'running' && (grant.nextBackfillAt ?? 0) <= time
      && (grant.ingestUntil ?? 0) <= time
  }

  async function read(grant: AmbientGrant, ingest: IngestWorker, mode: 'live' | 'backfill', alertOnly = false) {
    const lease = claimAmbientIngest(db, grant, mode, now())
    if (!lease) return
    const capturedPrivacy = captureAmbientPrivacy(db)
    let renewedAt = now()
    function valid() {
      const activeAllowed = alertOnly ? alertOnlyAllowed() : idle()
      return activeAllowed && ingestLeaseGrant(db, lease!, now()) && live(grant)
    }
    function fence() {
      const time = now()
      if (!valid() || (time - renewedAt >= 45_000 && !renewAmbientIngest(db, lease!, time))) {
        ctx.audit('read_denied')
        throw new Error('ambient_read_denied')
      }
      if (time - renewedAt >= 45_000) renewedAt = time
    }
    function reserve(delta: AmbientBudget, lane?: AmbientBudgetLane) {
      fence()
      reserveAmbientIngest(db, lease!, now(), delta, lane)
    }
    const backfill = mode === 'backfill' ? lease.grant.backfillState : undefined
    const wasContinuation = !backfill && !alertOnly && hasLiveContinuation(grant)
    try {
      fence()
      if (backfill) {
        const window = backfillWindow(grant, backfill)
        const page = await ingest.window(grant, window, now(), signal, fence, reserve)
        fence()
        const pageMeta = page as { ingestPrivacy?: CapturedAmbientPrivacy; knownWatchIdentities?: ReadonlyMap<string, WatchQueryIdentity> }
        const result = commitAmbientBackfill(
          db, lease, now(), page.objects, (state) => advanceBackfill(state, window, page), ctx.summarize,
          pageMeta.ingestPrivacy, pageMeta.knownWatchIdentities,
        )
        if (result?.message) ctx.publish(result.message)
        if (result) ctx.changed()
      } else {
        const page = await ingest.collect(grant, now(), signal, fence, reserve, alertOnly ? { alertOnly: true } : undefined)
        fence()
        const sourceLabel = ctx.alertSourceLabel?.(grant) ?? grant.label
        const commitNow = now()
        const nextHasToken = !alertOnly && !page.radarBudgetExceeded && hasCursorToken(page.cursor)
        const nextCount = nextHasToken ? (wasContinuation ? (continuationCounts.get(grant.id) ?? 0) + 1 : 0) : 0
        const continueImmediately = nextHasToken && nextCount < maxLiveContinuationPages
        const result = commitAmbientPageWithAlerts(
          db, grant, page, commitNow, lease, effectiveLiveInterval(grant, multiplier, quotaKnown),
          page.alerts?.length ? {
            sessionId,
            sourceLabel,
            format: (alerts) => formatAmbientAlertsMessage(sourceLabel, alerts, ctx.alertLocale?.()),
          } : undefined,
          continueImmediately,
        )
        if (result.committed) {
          if (continueImmediately) continuationCounts.set(grant.id, nextCount)
          else continuationCounts.delete(grant.id)
        } else {
          continuationCounts.delete(grant.id)
        }
        if (result.message) ctx.publish(result.message)
        if (result.committed) ctx.changed()
      }
    } catch (error) {
      continuationCounts.delete(grant.id)
      if ((error instanceof Error && error.message === 'ambient_ingest_privacy_stale')
        || !isAmbientPrivacyCurrent(db, capturedPrivacy)) return
      if (!valid()) return
      const result = backfill && commitAmbientBackfill(db, lease, now(), [], (state) => failBackfill(state, error), ctx.summarize)
      if (result?.message) ctx.publish(result.message)
      if (result || (!backfill && recordAmbientReadFailure(db, grant, now()))) {
        ctx.audit('read_failed')
        ctx.changed()
      }
    } finally {
      releaseAmbientIngest(db, lease)
    }
  }

  async function patrol() {
    const claim = claimAmbientWatch(db, now(), multiplier)
    if (!claim) return
    const { watch, grant, userContextAnchor, priorSnapshot } = claim
    const { entityKind, entityId, queryTemplate, resolvedPublicQuery, publicSearchQuery } = watch
    const request: PublicQuery = { entityKind, entityId, queryTemplate, resolvedPublicQuery, publicSearchQuery }
    const vaultReady = ctx.vaultReady ?? (() => true)
    const valid = () => vaultReady() && ambientClaimLive(db, claim, now()) && live(grant)
    let fenceStale = false
    function fence() {
      if (!idle() || !valid() || !ctx.allowPublic(request)) {
        fenceStale = true
        ctx.audit('public_query_denied')
        throw new Error('ambient_public_query_denied')
      }
    }
    function assertDispatchLive() {
      if (signal.aborted || !idle() || !valid()) {
        fenceStale = true
        throw new Error('ambient_patrol_privacy_stale')
      }
    }
    try {
      fence()
      const snapshot = await ctx.patrol.check(request, signal, fence)
      if (fenceStale || !valid() || !idle()) return releaseAmbientClaim(db, claim, now() + 30_000)
      let comparison: Parameters<typeof commitAmbientCheck>[4]
      if (snapshot && isNonBlankSnapshotText(snapshot.text)) {
        const buildCtx = (redact: (text: string) => string) => buildPatrolCompareContext(db, {
          watchId: watch.id,
          grantGeneration: grant.grantGeneration,
          connectorKind: grant.connectorKind,
          sourceObjectId: claim.sourceObjectId,
          rawFirstPollPolicy: claim.capturedRawFirstPollPolicy,
          hasPriorSnapshot: Boolean(priorSnapshot),
          redact,
          projectText: (text) => projectAmbientText(text, redact),
        })
        const compareContext = ctx.scrub ? ctx.scrub(buildCtx) : buildCtx((text) => text)
        if (fenceStale || !valid() || !idle()) return releaseAmbientClaim(db, claim, now() + 30_000)
        comparison = await ctx.compare(userContextAnchor, priorSnapshot, snapshot, signal, {
          entityKind,
          entityId,
          publicSearchQuery,
        }, compareContext, assertDispatchLive)
      }
      if (fenceStale || !valid() || !idle()) return releaseAmbientClaim(db, claim, now() + 30_000)
      const result = commitAmbientCheck(db, claim, now(), sessionId, comparison, {
        verifyBeforeCommit: () => vaultReady() && live(grant) && idle(),
      })
      if (!result) return releaseAmbientClaim(db, claim, now() + 30_000)
      if (result.message) ctx.publish(result.message)
      ctx.changed()
    } catch {
      if (fenceStale || !valid() || !idle()) return releaseAmbientClaim(db, claim, now() + 30_000)
      releaseAmbientClaim(db, claim, now() + claim.interval * multiplier)
      ctx.audit('public_query_failed')
    }
  }

  async function run() {
    const fullIdle = idle()
    const canAlertOnly = !fullIdle && alertOnlyAllowed()
    if (!fullIdle && !canAlertOnly) return
    const { ingest } = ctx
    const sources = ingest ? ambientGrants(db) : []
    const time = now()
    const candidateSources = fullIdle ? sources : sources.filter(isPriorityAlertSource)
    if (!candidateSources.some((grant) => liveDue(grant, time, 1) || (fullIdle && historyDue(grant, time)))
      && !(fullIdle && hasDueWatch(db, time))) return
    if (time - quotaAt >= 15 * 60_000) {
      quotaAt = time
      const usage = await ctx.quota().catch(() => undefined)
      quotaKnown = Boolean(usage)
      multiplier = !usage ? 2 : lowQuota(usage) ? 4 : 1
    }
    const overdue = candidateSources.filter((grant) => liveDue(grant, now(), multiplier, quotaKnown))
      .sort((a, b) => (a.nextLiveAt ?? a.lastSyncAtMs ?? 0) - (b.nextLiveAt ?? b.lastSyncAtMs ?? 0))
    if (ingest && overdue[0]) {
      if (idle()) await read(overdue[0], ingest, 'live', false)
      else if (alertOnlyAllowed() && isPriorityAlertSource(overdue[0])) await read(overdue[0], ingest, 'live', true)
    }
    if (ingest && quotaKnown && multiplier === 1 && idle()) {
      const due = ambientGrants(db).filter((grant) => historyDue(grant, now()))
        .sort((a, b) => (a.nextBackfillAt ?? 0) - (b.nextBackfillAt ?? 0))
      if (due[0]) await read(due[0], ingest, 'backfill')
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
