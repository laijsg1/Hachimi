import type { openDatabase } from '../db/database.ts'
import { dreamDue } from '../db/memory-dream.ts'
import { readMemory } from '../db/memory-items.ts'
import { claimReview, hasReviewBacklog, pendingReviewSessions, recoverReviewSessions } from '../db/memory-review.ts'
import { runDream } from './memory-dream.ts'
import { consolidateLegacyMemory } from './memory-migration.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { InvalidMemoryReply, MemoryModelUnavailable, MemoryPreempted, reviewWindow } from './memory-reviewer.ts'
import type { MemoryInference } from './memory-reviewer.ts'

// The same scan runs on admission, settlement, restart, idle ticks and explicit consolidation.
export async function drainMemoryReviews(db: ReturnType<typeof openDatabase>, deps: MemoryInference,
  reason?: 'consolidate', nudges = new Set<string>(), changed?: () => void) {
  let reviewed = 0
  let skipped = 0
  let applied = 0
  let waiting = false
  let preemptions = 0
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
        if (reason && ++preemptions <= 4) {
          await delay(250 * preemptions, undefined, { signal: deps.shutdown })
          continue
        }
        return { reviewed, skipped, applied, waiting: true }
      }
      if (result === 'lost') { waiting = true; break }
      if (result === 'retry') {
        // A new snapshot is required after a forget or the first malformed response.
        continue
      }
      reviewed++
      if (result === 'skipped') skipped++
      else if (result) { applied += result; changed?.() }
      if ((!reason && !window.backlog) || !hasReviewBacklog(db, session, window.job.to_seq)) { nudges.delete(session); break }
      trigger ??= 'turns'
    }
  }
  return { reviewed, skipped, applied, waiting }
}

export function createMemoryCoordinator(db: ReturnType<typeof openDatabase>, deps: MemoryInference & {
  isIdle(): boolean; publish: (memory: ReturnType<typeof readMemory>) => void
}) {
  recoverReviewSessions(db)
  const controller = new AbortController()
  const runtime = { ...deps, shutdown: AbortSignal.any([deps.shutdown, controller.signal]) }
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
  async function dreamOnce(retryInvalid = false): Promise<number | 'deferred' | 'lost' | 'retry'> {
    try { return await runDream(db, runtime) }
    catch (error) {
      if (error instanceof MemoryPreempted || error instanceof MemoryModelUnavailable) return 'deferred'
      if (error instanceof InvalidMemoryReply) return retryInvalid ? 'retry' : 'deferred'
      throw error
    }
  }
  async function maintain(manual: boolean) {
    const review = await drainMemoryReviews(db, runtime, manual ? 'consolidate' : undefined, nudges, notify)
    const migration = await consolidateLegacyMemory(db, { ...runtime, onChanged: deps.publish })
    let dream: number | 'deferred' | 'lost' | 'retry' | 'idle' = 'idle'
    if (manual || (deps.isIdle() && dreamDue(db, deps.now()))) {
      dream = migration.status !== 'complete' || (manual && review.waiting) ? 'deferred' : await dreamOnce(true)
      if (dream === 'retry') dream = await dreamOnce(false)
    }
    const memory = readMemory(db)
    if (manual || typeof dream === 'number') deps.publish(memory)
    return { memory, result: { ...review, dream, migration: migration.status } }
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
  return { wake, nudge(session: string) { nudges.add(session); wake() },
    consolidate() {
      consolidation ??= serialize(() => maintain(true)).finally(() => { consolidation = undefined })
      return consolidation
    },
    async close() { clearInterval(timer); controller.abort(); await tail },
  }
}
