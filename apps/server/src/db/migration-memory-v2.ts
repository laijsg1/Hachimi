import { memoryContentDigest } from './memory-forget-chain.ts'
import type { DatabaseSync } from 'node:sqlite'

export const memoryV2Version = 34

export function memoryV2Schema(db: DatabaseSync) {
  const column = db.prepare('SELECT 1 FROM pragma_table_xinfo(?) WHERE name=?')
  if (!column.get('memory_items', 'bucket')) db.exec(`ALTER TABLE memory_items ADD COLUMN bucket TEXT GENERATED ALWAYS AS
    (CASE WHEN category='ongoing_fact' THEN 'memory' ELSE 'user' END) VIRTUAL`)
  if (!column.get('memory_items', 'handle')) db.exec('ALTER TABLE memory_items ADD COLUMN handle TEXT')
  if (!column.get('memory_items', 'scope')) db.exec('ALTER TABLE memory_items ADD COLUMN scope TEXT')
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS memory_items_handle ON memory_items(handle) WHERE handle IS NOT NULL')
  for (const bucket of ['user', 'memory']) {
    const key = 'memory_handle_seq_' + bucket
    const high = db.prepare(`SELECT max(coalesce(max(CAST(substr(handle,2) AS INTEGER)),0),
      coalesce((SELECT CAST(value AS INTEGER) FROM kv_state WHERE key=?),0)) AS seq FROM memory_items WHERE bucket=?`).get(key, bucket)!
    const sequence = Number(high.seq)
    const assigned = db.prepare(`WITH missing AS (
        SELECT id,row_number() OVER (ORDER BY created_revision,id) AS n FROM memory_items
        WHERE bucket=? AND status='active' AND handle IS NULL
      ) UPDATE memory_items SET handle=? || (CAST(? AS INTEGER) + missing.n) FROM missing WHERE memory_items.id=missing.id`)
      .run(bucket, bucket[0]!, sequence)
    db.prepare('INSERT INTO kv_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, String(sequence + Number(assigned.changes)))
  }
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS memory_item_allocate_handle AFTER INSERT ON memory_items
      WHEN NEW.status='active' BEGIN
      INSERT INTO kv_state(key,value) VALUES ('memory_handle_seq_' || NEW.bucket,
        coalesce(CAST(substr(NEW.handle,2) AS INTEGER),1))
        ON CONFLICT(key) DO UPDATE SET value=CASE WHEN NEW.handle IS NULL THEN CAST(value AS INTEGER)+1
          ELSE max(CAST(value AS INTEGER),CAST(excluded.value AS INTEGER)) END;
      UPDATE memory_items SET handle=substr(NEW.bucket,1,1) ||
        (SELECT value FROM kv_state WHERE key='memory_handle_seq_' || NEW.bucket) WHERE NEW.handle IS NULL AND id=NEW.id;
    END;
    CREATE TABLE IF NOT EXISTS memory_events (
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
    CREATE INDEX IF NOT EXISTS memory_events_revision ON memory_events(revision);
    CREATE INDEX IF NOT EXISTS memory_events_added_item ON memory_events(item_id) WHERE op='add';
    CREATE INDEX IF NOT EXISTS memory_events_successor ON memory_events(successor_id) WHERE successor_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS memory_events_forget_rev ON memory_events(revision) WHERE op = 'forget';
    CREATE UNIQUE INDEX IF NOT EXISTS memory_events_tool_idempotency
      ON memory_events(author_turn_id, tool_call_id) WHERE tool_call_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS memory_review_watermarks (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      reviewed_through_seq INTEGER NOT NULL DEFAULT 0 CHECK (reviewed_through_seq >= 0),
      dreamed_through_seq INTEGER NOT NULL DEFAULT 0 CHECK (dreamed_through_seq >= 0),
      last_reviewed_at_ms INTEGER NOT NULL DEFAULT 0,
      last_dreamed_at_ms INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS memory_review_jobs (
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
    CREATE UNIQUE INDEX IF NOT EXISTS memory_review_jobs_open
      ON memory_review_jobs(session_id) WHERE status IN ('pending', 'running');
    CREATE INDEX IF NOT EXISTS memory_review_jobs_pending ON memory_review_jobs(status, lease_until_ms, id);
    WITH watermarks AS (
      SELECT s.id, coalesce(min(CASE WHEN q.processed=0 THEN m.seq-1 END), max(m.seq), 0) AS seq
      FROM sessions s LEFT JOIN messages m ON m.session_id=s.id
      LEFT JOIN memory_distillation q ON q.source_user_message_id=m.id GROUP BY s.id
    ) INSERT OR IGNORE INTO memory_review_watermarks(session_id, reviewed_through_seq, dreamed_through_seq)
      SELECT id,seq,seq FROM watermarks;
  `)
  if (!column.get('session_bindings', 'committed_privacy_revision')) db.exec(`
    ALTER TABLE session_bindings ADD COLUMN committed_privacy_revision INTEGER NOT NULL DEFAULT 0;
    UPDATE session_bindings SET memory_reseed_pending=1 WHERE status='ready';
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_item_sources (
      item_id TEXT NOT NULL REFERENCES memory_items(id) ON DELETE CASCADE,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      PRIMARY KEY (item_id,message_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS memory_sources_message ON memory_item_sources(message_id,item_id);
    INSERT OR IGNORE INTO memory_item_sources SELECT id,source_user_message_id FROM memory_items WHERE source_user_message_id IS NOT NULL;
    INSERT OR IGNORE INTO memory_item_sources
      SELECT coalesce(e.successor_id,e.item_id),b.message_id FROM memory_events e
      JOIN router_batch_members b ON b.leader_id=e.author_turn_id WHERE e.author_kind='router' AND e.op IN ('add','replace');
    CREATE VIEW IF NOT EXISTS forgotten_memory_sources AS
      SELECT DISTINCT s.message_id FROM memory_item_sources s JOIN memory_items i ON i.id=s.item_id WHERE i.status='forgotten';
    CREATE TABLE IF NOT EXISTS stateless_router_prompts (
      turn_id TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,
      generation INTEGER NOT NULL, run_epoch TEXT NOT NULL, privacy INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS forgotten_memory_content (digest TEXT PRIMARY KEY) STRICT;
  `)
  const family = `WITH RECURSIVE forgotten(id) AS (
      SELECT id FROM memory_items WHERE status='forgotten'
      UNION SELECT m.id FROM memory_items m JOIN forgotten f ON m.superseded_by_id=f.id
    )`
  const suppress = db.prepare('INSERT OR IGNORE INTO forgotten_memory_content(digest) VALUES(?)')
  for (const row of db.prepare(family + " SELECT DISTINCT content FROM memory_items WHERE id IN forgotten AND content<>'[forgotten]'").iterate()) {
    suppress.run(memoryContentDigest(String(row.content)))
  }
  db.exec(family + ` UPDATE memory_items SET status='forgotten',content='[forgotten]' WHERE id IN forgotten;
    PRAGMA user_version = ${memoryV2Version};
  `)
}
