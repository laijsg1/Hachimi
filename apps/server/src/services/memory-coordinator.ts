import { addAbortListener } from 'node:events'
import { chatRadarDreamDue, hasPendingChatForgetSweep } from '../db/chat-dream-radar.ts'
import type { openDatabase } from '../db/database.ts'
import { dreamDue } from '../db/memory-dream.ts'
import { readMemory } from '../db/memory-items.ts'
import { claimReview, hasReviewBacklog, pendingReviewSessions, recoverReviewSessions } from '../db/memory-review.ts'
import { runChatFastReview, runChatRadarDream, sweepForgottenChatRadar } from './chat-dream-radar.ts'
import type { ChatDreamDeps } from './chat-dream-radar.ts'
import { runDream } from './memory-dream.ts'
import { consolidateLegacyMemory } from './memory-migration.ts'
import { InvalidMemoryReply, MemoryModelUnavailable, MemoryPreempted, reviewWindow } from './memory-reviewer.ts'
import type { MemoryInference } from './memory-reviewer.ts'
import { observeMemoryPipeline } from '../memory-pipeline-telemetry.ts'

export const defaultConsolidatePreemptWaitMs = 75_000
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

async function runChatFastReviewSafely(
  db: ReturnType<typeof openDatabase>,
  window: NonNullable<ReturnType<typeof claimReview>>,
  deps: ChatDreamDeps,
) {
  if (window.messages.length === 0) return
  try {
    await runChatFastReview(db, window, deps)
  } catch (error) {
    if (
      error instanceof MemoryPreempted
      || error instanceof MemoryModelUnavailable
      || error instanceof InvalidMemoryReply
    ) {
      return
    }
    throw error
  }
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
  let preemptAttempts = 0
  const sessions = pendingReviewSessions(db)
  for (const id of nudges) if (!sessions.includes(id)) nudges.delete(id)
  for (const session of sessions) {
    let trigger: 'consolidate' | 'compact' | 'turns' | undefined = reason ?? (nudges.has(session) ? 'compact' : undefined)
    for (;;) {
      deps.shutdown.throwIfAborted()
      const window = claimReview(db, session, deps.now(), trigger)
      if (!window) { waiting ||= !!trigger; break }
      const result = await reviewWindow(db, window, deps).catch((error: unknown) => {
        if (error instanceof MemoryPreempted) return 'preempted' as const
        throw error
      })
      if (result === 'preempted') {
        if (budget && await waitPreempted(budget, ++preemptAttempts, deps.shutdown)) continue
        return { reviewed, skipped, applied, waiting: true }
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
  return { reviewed, skipped, applied, waiting }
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
  async function dreamOnce(retryInvalid = false, manual = false, preemptBudget?: PreemptBudget): Promise<number | 'deferred' | 'lost' | 'retry'> {
    let preemptAttempts = 0
    for (;;) {
      runtime.shutdown.throwIfAborted()
      try { return await runDream(db, runtime) }
      catch (error) {
        if (error instanceof MemoryPreempted) {
          if (manual && preemptBudget && await waitPreempted(preemptBudget, ++preemptAttempts, runtime.shutdown)) continue
          return 'deferred'
        }
        if (error instanceof MemoryModelUnavailable) return 'deferred'
        if (error instanceof InvalidMemoryReply) return retryInvalid ? 'retry' : 'deferred'
        throw error
      }
    }
  }
  async function chatRadarDreamOnce(retryInvalid = false, manual = false, preemptBudget?: PreemptBudget): Promise<number | 'deferred' | 'retry'> {
    let preemptAttempts = 0
    for (;;) {
      runtime.shutdown.throwIfAborted()
      try { return await runChatRadarDream(db, runtime) }
      catch (error) {
        if (error instanceof MemoryPreempted) {
          if (manual && preemptBudget && await waitPreempted(preemptBudget, ++preemptAttempts, runtime.shutdown)) continue
          return 'deferred'
        }
        if (error instanceof MemoryModelUnavailable) return 'deferred'
        if (error instanceof InvalidMemoryReply) return retryInvalid ? 'retry' : 'deferred'
        throw error
      }
    }
  }
  async function maintain(manual: boolean) {
    if (hasPendingChatForgetSweep(db)) {
      try { await sweepForgottenChatRadar(db, runtime) }
      catch (error) {
        if (!(error instanceof MemoryPreempted || error instanceof MemoryModelUnavailable || error instanceof InvalidMemoryReply)) {
          throw error
        }
      }
    }
    const preemptBudget = manual ? createPreemptBudget(runtime.consolidatePreemptWaitMs ?? defaultConsolidatePreemptWaitMs) : undefined
    const review = await drainMemoryReviews(
      db,
      runtime,
      manual ? 'consolidate' : undefined,
      nudges,
      notify,
      preemptBudget,
      manual ? undefined : (window) => runChatFastReviewSafely(db, window, runtime),
    )
    const migration = await consolidateLegacyMemory(db, { ...runtime, onChanged: deps.publish })
    let dream: number | 'deferred' | 'lost' | 'retry' | 'idle' = 'idle'
    const dreamTriggered = manual || (deps.isIdle() && dreamDue(db, deps.now()))
    if (dreamTriggered) {
      if (migration.status !== 'complete' || (manual && review.waiting)) {
        dream = 'deferred'
        observeMemoryPipeline(runtime.memoryPipelineObserver, {
          stage: 'memory_dream',
          outcome: 'deferred',
          reason: 'deferred_migration_or_review',
          timestampMs: deps.now(),
        })
      } else {
        dream = await dreamOnce(true, manual, preemptBudget)
        if (dream === 'retry') dream = await dreamOnce(false, manual, preemptBudget)
      }
    }
    const dreamRan = dreamTriggered && migration.status === 'complete' && !(manual && review.waiting) && dream !== 'deferred' && dream !== 'lost'
    let chatRadar: number | 'deferred' | 'retry' | 'idle' = 'idle'
    const coordinatorAllowsRadar =
      migration.status === 'complete'
      && !(manual && review.waiting)
      && dream !== 'deferred'
      && dream !== 'lost'
    if (coordinatorAllowsRadar && (manual || (deps.isIdle() && (dreamRan || chatRadarDreamDue(db, deps.now()))))) {
      chatRadar = await chatRadarDreamOnce(true, manual, preemptBudget)
      if (chatRadar === 'retry') chatRadar = await chatRadarDreamOnce(false, manual, preemptBudget)
    } else if (!coordinatorAllowsRadar && (manual || (deps.isIdle() && chatRadarDreamDue(db, deps.now())))) {
      observeMemoryPipeline(runtime.memoryPipelineObserver, {
        stage: 'chat_radar_dream',
        outcome: 'skipped',
        reason: 'skipped_by_coordinator',
        timestampMs: deps.now(),
      })
    }
    const memory = readMemory(db)
    if (manual || typeof dream === 'number' || (typeof chatRadar === 'number' && chatRadar > 0)) deps.publish(memory)
    return { memory, result: { ...review, dream, chatRadar, migration: migration.status } }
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
