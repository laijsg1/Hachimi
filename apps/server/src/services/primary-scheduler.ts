import type { TurnV2 } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { claimTask, hasQueuedUserWorker, queuedTaskLane } from '../db/primary-tasks.ts'
import type { QueueLane } from '../db/primary-tasks.ts'
import type { DesktopLease } from './desktop-lease.ts'
import type { MemoryBudget } from './memory-budget.ts'

export function createPrimaryScheduler({ db, sessionId, epoch, shutdown, budget, desktop, execute }: {
  db: ReturnType<typeof openDatabase>
  sessionId: string
  epoch: string
  shutdown: AbortSignal
  budget: MemoryBudget
  desktop?: DesktopLease
  execute: (task: TurnV2) => Promise<void>
}) {
  const jobs = new Set<Promise<void>>()
  const busyThreads = new Set<string>()
  let scheduled = false
  let heartbeat: { run: () => Promise<void>; settle: () => void } | undefined

  function launch(run: () => Promise<void>, settled: () => void, error: string) {
    const job = run().catch(() => { if (!shutdown.aborted) process.stderr.write(error + '\n') })
      .finally(() => {
        jobs.delete(job)
        settled()
        wake()
      })
    jobs.add(job)
  }

  function reserveBackground() {
    return budget.reserveBackgroundWorker(hasQueuedUserWorker(db, sessionId))
  }

  function drain() {
    const blocked: QueueLane[] = []
    for (;;) {
      const busy = [...busyThreads]
      const lane = queuedTaskLane(db, sessionId, blocked, busy)
      if (!lane) return
      const release = lane === 'router' ? budget.reserveRouter() : lane === 'worker' ? budget.reserveWorker() : reserveBackground()
      if (!release) {
        blocked.push(lane)
        continue
      }
      let task: ReturnType<typeof claimTask>
      try {
        task = claimTask(db, sessionId, lane, epoch, Date.now(), busy)
      } catch (error) {
        release()
        throw error
      }
      if (!task) { release(); return }
      if (task.sessionId !== sessionId) busyThreads.add(task.sessionId)
      launch(() => execute(task), () => {
        busyThreads.delete(task.sessionId)
        release()
      }, '后台任务处理失败')
    }
  }

  function drainHeartbeat() {
    if (!heartbeat || queuedTaskLane(db, sessionId)) return
    const release = reserveBackground()
    if (!release) return
    const { run, settle } = heartbeat
    heartbeat = undefined
    launch(async () => { await (desktop ? desktop.runAgent(shutdown, run) : run()) }, () => {
      release()
      settle()
    }, 'Heartbeat 巡检处理失败')
  }

  function wake() {
    if (scheduled || shutdown.aborted) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (shutdown.aborted) return
      try {
        drain()
        drainHeartbeat()
      } catch {
        process.stderr.write('后台任务调度失败\n')
      }
    })
  }

  return {
    wake,
    async deferHeartbeat(target: string, run: (target: string) => Promise<void>) {
      if (shutdown.aborted) return
      const done = Promise.withResolvers<void>()
      heartbeat = { run: () => run(target), settle: done.resolve }
      wake()
      await done.promise
    },
    async close() {
      heartbeat?.settle()
      heartbeat = undefined
      await Promise.allSettled(jobs)
    },
  }
}
