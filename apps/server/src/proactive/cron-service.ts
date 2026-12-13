import { randomUUID } from 'node:crypto'
import type { CreateReminder, CronJob, ReminderStatus, UpdateReminder } from '@hachimi/protocol'
import {
  deleteCronJob, dueCronJobs, findCronJob, hasScheduledCronRun, listCronJobs, nextCronAt, recordCronRun, recordManualCronRun, saveCronJob, setCronNextRun,
} from '../db/cron.ts'
import type { openDatabase } from '../db/database.ts'
import { getSession } from '../db/sessions.ts'

import { isOneShotExpression, nextCronRun, normalizeReminderExpression, parseOneShotAtMs } from './cron-schedule.ts'

export { isOneShotExpression, nextCronRun, normalizeReminderExpression, parseOneShotAtMs } from './cron-schedule.ts'

const maxSleepMs = 300_000
const misfireWindowMs = 24 * 60 * 60 * 1000

function scheduledNext(job: { expression: string; timeZone: string }, now: number) {
  try {
    return nextCronRun(job.expression, job.timeZone, now)
  } catch {
    return null
  }
}

function normalized(input: { expression?: string; runAt?: string; timeZone: string }, now?: number) {
  try {
    return normalizeReminderExpression(input, now)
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
        const next = isOneShotExpression(job.expression) ? null : scheduledNext(job, now)
        const run = recordCronRun(db, job.id, job.nextRunAtMs, next, now)
        if (run) publish(run)
      }
    } catch {
      process.stderr.write('定时提醒处理失败\n')
      delay = 1000
    } finally {
      arm(delay)
    }
  }

  function describeJob(job: CronJob, now: number): CronJob {
    if (!isOneShotExpression(job.expression)) {
      return {
        ...job,
        status: job.enabled ? 'enabled' : 'paused',
        scheduledAtMs: null,
        canToggle: true,
      }
    }
    let scheduledAtMs: number | null = null
    try {
      scheduledAtMs = parseOneShotAtMs(job.expression, job.timeZone)
    } catch {
      scheduledAtMs = null
    }
    let status: ReminderStatus
    let canToggle: boolean
    if (job.enabled) {
      status = 'enabled'
      canToggle = true
    } else if (scheduledAtMs !== null && hasScheduledCronRun(db, job.id, scheduledAtMs)) {
      status = 'completed'
      canToggle = false
    } else if (scheduledAtMs !== null && scheduledAtMs <= now) {
      status = 'expired'
      canToggle = false
    } else {
      status = 'paused'
      canToggle = scheduledAtMs !== null
    }
    return { ...job, status, scheduledAtMs, canToggle }
  }

  function save(input: Omit<Parameters<typeof saveCronJob>[1], 'nextRunAtMs'>, now: number, currentNext?: number | null,
    allowPastDisabledOneShot = false) {
    let next = currentNext ?? scheduledNext(input, now)
    if (next === null) {
      if (!allowPastDisabledOneShot || input.enabled) return { result: 'invalid' } as const
      try {
        if (isOneShotExpression(input.expression)) parseOneShotAtMs(input.expression, input.timeZone)
        else return { result: 'invalid' } as const
      } catch {
        return { result: 'invalid' } as const
      }
    }
    if (!getSession(db, input.sessionId)) return { result: 'missing' } as const
    const job = { ...input, nextRunAtMs: input.enabled ? next : null }
    saveCronJob(db, job)
    changed()
    arm()
    return { result: 'saved', job: describeJob(job, now) } as const
  }

  return {
    start() {
      if (running) return
      const now = clock()
      for (const job of listCronJobs(db)) {
        if (!job.enabled) continue
        const scheduledAt = job.nextRunAtMs
        if (scheduledAt !== null && scheduledAt <= now) {
          const oneShot = isOneShotExpression(job.expression)
          // Catch up missed one-shot reminders unconditionally once, and recurring reminders missed within 24 hours.
          if (oneShot || now - scheduledAt <= misfireWindowMs) {
            const next = oneShot ? null : scheduledNext(job, now)
            const run = recordCronRun(db, job.id, scheduledAt, next, now)
            if (run) publish(run)
          } else {
            setCronNextRun(db, job.id, scheduledNext(job, now))
          }
        } else {
          setCronNextRun(db, job.id, scheduledNext(job, now))
        }
      }
      running = true
      arm()
    },
    stop() { running = false; clearTimeout(timer) },
    list() {
      const now = clock()
      return listCronJobs(db).map((job) => describeJob(job, now))
    },
    create(input: CreateReminder) {
      const now = clock()
      const expression = normalized({ expression: input.expression, runAt: input.runAt, timeZone: input.timeZone }, now)
      if (expression === null) return { result: 'invalid' } as const
      const { runAt: _runAt, ...rest } = input
      return save({ ...rest, expression, enabled: rest.enabled ?? true, id: randomUUID(), createdAtMs: now, updatedAtMs: now }, now)
    },
    update(id: string, input: UpdateReminder) {
      const current = findCronJob(db, id)
      if (!current) return { result: 'missing' } as const
      const now = clock()
      const timeZone = input.timeZone ?? current.timeZone
      const enabled = input.enabled ?? current.enabled
      const expression = input.runAt !== undefined || input.expression !== undefined
        ? normalized({ expression: input.expression, runAt: input.runAt, timeZone }, enabled ? now : undefined)
        : current.expression
      if (expression === null) return { result: 'invalid' } as const
      const keepNext = expression === current.expression && timeZone === current.timeZone
      const { runAt: _runAt, ...rest } = input
      return save(
        { ...current, ...rest, expression, timeZone, enabled, updatedAtMs: now },
        now,
        keepNext ? current.nextRunAtMs : undefined,
        !enabled && !current.enabled && keepNext,
      )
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
