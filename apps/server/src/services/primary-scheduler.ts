import type { TurnV2 } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { claimScheduledTask, hasQueuedUserWorker, queuedTaskLane } from '../db/primary-tasks.ts'
import type { QueueLane } from '../db/primary-tasks.ts'
import { inspectRouterQueue } from '../db/router-batches.ts'
import type { DesktopLease } from './desktop-lease.ts'
import type { MemoryBudget } from './memory-budget.ts'

export function createPrimaryScheduler({ db, sessionId, epoch, shutdown, budget, desktop, reserveRouter = () => budget.reserveRouter(sessionId),
  execute, publishFollower, maintenance }: {
  db: ReturnType<typeof openDatabase>
  sessionId: string
  epoch: string
  shutdown: AbortSignal
  budget: MemoryBudget
  maintenance?: Pick<ReturnType<typeof import('./thread-auto-compact.ts').createThreadAutoCompact>, 'activeSessionIds' | 'preemptOne' | 'preemptSession'>
  reserveRouter?: () => ReturnType<MemoryBudget['reserveRouter']>
  desktop?: DesktopLease
  execute: (task: TurnV2) => Promise<void>
  publishFollower?: (task: TurnV2) => void
}) {
  const jobs = new Set<Promise<void>>()
  const busyThreads = new Set<string>()
  let scheduled = false
  let closed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let heartbeat: { run: () => Promise<void>; settle: () => void } | undefined
  let routerEvent: { run: () => Promise<void>; settle: () => void } | undefined

  function launch(run: () => Promise<void>, settled: () => void, error: string) {
    const job = run().catch(() => { if (!shutdown.aborted) process.stderr.write(error + '\n') })
      .finally(() => {
        jobs.delete(job)
        settled()
        wake()
      })
    jobs.add(job)
  }

  function reserveBackground(busy: readonly string[] = [...busyThreads]) {
    return budget.reserveBackgroundWorker(hasQueuedUserWorker(db, sessionId, busy))
  }

  function drain(waitUntil: (dueAt: number) => void) {
    const blocked: QueueLane[] = []
    const maintaining = maintenance?.activeSessionIds() ?? []
    for (const id of maintaining) {
      if (db.prepare("SELECT 1 FROM turns WHERE session_id = ? AND execution_status = 'queued' LIMIT 1").get(id)) {
        maintenance?.preemptSession(id)
      }
    }
    for (;;) {
      const busy = [...busyThreads, ...maintaining]
      const now = Date.now()
      const lane = queuedTaskLane(db, sessionId, blocked, busy, now, waitUntil)
      if (!lane) return
      const release = lane === 'router' ? reserveRouter() : lane === 'worker' ? budget.reserveWorker() : reserveBackground(busy)
      if (!release) {
        if (lane !== 'background') maintenance?.preemptOne()
        blocked.push(lane)
        continue
      }
      let claimed: ReturnType<typeof claimScheduledTask>
      try {
        claimed = claimScheduledTask(db, sessionId, lane, epoch, now, busy)
      } catch (error) {
        release()
        throw error
      }
      if (!claimed) { release(); blocked.push(lane); continue }
      const { task, followers } = claimed
      if ('waitsSuperseded' in claimed && claimed.waitsSuperseded) desktop?.notifyWaitsChanged()
      if (publishFollower) followers.forEach(publishFollower)
      if (task.sessionId !== sessionId) busyThreads.add(task.sessionId)
      launch(() => execute(task), () => {
        busyThreads.delete(task.sessionId)
        release()
      }, '后台任务处理失败')
    }
  }

  function drainHeartbeat() {
    if (!heartbeat || queuedTaskLane(db, sessionId, [], [...busyThreads])) return
    const release = reserveBackground()
    if (!release) return
    const { run, settle } = heartbeat
    heartbeat = undefined
    launch(async () => run(), () => {
      release()
      settle()
    }, 'Heartbeat 巡检处理失败')
  }

  function drainRouterEvent() {
    const busy = [...busyThreads]
    if (!routerEvent || queuedTaskLane(db, sessionId, [], busy) === 'router' || inspectRouterQueue(db, sessionId, Date.now())) return
    const release = reserveRouter()
    if (!release) return
    const { run, settle } = routerEvent
    routerEvent = undefined
    launch(async () => run(), () => {
      release()
      settle()
    }, '子会话监督唤醒处理失败')
  }

  function wake() {
    if (scheduled || closed || shutdown.aborted) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (closed || shutdown.aborted) return
      clearTimeout(timer)
      let earliest = Infinity
      try {
        drain((dueAt) => { earliest = Math.min(earliest, dueAt) })
        drainHeartbeat()
        drainRouterEvent()
      } catch {
        process.stderr.write('后台任务调度失败\n')
      }
      if (Number.isFinite(earliest)) timer = setTimeout(wake, Math.max(0, earliest - Date.now())).unref()
    })
  }

  const unsubscribe = budget.onResidentReleased(wake)
  return {
    wake,
    async deferHeartbeat(target: string, run: (target: string) => Promise<void>) {
      if (closed || shutdown.aborted) return
      const done = Promise.withResolvers<void>()
      heartbeat = { run: () => run(target), settle: done.resolve }
      wake()
      await done.promise
    },
    async deferRouterEvent(run: () => Promise<void>) {
      if (closed || shutdown.aborted) return
      const done = Promise.withResolvers<void>()
      routerEvent = { run, settle: done.resolve }
      wake()
      await done.promise
    },
    async close() {
      closed = true
      unsubscribe()
      clearTimeout(timer)
      heartbeat?.settle()
      heartbeat = undefined
      routerEvent?.settle()
      routerEvent = undefined
      await Promise.allSettled(jobs)
    },
  }
}
