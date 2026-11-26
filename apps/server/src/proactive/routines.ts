import { randomUUID } from 'node:crypto'
import type { CreateRoutine, Routine, RoutinePreviewRequest, UpdateRoutine } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { readTransaction, transaction } from '../db/database.ts'
import { admitRoutine } from '../db/routine-admission.ts'
import { advanceRoutine, deleteRoutine, dueRoutines, findRoutine, listRoutines, nextRoutineAt, saveRoutine } from '../db/routines.ts'
import { nextCronRun, previewCron } from './cron-schedule.ts'

type Admission = NonNullable<ReturnType<typeof admitRoutine>>

export class RoutineScheduleError extends Error {}

function nextSlot(routine: RoutinePreviewRequest, now: number) {
  return nextCronRun(routine.expression, routine.timeZone, now)
}

function validate<Result>(calculate: () => Result) {
  try { return calculate() }
  catch { throw new RoutineScheduleError('请检查 Cron 表达式与 IANA 时区') }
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
      transaction(db, () => {
        for (const routine of dueRoutines(db, sessionId, now)) {
          if (routine.nextRunAtMs !== null) advanceRoutine(db, routine.id, routine.nextRunAtMs, nextSlot(routine, now))
        }
      })
      running = true
      arm()
    },
    stop() { running = false; clearTimeout(timer) },
    list() { return readTransaction(db, () => listRoutines(db, sessionId)) },
    preview(input: RoutinePreviewRequest) { return validate(() => previewCron(input, clock())) },
    create(input: CreateRoutine) {
      const now = clock()
      const next = validate(() => nextSlot(input, now))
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
          ? current.nextRunAtMs : validate(() => nextSlot(updated, now))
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
