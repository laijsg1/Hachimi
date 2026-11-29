import { randomUUID } from 'node:crypto'
import type { CreateRoutine, Routine, RoutinePreviewRequest, UpdateRoutine } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { readTransaction, transaction } from '../db/database.ts'
import { admitRoutine } from '../db/routine-admission.ts'
import { advanceRoutine, deleteRoutine, dueRoutines, findRoutine, listRoutines, nextRoutineAt, saveRoutine } from '../db/routines.ts'
import { isOneShotExpression, nextCronRun, previewCron } from './cron-schedule.ts'

type Admission = NonNullable<ReturnType<typeof admitRoutine>>

export class RoutineScheduleError extends Error {}

const minRoutineIntervalMs = 15 * 60_000
const maxRoutineRunsPerDay = 24
const dayMs = 86_400_000
const misfireWindowMs = dayMs

function nextSlot(routine: RoutinePreviewRequest, now: number) {
  if (isOneShotExpression(routine.expression)) {
    throw new RoutineScheduleError('自动化例程不支持一次性时间表达式，请使用标准 5 字段 Cron')
  }
  const next = nextCronRun(routine.expression, routine.timeZone, now)
  if (next === null) throw new RoutineScheduleError('请检查 Cron 表达式与 IANA 时区')
  return next
}

function validateRoutineCadence(routine: RoutinePreviewRequest, now: number) {
  const first = nextSlot(routine, now)
  const runs = [first]
  while (runs.length <= maxRoutineRunsPerDay + 24) {
    const prev = runs.at(-1)!
    const curr = nextSlot(routine, prev)
    if (curr - prev < minRoutineIntervalMs) {
      throw new RoutineScheduleError('自动化例程连续触发间隔不能短于 15 分钟')
    }
    runs.push(curr)
    if (runs.length > maxRoutineRunsPerDay && curr - runs[runs.length - 1 - maxRoutineRunsPerDay]! < dayMs) {
      throw new RoutineScheduleError(`自动化例程每 24 小时最多执行 ${maxRoutineRunsPerDay} 次，请降低频率`)
    }
    if (curr - first >= 2 * dayMs && runs.length >= 2) break
  }
  return first
}

function validate<Result>(calculate: () => Result) {
  try { return calculate() }
  catch (error) {
    if (error instanceof RoutineScheduleError) throw error
    throw new RoutineScheduleError('请检查 Cron 表达式与 IANA 时区')
  }
}

const maxSleepMs = 300_000

export function createRoutineScheduler(db: ReturnType<typeof openDatabase>, sessionId: string, epoch: string, events: {
  admitted: (admission: Admission) => void
  changed: (id: string) => void
}, clock = Date.now) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false

  function arm(minDelay = 0) {
    clearTimeout(timer)
    if (!running) return
    const now = clock()
    const next = nextRoutineAt(db, sessionId) ?? now + maxSleepMs
    timer = setTimeout(tick, Math.min(maxSleepMs, Math.max(minDelay, next - now))).unref()
  }

  function tick() {
    let delay = 0
    try {
      const now = clock()
      for (const { id, nextRunAtMs } of dueRoutines(db, sessionId, now)) {
        if (nextRunAtMs === null) continue
        const admission = admitRoutine(db, sessionId, id,
          { kind: 'scheduled', slot: nextRunAtMs, next: (routine) => nextSlot(routine, now) }, epoch, now)
        if (admission) events.admitted(admission)
      }
    } catch {
      process.stderr.write('自动化例程调度失败\n')
      delay = 1000
    } finally {
      arm(delay)
    }
  }

  function save(routine: Routine) {
    saveRoutine(db, routine)
    return routine
  }

  function changed(id: string) {
    arm()
    events.changed(id)
  }

  return {
    start() {
      if (running) return
      const now = clock()
      const overdue = readTransaction(db, () => dueRoutines(db, sessionId, now))
      for (const routine of overdue) {
        if (routine.nextRunAtMs === null) continue
        if (now - routine.nextRunAtMs <= misfireWindowMs) {
          // Coalesce missed runs within the 24h recovery window into one immediate catch-up admission and advance to next future slot.
          const admission = admitRoutine(db, sessionId, routine.id,
            { kind: 'scheduled', slot: routine.nextRunAtMs, next: (current) => nextSlot(current, now) }, epoch, now)
          if (admission) events.admitted(admission)
        } else {
          advanceRoutine(db, routine.id, routine.nextRunAtMs, nextSlot(routine, now))
        }
      }
      running = true
      arm()
    },
    stop() { running = false; clearTimeout(timer) },
    list() { return readTransaction(db, () => listRoutines(db, sessionId)) },
    preview(input: RoutinePreviewRequest) {
      return validate(() => {
        const now = clock()
        validateRoutineCadence(input, now)
        return previewCron(input, now)
      })
    },
    create(input: CreateRoutine) {
      const now = clock()
      const next = validate(() => validateRoutineCadence(input, now))
      const enabled = input.enabled ?? true
      const routine = save({
        ...input, enabled, id: randomUUID(), sessionId, createdAtMs: now, updatedAtMs: now,
        nextRunAtMs: enabled ? next : null, deletedAtMs: null, lastRunAtMs: null, lastStatus: null,
      })
      changed(routine.id)
      return routine
    },
    update(id: string, input: UpdateRoutine) {
      const routine = transaction(db, () => {
        const current = findRoutine(db, sessionId, id)
        if (!current || current.deletedAtMs !== null) return
        const now = clock()
        const updated = { ...current, ...input, updatedAtMs: now }
        const unchanged = updated.expression === current.expression && updated.timeZone === current.timeZone
        const next = unchanged && current.nextRunAtMs !== null
          ? current.nextRunAtMs : validate(() => validateRoutineCadence(updated, now))
        return save({ ...updated, nextRunAtMs: updated.enabled ? next : null })
      })
      if (routine) changed(id)
      return routine
    },
    delete(id: string) {
      const deleted = deleteRoutine(db, sessionId, id, clock())
      if (deleted) changed(id)
      return deleted
    },
    runNow(id: string, key: string) {
      const admission = admitRoutine(db, sessionId, id, { kind: 'manual', key }, epoch, clock())
      if (admission?.created) events.admitted(admission)
      return admission?.run
    },
  }
}
