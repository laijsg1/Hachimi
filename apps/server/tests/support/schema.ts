import type { openDatabase } from '../../src/db/database.ts'

export function removeRoutineSchema(db: ReturnType<typeof openDatabase>) {
  db.exec('DROP TRIGGER routine_run_follows_turn; DROP INDEX turns_priority_queue; DROP TABLE routine_runs; DROP TABLE routines;')
}

export function removeContextSchema(db: ReturnType<typeof openDatabase>) {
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

export function removeMemoryItemsSchema(db: ReturnType<typeof openDatabase>) {
  db.exec(`
    DROP TABLE memory_distillation;
    DROP TABLE memory_items;
    DELETE FROM kv_state WHERE key = 'memory_items_start_revision';
  `)
}
