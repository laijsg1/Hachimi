import { expect } from 'vitest'
import { openDatabase } from '../../src/db/database.ts'

export function expectV12Schema(db: ReturnType<typeof openDatabase>) {
  expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 12 })
  expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
}

export function checkV12Reopen(path: string, check: (db: ReturnType<typeof openDatabase>) => void) {
  for (let open = 0; open < 2; open++) {
    using db = openDatabase(path)
    expectV12Schema(db)
    check(db)
  }
}

export function removeRoutineSchema(db: ReturnType<typeof openDatabase>) {
  db.exec('DROP TRIGGER routine_run_follows_turn; DROP INDEX turns_priority_queue; DROP TABLE routine_runs; DROP TABLE routines;')
}

export function removeModelRoutingSchema(db: ReturnType<typeof openDatabase>) {
  db.exec(`
    DROP TABLE model_arm_feedback;
    DROP TABLE model_arm_attempts;
    DROP TABLE model_arm_stats;
    DROP TABLE model_capabilities;
    ALTER TABLE turn_inputs DROP COLUMN complexity_score;
    ALTER TABLE turn_inputs DROP COLUMN task_bucket;
    ALTER TABLE turn_inputs DROP COLUMN pinned_thought_level;
    ALTER TABLE turn_inputs DROP COLUMN pinned_model;
    ALTER TABLE turn_inputs DROP COLUMN routing_mode;
    UPDATE kv_state SET value = json_remove(value, '$.routingMode') WHERE key = 'primary.config';
  `)
}

export function removeRouterSchema(db: ReturnType<typeof openDatabase>) {
  removeModelRoutingSchema(db)
  db.exec('DROP TABLE router_decisions; ALTER TABLE turn_inputs DROP COLUMN allow_workbench_tools; ALTER TABLE turn_inputs DROP COLUMN allow_desktop;')
}

export function removeContextSchema(db: ReturnType<typeof openDatabase>) {
  removeMemoryItemsSchema(db)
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
  removeRouterSchema(db)
  db.exec(`
    DROP TABLE memory_distillation;
    DROP TABLE memory_items;
    DELETE FROM kv_state WHERE key = 'memory_items_start_revision';
  `)
}
