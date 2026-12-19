import { addAbortListener } from 'node:events'
import {
  chatMaxNewWatchesPerDream,
  chatRadarDreamDue,
  hasChatRadarPendingCorpus,
  hasPendingChatForgetSweep,
} from '../db/chat-dream-radar.ts'
import type { openDatabase } from '../db/database.ts'
import { dreamDue, hasDreamPendingCorpus } from '../db/memory-dream.ts'
import { readMemory } from '../db/memory-items.ts'
import { isMemoryPressureReliefNeeded } from '../db/memory-tier-helpers.ts'
import { claimReview, hasReviewBacklog, pendingReviewSessions, recoverReviewSessions } from '../db/memory-review.ts'
import { observeMemoryPipeline } from '../memory-pipeline-telemetry.ts'
import type { MemoryPipelineStopReason } from '../memory-pipeline-telemetry.ts'
import { isVaultLockedError } from './chat-dream-helpers.ts'
import { runChatRadarDream, sweepForgottenChatRadarDetailed } from './chat-dream-radar.ts'
import type { ChatDreamDeps, RunChatRadarDreamResult } from './chat-dream-radar.ts'
import { drainChatFastRadarJobs } from './chat-fast-radar.ts'
import type { FastRadarDrainResult } from './chat-fast-radar.ts'
import { runDream } from './memory-dream.ts'
import { consolidateLegacyMemory } from './memory-migration.ts'
import {
  InvalidMemoryReply,
  MemoryGuardVerificationUnavailable,
  MemoryModelUnavailable,
  MemoryPreempted,
  reviewWindow,
  stopReasonForGuardCause,
} from './memory-reviewer.ts'

export const defaultConsolidatePreemptWaitMs = 75_000
export const maxIdleDreamBacklogPasses = 4
const maxPreemptBackoffMs = 4_000

export type PreemptBudget = { deadline: number }

function createPreemptBudget(limitMs: number): PreemptBudget {
  return { deadline: Date.now() + Math.max(0, limitMs) }
}

function sleepAbortable(ms: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'))
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { abort[Symbol.dispose](); resolve() }, ms)
    const abort = addAbortListener(signal, () => { clearTimeout(timer); reject(signal.reason ?? new Error('Aborted')) })
  })
}

async function waitPreempted(budget: PreemptBudget, attempt: number, signal: AbortSignal) {
  const remaining = budget.deadline - Date.now()
  if (remaining <= 0) return false
  const base = Math.min(maxPreemptBackoffMs, 500 * 2 ** Math.max(0, attempt - 1))
  const jittered = Math.round(base * (0.8 + 0.2 * Math.random()))
  const sleepMs = Math.min(remaining, Math.max(1, jittered))
  await sleepAbortable(sleepMs, signal)
  return true
}

function isHaltStopReason(stopReason: MemoryPipelineStopReason): boolean {
  return stopReason === 'deferred'
    || stopReason === 'preempted'
    || stopReason === 'unavailable'
    || stopReason === 'shutdown'
}

