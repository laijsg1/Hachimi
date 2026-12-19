import { expect } from 'vitest'
import { openDatabase } from '../../src/db/database.ts'
import { latestVersion } from '../../src/db/migrations.ts'

export function expectLatestSchema(db: ReturnType<typeof openDatabase>) {
  expect(latestVersion).toBe(51)
  expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 51 })
  for (const [table, columns] of Object.entries({
    turns: ['steps_json'], messages: ['steps_json'], steer_queue: ['source_message_id'],
    ambient_alerts: [
      'source_grant_id', 'source_object_version', 'message_id',
      'urgency', 'item_order', 'title', 'summary', 'sender', 'subject', 'received_at_ms', 'source_label',
    ],
    ambient_alert_themes: [
      'source_grant_id', 'theme_key', 'theme_label', 'occurrence_count',
      'seen_object_ids_json', 'first_seen_at_ms', 'last_seen_at_ms', 'last_alerted_at_ms',
    ],
    pairing_codes: ['remaining_uses'],
    memory_items: ['bucket', 'handle', 'scope', 'tier'], memory_events: ['revision', 'tool_call_id', 'min_created_revision'],
    forgotten_memory_guards: ['id', 'head_item_id', 'bucket', 'category', 'redacted_guard_text', 'content_digest', 'forget_revision', 'created_at_ms', 'cleared_at_ms'],
    memory_review_jobs: ['lease_token'], memory_review_watermarks: ['reviewed_through_seq', 'dreamed_through_seq', 'radar_dreamed_through_seq', 'last_radar_dreamed_at_ms'],
    session_bindings: ['committed_privacy_revision', 'memory_reseed_pending', 'auto_compacted_at_ms', 'auto_compact_epoch', 'auto_compact_failures', 'auto_compact_failed_at_ms'],
    watch_items: ['origin', 'guard_checked_forget_revision', 'forgotten_at_ms', 'first_poll_policy', 'resolved_boundary_ms'],
    ambient_notices: ['suppressed_at_ms'],
    chat_interest_candidates: ['id', 'topic_key', 'title', 'anchor', 'entity_kind', 'entity_id', 'public_search_query', 'evidence_message_ids_json', 'episode_keys_json', 'first_evidence_at_ms', 'last_evidence_at_ms', 'expires_at_ms', 'guard_checked_forget_revision', 'status', 'updated_at_ms', 'merged_topic_hashes_json', 'linked_observation_id'],
    memory_observations: ['id', 'origin', 'kind', 'bucket', 'draft_fact', 'scope_note', 'source_message_ids_json', 'session_ids_json', 'episode_keys_json', 'session_id', 'status', 'promoted_item_id', 'guard_checked_forget_revision', 'created_at_ms', 'updated_at_ms', 'expires_at_ms'],
    chat_radar_suppressions: ['id', 'kind', 'fingerprint', 'entity_key', 'title_hint', 'created_at_ms'],
    chat_fast_radar_jobs: ['id', 'session_id', 'seq_start', 'seq_end', 'status', 'retry_count', 'lease_token', 'lease_until_ms', 'next_attempt_at_ms', 'created_at_ms', 'updated_at_ms'],
    watch_links: ['from_watch_id', 'to_watch_id', 'from_grant_id', 'from_grant_generation', 'to_grant_id', 'to_grant_generation', 'reason', 'created_at_ms'],
    router_ambient_exposures: ['home_scope', 'watch_id', 'grant_id', 'grant_generation', 'permission_digest', 'exposed_turn_id', 'exposed_at_ms'],
    task_thread_supervisor_jobs: ['evidence_ids_json'],
    task_thread_items: ['id', 'session_id', 'turn_id', 'generation', 'seq', 'kind', 'title', 'detail', 'created_at_ms'],
    message_item_quotes: ['message_id', 'session_id', 'item_id', 'created_at_ms'],
  })) {
    const names = db.prepare('SELECT name FROM pragma_table_xinfo(?)').all(table).map(row => row.name)
    expect(names).toEqual(expect.arrayContaining(columns))
  }
  expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
}

export function checkLatestReopen(path: string, check: (db: ReturnType<typeof openDatabase>) => void) {
  for (let open = 0; open < 2; open++) {
    using db = openDatabase(path)
    expectLatestSchema(db)
    check(db)
  }
}

export function removeRoutineSchema(db: ReturnType<typeof openDatabase>) {
  db.exec('DROP TRIGGER routine_run_follows_turn; DROP INDEX turns_priority_queue; DROP TABLE routine_runs; DROP TABLE routines;')
}

