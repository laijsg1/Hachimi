import type { openDatabase } from '../../src/db/database.ts'

export function removeRoutineSchema(db: ReturnType<typeof openDatabase>) {
  db.exec('DROP TRIGGER routine_run_follows_turn; DROP INDEX turns_priority_queue; DROP TABLE routine_runs; DROP TABLE routines;')
}

export function removeRouterSchema(db: ReturnType<typeof openDatabase>) {
  db.exec('DROP TABLE router_decisions; ALTER TABLE turn_inputs DROP COLUMN allow_workbench_tools; ALTER TABLE turn_inputs DROP COLUMN allow_desktop;')
}

export function removeContextSchema(db: ReturnType<typeof openDatabase>) {
  removeRouterSchema(db)
  db.exec(`
    DROP TABLE IF EXISTS recall_fts;
    DROP TABLE IF EXISTS worker_handoffs;
    DROP TABLE IF EXISTS archived_exchanges;
    DROP INDEX IF EXISTS messages_reply_to;
    DROP INDEX IF EXISTS turns_context_origin;
    ALTER TABLE messages DROP COLUMN reply_to_message_id;
    DELETE FROM kv_state WHERE key = 'exchange_settled_order';
  `)
}
