import type { DatabaseSync } from 'node:sqlite'

export const memoryV2Version = 32

export function memoryV2Schema(db: DatabaseSync) {
  db.exec(`
    ALTER TABLE memory_items ADD COLUMN bucket TEXT GENERATED ALWAYS AS
      (CASE WHEN category = 'ongoing_fact' THEN 'memory' ELSE 'user' END) VIRTUAL;
    ALTER TABLE memory_items ADD COLUMN handle TEXT;
    ALTER TABLE memory_items ADD COLUMN scope TEXT;
    CREATE UNIQUE INDEX memory_items_handle ON memory_items(handle) WHERE handle IS NOT NULL;
    WITH ranked AS (
      SELECT id, substr(bucket,1,1) || row_number() OVER (PARTITION BY bucket ORDER BY created_revision,id) AS handle
      FROM memory_items WHERE status='active'
    ) UPDATE memory_items SET handle=ranked.handle FROM ranked WHERE memory_items.id=ranked.id;
    WITH buckets(name) AS (VALUES ('user'),('memory'))
    INSERT INTO kv_state(key,value) SELECT 'memory_handle_seq_' || name,
      (SELECT count(*) FROM memory_items WHERE bucket=name AND handle IS NOT NULL) FROM buckets;
    CREATE TRIGGER memory_item_allocate_handle AFTER INSERT ON memory_items
      WHEN NEW.status='active' BEGIN
      INSERT INTO kv_state(key,value) VALUES ('memory_handle_seq_' || NEW.bucket,
        coalesce(CAST(substr(NEW.handle,2) AS INTEGER),1))
        ON CONFLICT(key) DO UPDATE SET value=CASE WHEN NEW.handle IS NULL THEN CAST(value AS INTEGER)+1
          ELSE max(CAST(value AS INTEGER),CAST(excluded.value AS INTEGER)) END;
      UPDATE memory_items SET handle=substr(NEW.bucket,1,1) ||
        (SELECT value FROM kv_state WHERE key='memory_handle_seq_' || NEW.bucket) WHERE NEW.handle IS NULL AND id=NEW.id;
    END;
    CREATE TABLE memory_events (
      id INTEGER PRIMARY KEY,
      revision INTEGER NOT NULL CHECK (revision > 0),
      op TEXT NOT NULL CHECK (op IN ('add', 'replace', 'retire', 'forget')),
      item_id TEXT NOT NULL REFERENCES memory_items(id),
      successor_id TEXT REFERENCES memory_items(id),
      bucket TEXT NOT NULL CHECK (bucket IN ('user', 'memory')),
      author_kind TEXT NOT NULL CHECK (author_kind IN ('router', 'thread', 'reviewer', 'dream', 'user_ui', 'migration')),
      author_scope TEXT,
      author_delivery_id INTEGER,
      author_turn_id TEXT,
      tool_call_id TEXT,
      min_created_revision INTEGER,
      session_id TEXT,
      created_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX memory_events_revision ON memory_events(revision);
    CREATE INDEX memory_events_added_item ON memory_events(item_id) WHERE op='add';
    CREATE INDEX memory_events_successor ON memory_events(successor_id) WHERE successor_id IS NOT NULL;
    CREATE INDEX memory_events_forget_rev ON memory_events(revision) WHERE op = 'forget';
    CREATE UNIQUE INDEX memory_events_tool_idempotency
      ON memory_events(author_turn_id, tool_call_id) WHERE tool_call_id IS NOT NULL;
    CREATE TABLE memory_review_watermarks (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      reviewed_through_seq INTEGER NOT NULL DEFAULT 0 CHECK (reviewed_through_seq >= 0),
      dreamed_through_seq INTEGER NOT NULL DEFAULT 0 CHECK (dreamed_through_seq >= 0),
      last_reviewed_at_ms INTEGER NOT NULL DEFAULT 0,
      last_dreamed_at_ms INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE memory_review_jobs (
      id INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      from_seq INTEGER NOT NULL CHECK (from_seq >= 0),
      to_seq INTEGER NOT NULL CHECK (to_seq > from_seq),
      trigger_reason TEXT NOT NULL CHECK (trigger_reason IN ('turns', 'idle', 'compact', 'consolidate')),
      status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'skipped')),
      lease_token INTEGER NOT NULL DEFAULT 0,
      lease_until_ms INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      invalid_replies INTEGER NOT NULL DEFAULT 0,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX memory_review_jobs_open
      ON memory_review_jobs(session_id) WHERE status IN ('pending', 'running');
    CREATE INDEX memory_review_jobs_pending ON memory_review_jobs(status, lease_until_ms, id);
    WITH watermarks AS (
      SELECT s.id, coalesce(min(CASE WHEN q.processed=0 THEN m.seq-1 END), max(m.seq), 0) AS seq
      FROM sessions s LEFT JOIN messages m ON m.session_id=s.id
      LEFT JOIN memory_distillation q ON q.source_user_message_id=m.id GROUP BY s.id
    ) INSERT INTO memory_review_watermarks(session_id, reviewed_through_seq, dreamed_through_seq)
      SELECT id,seq,seq FROM watermarks;
    ALTER TABLE session_bindings ADD COLUMN committed_privacy_revision INTEGER NOT NULL DEFAULT 0;
    UPDATE session_bindings SET memory_reseed_pending=1 WHERE status='ready';
    PRAGMA user_version = 32;
  `)
}
