import type { openDatabase } from '../../src/db/database.ts'

export function removeRoutineSchema(db: ReturnType<typeof openDatabase>) {
  db.exec('DROP TRIGGER routine_run_follows_turn; DROP INDEX turns_priority_queue; DROP TABLE routine_runs; DROP TABLE routines;')
}