// The same scan runs on admission, settlement, restart, idle ticks and explicit consolidation.
export async function drainMemoryReviews(db: ReturnType<typeof openDatabase>, deps: ChatDreamDeps,
  reason?: 'consolidate', nudges = new Set<string>(), changed?: () => void, preemptBudget?: PreemptBudget,
  onWindowReviewed?: (window: NonNullable<ReturnType<typeof claimReview>>) => Promise<void>) {
  let reviewed = 0
  let skipped = 0
  let applied = 0
  let waiting = false
  const budget = reason ? (preemptBudget ?? createPreemptBudget(deps.consolidatePreemptWaitMs ?? defaultConsolidatePreemptWaitMs)) : undefined
  const reviewOptions = reason === 'consolidate' ? { manual: true } : undefined
  let preemptAttempts = 0
  const sessions = pendingReviewSessions(db)
  for (const id of nudges) if (!sessions.includes(id)) nudges.delete(id)
  for (const session of sessions) {
    let trigger: 'consolidate' | 'compact' | 'turns' | undefined = reason ?? (nudges.has(session) ? 'compact' : undefined)
    for (;;) {
      deps.shutdown.throwIfAborted()
      const window = claimReview(db, session, deps.now(), trigger)
      if (!window) { waiting ||= !!trigger; break }
      const result = await reviewWindow(db, window, deps, reviewOptions).catch((error: unknown) => {
        if (error instanceof MemoryPreempted) return 'preempted' as const
        if (error instanceof MemoryGuardVerificationUnavailable && error.causeKind === 'guard_preempted') {
          return 'preempted' as const
        }
        throw error
      })
      if (result === 'preempted') {
        if (budget && await waitPreempted(budget, ++preemptAttempts, deps.shutdown)) continue
        return { reviewed, skipped, applied, waiting: true, stopReason: 'preempted' as const }
      }
      preemptAttempts = 0
      if (result === 'lost') { waiting = true; break }
      if (result === 'retry') {
        // A new snapshot is required after a forget or the first malformed response.
        continue
      }
      reviewed++
      if (result === 'skipped') skipped++
      else if (result) { applied += result; changed?.() }
      if (reason !== 'consolidate' && onWindowReviewed) {
        await onWindowReviewed(window)
      }
      if ((!reason && !window.backlog) || !hasReviewBacklog(db, session, window.job.to_seq)) { nudges.delete(session); break }
      trigger ??= 'turns'
    }
  }
  return { reviewed, skipped, applied, waiting, stopReason: 'done' as const }
}