export function removeAmbientSchema(db: ReturnType<typeof openDatabase>) {
  if (db.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name='steps_json'").get()) {
    db.exec('DROP INDEX IF EXISTS steer_consumed_source; ALTER TABLE messages DROP COLUMN steps_json; ALTER TABLE turns DROP COLUMN steps_json; ALTER TABLE steer_queue DROP COLUMN source_message_id')
  }
  if (db.prepare("SELECT 1 FROM pragma_table_info('turn_inputs') WHERE name='operation_kind'").get()) {
    db.exec('ALTER TABLE turn_inputs DROP COLUMN operation_kind')
  }
  if (db.prepare("SELECT 1 FROM pragma_table_info('attachments') WHERE name='report_scope'").get()) {
    db.exec('ALTER TABLE attachments DROP COLUMN report_scope')
  }
  db.exec(`DROP TABLE IF EXISTS forgotten_memory_guards; DROP TABLE IF EXISTS forgotten_memory_content; DROP VIEW IF EXISTS forgotten_memory_sources; DROP TABLE IF EXISTS memory_item_sources; DROP TABLE IF EXISTS stateless_router_prompts; DROP TABLE IF EXISTS memory_events; DROP TABLE IF EXISTS memory_review_jobs; DROP TABLE IF EXISTS memory_review_watermarks;
    DROP TRIGGER IF EXISTS memory_item_allocate_handle; DROP INDEX IF EXISTS memory_items_handle; DROP INDEX IF EXISTS memory_items_tier_active;
    DELETE FROM kv_state WHERE key IN ('memory_handle_seq_user','memory_handle_seq_memory');`)
  if (db.prepare("SELECT 1 FROM pragma_table_xinfo('memory_items') WHERE name='tier'").get()) {
    db.exec('ALTER TABLE memory_items DROP COLUMN tier')
  }
  if (db.prepare("SELECT 1 FROM pragma_table_xinfo('memory_items') WHERE name='bucket'").get()) {
    db.exec('ALTER TABLE memory_items DROP COLUMN handle; ALTER TABLE memory_items DROP COLUMN scope; ALTER TABLE memory_items DROP COLUMN bucket')
  }
  const scopedUsage = db.prepare("SELECT 1 FROM pragma_table_info('usage_calls') WHERE name='home_scope'").get()
  if (scopedUsage) db.exec('DROP INDEX IF EXISTS sc_physical_call; ALTER TABLE usage_calls DROP COLUMN home_scope')
  const steerKind = db.prepare("SELECT 1 FROM pragma_table_info('steer_queue') WHERE name='kind'").get()
  if (steerKind) db.exec('ALTER TABLE steer_queue DROP COLUMN kind')
  const dispatchChain = db.prepare("SELECT 1 FROM pragma_table_info('worker_dispatches') WHERE name='target_chain_id'").get()
  if (dispatchChain) db.exec('ALTER TABLE worker_dispatches DROP COLUMN target_chain_id')
  const pushLocale = db.prepare("SELECT 1 FROM pragma_table_info('push_tokens') WHERE name='locale'").get()
  if (pushLocale) db.exec('ALTER TABLE push_tokens DROP COLUMN locale')
  db.exec(`
    DROP TABLE IF EXISTS task_thread_permission_notices;
    DROP TABLE IF EXISTS task_thread_router_forwards;
    DROP TABLE IF EXISTS task_thread_auto_replies;
    DROP TABLE IF EXISTS task_thread_checkins;
    DROP TABLE IF EXISTS task_thread_supervisor_jobs;
    DROP TABLE IF EXISTS desktop_takeover_waits;
    DROP TABLE IF EXISTS task_thread_compactions;
    DROP TABLE IF EXISTS worker_handbacks;
    DROP TABLE IF EXISTS session_deliveries;
    DROP INDEX IF EXISTS sc_physical_call;
    DROP TABLE IF EXISTS router_ambient_exposures;
    DROP TABLE IF EXISTS session_bindings;
    DROP TABLE IF EXISTS task_chain_turns;
    DROP TABLE IF EXISTS command_waits;
    DROP TABLE IF EXISTS task_chains;
    DROP TABLE IF EXISTS router_sessions;
    DROP TABLE IF EXISTS router_batch_members;
    DROP TABLE IF EXISTS router_batches;
    DROP TABLE IF EXISTS router_checks;
    DROP TRIGGER IF EXISTS task_threads_message;
    DROP TRIGGER IF EXISTS task_threads_turn;
    DROP TRIGGER IF EXISTS task_threads_permission_insert;
    DROP TRIGGER IF EXISTS task_threads_permission_update;
    DROP TABLE IF EXISTS message_item_quotes;
    DROP TABLE IF EXISTS task_thread_items;
    DROP TABLE IF EXISTS task_threads;
    DROP TRIGGER IF EXISTS trg_memory_observations_on_message_delete;
    DROP TABLE IF EXISTS chat_fast_radar_jobs;
    DROP TABLE IF EXISTS chat_interest_candidates;
    DROP TABLE IF EXISTS memory_observations;
    DROP TABLE IF EXISTS chat_radar_suppressions;
    DROP TABLE IF EXISTS watch_links;
    DROP TABLE IF EXISTS watch_sources;
    DROP TABLE IF EXISTS ambient_alert_themes;
    DROP TABLE IF EXISTS ambient_alerts;
    DROP TABLE ambient_notices;
    DROP TABLE ambient_spill;
    DROP TABLE watch_items;
    DROP TABLE ambient_source_grants;
    ALTER TABLE delivery_outbox RENAME TO delivery_outbox_v13;
    CREATE TABLE delivery_outbox (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('permission','scheduled_reminder','done','heartbeat')),
      session_id TEXT NOT NULL REFERENCES sessions(id), dedupe_key TEXT NOT NULL, payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','delivered','skipped','failed','unknown')),
      attempts INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL, delivered_at_ms INTEGER,
      next_attempt_at_ms INTEGER NOT NULL, outcome TEXT, token_receipts TEXT NOT NULL DEFAULT '{}',
      UNIQUE(kind, dedupe_key)
    ) STRICT;
    INSERT INTO delivery_outbox SELECT * FROM delivery_outbox_v13;
    DROP TABLE delivery_outbox_v13;
    CREATE INDEX delivery_outbox_ready ON delivery_outbox(next_attempt_at_ms) WHERE status = 'pending';
  `)
}

export function removeModelRoutingSchema(db: ReturnType<typeof openDatabase>) {
  db.exec('DROP TABLE usage_calls; DROP TABLE usage_attempts;')
  removeAmbientSchema(db)
  db.exec(`
    DROP TABLE model_arm_feedback;
    DROP TABLE model_arm_attempts;
    DROP TABLE model_arm_stats;
    DROP TABLE IF EXISTS model_arm_stats_v16;
    DROP TABLE model_capabilities;
    ALTER TABLE turn_inputs DROP COLUMN complexity_score;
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
