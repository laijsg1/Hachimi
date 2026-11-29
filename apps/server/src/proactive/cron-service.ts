import { randomUUID } from 'node:crypto'
import type { CreateReminder, UpdateReminder } from '@hachimi/protocol'
import {
  deleteCronJob, dueCronJobs, findCronJob, listCronJobs, nextCronAt, recordCronRun, recordManualCronRun, saveCronJob, setCronNextRun,
} from '../db/cron.ts'
import type { openDatabase } from '../db/database.ts'
import { getSession } from '../db/sessions.ts'

import { nextCronRun } from './cron-schedule.ts'

export { nextCronRun } from './cron-schedule.ts'

const maxSleepMs = 300_000

function scheduledNext(job: { expression: string; timeZone: string }, now: number) {
  try {
    return nextCronRun(job.expression, job.timeZone, now)
  } catch {
    return null
  }
}

export function createCronService(db: ReturnType<typeof openDatabase>,
  publish: (run: NonNullable<ReturnType<typeof recordCronRun>>) => void, clock = Date.now, changed = () => {},
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false

  function arm(minDelay = 0) {
    clearTimeout(timer)
    if (!running) return
    const now = clock()
    const next = nextCronAt(db) ?? now + maxSleepMs
    timer = setTimeout(tick, Math.min(maxSleepMs, Math.max(minDelay, next - now))).unref()
  }

  function tick() {
    let delay = 0
    try {
      const now = clock()
      for (const job of dueCronJobs(db, now)) {
        if (job.nextRunAtMs === null) continue
        const run = recordCronRun(db, job.id, job.nextRunAtMs, scheduledNext(job, now), now)
        if (run) publish(run)
      }
    } catch {
      process.stderr.write('定时提醒处理失败\n')
      delay = 1000
    } finally {
      arm(delay)
    }
  }

  function save(input: Omit<Parameters<typeof saveCronJob>[1], 'nextRunAtMs'>, now: number, currentNext?: number | null) {
    const next = currentNext ?? scheduledNext(input, now)
    if (next === null) return { result: 'invalid' } as const
    if (!getSession(db, input.sessionId)) return { result: 'missing' } as const
    const job = { ...input, nextRunAtMs: input.enabled ? next : null }
    saveCronJob(db, job)
    changed()
    arm()
    return { result: 'saved', job } as const
  }

  return {
    start() {
      if (running) return
      const now = clock()
      for (const job of listCronJobs(db)) {
        if (job.enabled) setCronNextRun(db, job.id, scheduledNext(job, now))
      }
      running = true
      arm()
    },
    stop() { running = false; clearTimeout(timer) },
    list() { return listCronJobs(db) },
    create(input: CreateReminder) {
      const now = clock()
      return save({ ...input, enabled: input.enabled ?? true, id: randomUUID(), createdAtMs: now, updatedAtMs: now }, now)
    },
    update(id: string, input: UpdateReminder) {
      const current = findCronJob(db, id)
      if (!current) return { result: 'missing' } as const
      const now = clock()
      const keepNext = (input.expression === undefined || input.expression === current.expression)
        && (input.timeZone === undefined || input.timeZone === current.timeZone)
      return save({ ...current, ...input, updatedAtMs: now }, now, keepNext ? current.nextRunAtMs : undefined)
    },
    runNow(id: string, key: string) {
      if (!running) return null
      const result = recordManualCronRun(db, id, key, clock())
      if (result && 'message' in result && result.message) publish({ runId: result.runId, message: result.message })
      return result?.runId
    },
    delete(id: string) {
      const removed = deleteCronJob(db, id, clock())
      if (removed) changed()
      arm()
      return removed
    },
  }
}