export function createMemoryCoordinator(db: ReturnType<typeof openDatabase>, deps: ChatDreamDeps & {
  isIdle(): boolean; publish: (memory: ReturnType<typeof readMemory>) => void
}) {
  recoverReviewSessions(db)
  const controller = new AbortController()
  const runtime: ChatDreamDeps = {
    ...deps,
    publishMemory: deps.publish,
    shutdown: AbortSignal.any([deps.shutdown, controller.signal]),
  }
  const notify = () => deps.publish(readMemory(db))
  const nudges = new Set<string>()
  let tail = Promise.resolve()
  let scheduled = false
  let dirty = false
  function serialize<T>(work: () => Promise<T>) {
    const next = tail.then(() => { runtime.shutdown.throwIfAborted(); return work() })
    tail = next.then(() => {}, () => {})
    return next
  }
  async function dreamOnce(
    retryInvalid = false,
    manual = false,
    preemptBudget?: PreemptBudget,
    onCommitted?: (stats: { applied: number; watermarksAdvanced: number }) => void,
  ): Promise<{ result: number | 'deferred' | 'lost' | 'retry'; stopReason: MemoryPipelineStopReason }> {
    let preemptAttempts = 0
    for (;;) {
      runtime.shutdown.throwIfAborted()
      try {
        const result = await runDream(db, runtime, { onCommitted })
        return { result, stopReason: result === 'deferred' ? 'deferred' : 'done' }
      } catch (error) {
        if (error instanceof MemoryPreempted) {
          if (manual && preemptBudget && await waitPreempted(preemptBudget, ++preemptAttempts, runtime.shutdown)) continue
          return { result: 'deferred', stopReason: 'preempted' }
        }
        if (error instanceof MemoryGuardVerificationUnavailable) {
          if (error.causeKind === 'guard_preempted' && manual && preemptBudget && await waitPreempted(preemptBudget, ++preemptAttempts, runtime.shutdown)) continue
          return { result: 'deferred', stopReason: stopReasonForGuardCause(error.causeKind) }
        }
        if (error instanceof MemoryModelUnavailable) return { result: 'deferred', stopReason: 'unavailable' }
        if (error instanceof InvalidMemoryReply) return { result: retryInvalid ? 'retry' : 'deferred', stopReason: 'deferred' }
        if (isVaultLockedError(error)) return { result: 'deferred', stopReason: 'deferred' }
        throw error
      }
    }
  }
  async function chatRadarDreamOnce(
    retryInvalid = false,
    manual = false,
    preemptBudget?: PreemptBudget,
    maxNewInferredWatches?: number,
  ): Promise<{ result: number | 'deferred' | 'retry'; stats?: RunChatRadarDreamResult; stopReason: MemoryPipelineStopReason }> {
    let preemptAttempts = 0
    for (;;) {
      runtime.shutdown.throwIfAborted()
      let lastStats: RunChatRadarDreamResult | undefined
      try {
        const result = await runChatRadarDream(db, runtime, {
          maxNewInferredWatches,
          onResult: (stats) => { lastStats = stats },
        })
        const stopReason = lastStats?.stopReason ?? (result === 'deferred' ? 'deferred' : 'done')
        return { result, stats: lastStats, stopReason }
      } catch (error) {
        if (error instanceof MemoryPreempted) {
          if (manual && preemptBudget && await waitPreempted(preemptBudget, ++preemptAttempts, runtime.shutdown)) continue
          return { result: 'deferred', stopReason: 'preempted' }
        }
        if (error instanceof MemoryGuardVerificationUnavailable) {
          if (error.causeKind === 'guard_preempted' && manual && preemptBudget && await waitPreempted(preemptBudget, ++preemptAttempts, runtime.shutdown)) continue
          return { result: 'deferred', stopReason: stopReasonForGuardCause(error.causeKind) }
        }
        if (error instanceof MemoryModelUnavailable) return { result: 'deferred', stopReason: 'unavailable' }
        if (error instanceof InvalidMemoryReply) return { result: retryInvalid ? 'retry' : 'deferred', stopReason: 'deferred' }
        if (isVaultLockedError(error)) return { result: 'deferred', stopReason: 'deferred' }
        throw error
      }
    }
  }
  function haltedMaintainResult(
    stopReason: MemoryPipelineStopReason,
    options?: {
      review?: { reviewed: number; skipped: number; applied: number; waiting: boolean }
      fastRadar?: FastRadarDrainResult
      dream?: number | 'deferred' | 'lost' | 'retry' | 'idle'
      migration?: 'complete' | 'stalled' | 'deferred'
    },
  ) {
    const memory = readMemory(db)
    const reviewSummary = options?.review ?? { reviewed: 0, skipped: 0, applied: 0, waiting: true }
    return {
      memory,
      result: {
        ...reviewSummary,
        stopReason,
        ...(options?.fastRadar ? { fastRadar: options.fastRadar } : {}),
        dream: options?.dream ?? ('deferred' as const),
        chatRadar: 'idle' as const,
        migration: options?.migration ?? ('complete' as const),
      },
    }
  }
  async function runLegacyMigration(
    manual: boolean,
    haltedContext?: { review?: { reviewed: number; skipped: number; applied: number; waiting: boolean }; fastRadar?: FastRadarDrainResult },
  ): Promise<
    | { ok: true; status: 'complete' | 'stalled' | 'deferred' }
    | { ok: false; halted: ReturnType<typeof haltedMaintainResult> }
  > {
    try {
      const migration = await consolidateLegacyMemory(db, { ...runtime, onChanged: deps.publish })
      return { ok: true, status: migration.status }
    } catch (error) {
      if (error instanceof MemoryPreempted) {
        return { ok: false, halted: haltedMaintainResult('preempted', haltedContext) }
      }
      if (error instanceof MemoryGuardVerificationUnavailable) {
        if (manual) throw error
        return { ok: false, halted: haltedMaintainResult(stopReasonForGuardCause(error.causeKind), haltedContext) }
      }
      if (error instanceof MemoryModelUnavailable) {
        if (manual) throw error
        return { ok: false, halted: haltedMaintainResult('unavailable', haltedContext) }
      }
      throw error
    }
  }
  async function runDreamPasses(
    manual: boolean,
    migrationStatus: 'complete' | 'stalled' | 'deferred',
    reviewWaiting: boolean,
    preemptBudget?: PreemptBudget,
  ): Promise<{
    dream: number | 'deferred' | 'lost' | 'retry' | 'idle'
    dreamStopReason: MemoryPipelineStopReason
    deferredByMigrationOrReview: boolean
  }> {
    if (migrationStatus !== 'complete' || (manual && reviewWaiting)) {
      observeMemoryPipeline(runtime.memoryPipelineObserver, {
        stage: 'memory_dream',
        outcome: 'deferred',
        reason: 'deferred_migration_or_review',
        timestampMs: deps.now(),
      })
      return { dream: 'deferred', dreamStopReason: 'deferred', deferredByMigrationOrReview: true }
    }
    let dream: number | 'deferred' | 'lost' | 'retry' | 'idle' = 'idle'
    let dreamStopReason: MemoryPipelineStopReason = 'done'
    const maxPasses = manual ? 1 : maxIdleDreamBacklogPasses
    let totalApplied = 0
    for (let pass = 0; pass < maxPasses; pass++) {
      if (pass > 0 && (manual || !deps.isIdle() || runtime.shutdown.aborted || !hasDreamPendingCorpus(db))) {
        break
      }
      let passStats: { applied: number; watermarksAdvanced: number } | undefined
      let attempt = await dreamOnce(true, manual, preemptBudget, (stats) => { passStats = stats })
      if (attempt.result === 'retry') {
        passStats = undefined
        attempt = await dreamOnce(false, manual, preemptBudget, (stats) => { passStats = stats })
      }
      if (isHaltStopReason(attempt.stopReason)) {
        dreamStopReason = attempt.stopReason
        if (pass === 0) dream = attempt.result === 'retry' ? 'deferred' : attempt.result
        break
      }
      if (typeof attempt.result !== 'number') {
        dreamStopReason = 'deferred'
        if (pass === 0) dream = attempt.result
        break
      }
      totalApplied += attempt.result
      dream = totalApplied
      if (manual || !passStats || passStats.watermarksAdvanced <= 0 || !hasDreamPendingCorpus(db)) {
        break
      }
    }
    return { dream, dreamStopReason, deferredByMigrationOrReview: false }
  }
  async function runChatForgetSweepIfNeeded(): Promise<MemoryPipelineStopReason> {
    if (!hasPendingChatForgetSweep(db)) return 'done'
    try {
      const sweep = await sweepForgottenChatRadarDetailed(db, runtime)
      return sweep.stopReason
    } catch (error) {
      if (error instanceof MemoryPreempted) return 'preempted'
      if (error instanceof MemoryModelUnavailable) return 'unavailable'
      if (error instanceof MemoryGuardVerificationUnavailable) return stopReasonForGuardCause(error.causeKind)
      if (isVaultLockedError(error)) return 'deferred'
      if (runtime.shutdown.aborted) return 'shutdown'
      throw error
    }
  }
  async function maintain(manual: boolean) {
    const initialSweepStopReason = await runChatForgetSweepIfNeeded()
    if (isHaltStopReason(initialSweepStopReason)) {
      return haltedMaintainResult(initialSweepStopReason)
    }
    let dream: number | 'deferred' | 'lost' | 'retry' | 'idle' = 'idle'
    let dreamStopReason: MemoryPipelineStopReason = 'done'
    let deferredByMigrationOrReview = false
    let dreamTriggered = false
    let migrationStatus: 'complete' | 'stalled' | 'deferred' | undefined
    const prioritizePressureDream = !manual && isMemoryPressureReliefNeeded(db) && deps.isIdle() && dreamDue(db, deps.now())
    if (prioritizePressureDream) {
      const earlyMig = await runLegacyMigration(false)
      if (!earlyMig.ok) return earlyMig.halted
      migrationStatus = earlyMig.status
      dreamTriggered = true
      const earlyDream = await runDreamPasses(false, migrationStatus, false)
      dream = earlyDream.dream
      dreamStopReason = earlyDream.dreamStopReason
      deferredByMigrationOrReview = earlyDream.deferredByMigrationOrReview
      if (!deferredByMigrationOrReview && isHaltStopReason(dreamStopReason)) {
        const memory = readMemory(db)
        if (typeof dream === 'number') deps.publish(memory)
        return haltedMaintainResult(dreamStopReason, { dream, migration: migrationStatus })
      }
    }
    const preemptBudget = manual ? createPreemptBudget(runtime.consolidatePreemptWaitMs ?? defaultConsolidatePreemptWaitMs) : undefined
    let review: Awaited<ReturnType<typeof drainMemoryReviews>>
    try {
      review = await drainMemoryReviews(
        db,
        runtime,
        manual ? 'consolidate' : undefined,
        nudges,
        notify,
        preemptBudget,
      )
    } catch (error) {
      if (manual) throw error
      if (
        error instanceof MemoryPreempted
        || error instanceof MemoryModelUnavailable
        || error instanceof MemoryGuardVerificationUnavailable
        || isVaultLockedError(error)
        || runtime.shutdown.aborted
      ) {
        const stopReason: MemoryPipelineStopReason = runtime.shutdown.aborted
          ? 'shutdown'
          : error instanceof MemoryPreempted
            ? 'preempted'
            : error instanceof MemoryModelUnavailable
              ? 'unavailable'
              : error instanceof MemoryGuardVerificationUnavailable
                ? stopReasonForGuardCause(error.causeKind)
                : 'deferred'
        return haltedMaintainResult(stopReason)
      }
      throw error
    }
    if (isHaltStopReason(review.stopReason)) {
      return haltedMaintainResult(review.stopReason, { review })
    }
    if (!review.waiting) {
      const postReviewSweepStopReason = await runChatForgetSweepIfNeeded()
      if (isHaltStopReason(postReviewSweepStopReason)) {
        return haltedMaintainResult(postReviewSweepStopReason, { review })
      }
    }

    let remainingInferredWatchBudget = chatMaxNewWatchesPerDream
    let fastDrain: FastRadarDrainResult | undefined
    if (!manual) {
      fastDrain = await drainChatFastRadarJobs(db, runtime, {
        maxNewInferredWatches: remainingInferredWatchBudget,
      })
      remainingInferredWatchBudget = Math.max(0, remainingInferredWatchBudget - fastDrain.inferredWatchesCreated)
      if (isHaltStopReason(fastDrain.stopReason)) {
        return haltedMaintainResult(fastDrain.stopReason, { review, fastRadar: fastDrain })
      }
    }

    if (!migrationStatus) {
      const mig = await runLegacyMigration(manual, { review, fastRadar: fastDrain })
      if (!mig.ok) return mig.halted
      migrationStatus = mig.status
    }

    if (!prioritizePressureDream) {
      dreamTriggered = manual || (deps.isIdle() && dreamDue(db, deps.now()))
      if (dreamTriggered) {
        const dreamOutcome = await runDreamPasses(manual, migrationStatus, review.waiting, preemptBudget)
        dream = dreamOutcome.dream
        dreamStopReason = dreamOutcome.dreamStopReason
        deferredByMigrationOrReview = dreamOutcome.deferredByMigrationOrReview
      }
    }
    if (!deferredByMigrationOrReview && isHaltStopReason(dreamStopReason)) {
      const memory = readMemory(db)
      if (manual || typeof dream === 'number') deps.publish(memory)
      return haltedMaintainResult(dreamStopReason, {
        review,
        fastRadar: fastDrain,
        dream,
        migration: migrationStatus,
      })
    }

    const dreamRan = dreamTriggered && migrationStatus === 'complete' && !(manual && review.waiting) && dream !== 'deferred' && dream !== 'lost'
    let chatRadar: number | 'deferred' | 'retry' | 'idle' = 'idle'
    let chatRadarStopReason: MemoryPipelineStopReason = 'done'
    const coordinatorAllowsRadar =
      migrationStatus === 'complete'
      && !(manual && review.waiting)
      && dream !== 'deferred'
      && dream !== 'lost'
    const radarTriggered = manual || (deps.isIdle() && (dreamRan || chatRadarDreamDue(db, deps.now())))
    if (coordinatorAllowsRadar && radarTriggered) {
      const maxPasses = manual ? 1 : maxIdleDreamBacklogPasses
      let totalRadarCount = 0
      for (let pass = 0; pass < maxPasses; pass++) {
        if (pass > 0 && (manual || !deps.isIdle() || runtime.shutdown.aborted || !hasChatRadarPendingCorpus(db))) {
          break
        }
        let attempt = await chatRadarDreamOnce(true, manual, preemptBudget, remainingInferredWatchBudget)
        if (attempt.result === 'retry') {
          attempt = await chatRadarDreamOnce(false, manual, preemptBudget, remainingInferredWatchBudget)
        }
        if (attempt.stats) {
          remainingInferredWatchBudget = Math.max(0, remainingInferredWatchBudget - attempt.stats.inferredWatchesCreated)
        }
        if (isHaltStopReason(attempt.stopReason)) {
          chatRadarStopReason = attempt.stopReason
          if (pass === 0) chatRadar = 'deferred'
          break
        }
        if (attempt.result === 'deferred' || typeof attempt.result !== 'number') {
          chatRadarStopReason = 'deferred'
          if (pass === 0) chatRadar = attempt.result
          break
        }
        totalRadarCount += attempt.result
        chatRadar = totalRadarCount
        if (manual || !attempt.stats || attempt.stats.watermarksAdvanced <= 0 || !hasChatRadarPendingCorpus(db)) {
          break
        }
      }
    } else if (!coordinatorAllowsRadar && radarTriggered) {
      observeMemoryPipeline(runtime.memoryPipelineObserver, {
        stage: 'chat_radar_dream',
        outcome: 'skipped',
        reason: 'skipped_by_coordinator',
        timestampMs: deps.now(),
      })
    }
    let postSweepStopReason: MemoryPipelineStopReason = 'done'
    if (
      !deferredByMigrationOrReview
      && !review.waiting
      && !isHaltStopReason(dreamStopReason)
      && !isHaltStopReason(chatRadarStopReason)
    ) {
      postSweepStopReason = await runChatForgetSweepIfNeeded()
    }
    const memory = readMemory(db)
    if (manual || typeof dream === 'number' || (typeof chatRadar === 'number' && chatRadar > 0)) deps.publish(memory)
    return {
      memory,
      result: {
        ...review,
        stopReason: postSweepStopReason !== 'done'
          ? postSweepStopReason
          : chatRadarStopReason !== 'done'
            ? chatRadarStopReason
            : dreamStopReason !== 'done'
              ? dreamStopReason
              : review.stopReason,
        ...(fastDrain ? { fastRadar: fastDrain } : {}),
        dream,
        chatRadar,
        migration: migrationStatus,
      },
    }
  }
  function wake() {
    if (runtime.shutdown.aborted) return
    dirty = true
    if (scheduled) return
    scheduled = true
    void serialize(async () => {
      dirty = false
      await maintain(false)
    }).catch(() => { /* Durable pending jobs retry on the next wake or idle tick. */ }).finally(() => {
      scheduled = false
      if (dirty) wake()
    })
  }
  let consolidation: ReturnType<typeof maintain> | undefined
  const timer = setInterval(wake, 30_000).unref()
  wake()
  return { wake, tickIdle() { return serialize(() => maintain(false)) }, nudge(session: string) { nudges.add(session); wake() },
    consolidate() {
      consolidation ??= serialize(() => maintain(true)).finally(() => { consolidation = undefined })
      return consolidation
    },
    async close() { clearInterval(timer); controller.abort(); await tail },
  }
}
