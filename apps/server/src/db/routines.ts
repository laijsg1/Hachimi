import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { routineRunSchema, routineSchema } from '@hachimi/protocol'
import type { Routine } from '@hachimi/protocol'

function routineFrom(row: Record<string, SQLOutputValue>) {
  return routineSchema.parse({
    id: row.id, sessionId: row.session_id, name: row.name, prompt: row.prompt, expression: row.expression,
    timeZone: row.time_zone, enabled: row.enabled === 1, createdAtMs: row.created_at_ms, updatedAtMs: row.updated_at_ms,
    nextRunAtMs: row.next_run_at_ms, deletedAtMs: row.deleted_at_ms, lastRunAtMs: row.last_run_at_ms, lastStatus: row.last_status,
  })
}

export function routineRunFrom(row: Record<string, SQLOutputValue>) {
  return routineRunSchema.parse({
    id: row.id, routineId: row.routine_id, triggerKind: row.trigger_kind, scheduledAtMs: row.scheduled_at_ms,
    idempotencyKey: row.idempotency_key, turnId: row.turn_id, messageId: row.message_id, status: row.status,
    skipReason: row.skip_reason, createdAtMs: row.created_at_ms, endedAtMs: row.ended_at_ms,
  })
}

export function findRoutine(db: DatabaseSync, sessionId: string, id: string) {
  const row = db.prepare('SELECT * FROM routines WHERE session_id = ? AND id = ?').get(sessionId, id)
  return row && routineFrom(row)
}

export function listRoutines(db: DatabaseSync, sessionId: string) {
  const recent = db.prepare('SELECT * FROM routine_runs WHERE routine_id = ? ORDER BY created_at_ms DESC, rowid DESC LIMIT 10')
  return db.prepare('SELECT * FROM routines WHERE session_id = ? AND deleted_at_ms IS NULL ORDER BY created_at_ms DESC, rowid DESC')
    .all(sessionId).map(routineFrom).map((routine) => ({ ...routine, recentRuns: recent.all(routine.id).map(routineRunFrom) }))
}

export function saveRoutine(db: DatabaseSync, routine: Routine) {
  db.prepare(`
    INSERT INTO routines(id, session_id, name, prompt, expression, time_zone, enabled, created_at_ms, updated_at_ms, next_run_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, prompt = excluded.prompt, expression = excluded.expression,
      time_zone = excluded.time_zone, enabled = excluded.enabled, updated_at_ms = excluded.updated_at_ms,
      next_run_at_ms = excluded.next_run_at_ms
  `).run(routine.id, routine.sessionId, routine.name, routine.prompt, routine.expression, routine.timeZone,
    Number(routine.enabled), routine.createdAtMs, routine.updatedAtMs, routine.nextRunAtMs)
}

export function deleteRoutine(db: DatabaseSync, sessionId: string, id: string, now: number) {
  return db.prepare(`
    UPDATE routines SET deleted_at_ms = ?, updated_at_ms = ?, enabled = 0, next_run_at_ms = NULL
    WHERE session_id = ? AND id = ? AND deleted_at_ms IS NULL
  `).run(now, now, sessionId, id).changes > 0
}

const scheduled = 'session_id = ? AND enabled = 1 AND deleted_at_ms IS NULL AND next_run_at_ms IS NOT NULL'

export function nextRoutineAt(db: DatabaseSync, sessionId: string) {
  const time = db.prepare('SELECT min(next_run_at_ms) AS at FROM routines WHERE ' + scheduled).get(sessionId)?.at
  return typeof time === 'number' ? time : undefined
}

export function dueRoutines(db: DatabaseSync, sessionId: string, now: number) {
  return db.prepare('SELECT * FROM routines WHERE ' + scheduled + ' AND next_run_at_ms <= ? ORDER BY next_run_at_ms, rowid')
    .all(sessionId, now).map(routineFrom)
}

export function advanceRoutine(db: DatabaseSync, id: string, slot: number, next: number) {
  return db.prepare(`
    UPDATE routines SET next_run_at_ms = ? WHERE id = ? AND enabled = 1 AND deleted_at_ms IS NULL AND next_run_at_ms = ?
  `).run(next, id, slot).changes > 0
}

export function routineIdForTurn(db: DatabaseSync, turnId: string) {
  const id = db.prepare('SELECT routine_id FROM routine_runs WHERE turn_id = ?').get(turnId)?.routine_id
  return typeof id === 'string' ? id : undefined
}

export function continueRoutineRun(db: DatabaseSync, turnId: string, successorId: string) {
  db.prepare("UPDATE routine_runs SET turn_id = ?, status = 'queued', ended_at_ms = NULL WHERE turn_id = ?")
    .run(successorId, turnId)
}
