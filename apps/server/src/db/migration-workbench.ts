import type { DatabaseSync } from 'node:sqlite'

export function workbenchSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE turns_v3 (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
      user_message_id TEXT NOT NULL REFERENCES messages(id) DEFERRABLE INITIALLY DEFERRED,
      execution_status TEXT NOT NULL CHECK (execution_status IN (
        'queued','running','cancelling','completed','cancelled','failed','interrupted','interrupted_unknown')),
      run_epoch TEXT NOT NULL, started_at_ms INTEGER NOT NULL, ended_at_ms INTEGER, reason TEXT,
      parent_turn_id TEXT REFERENCES turns(id), dispatch_key TEXT,
      source TEXT NOT NULL DEFAULT 'user' CHECK (source IN ('user','router','worker','routine','heartbeat')),
      title TEXT NOT NULL DEFAULT '对话', generation INTEGER NOT NULL DEFAULT 1 CHECK (generation > 0),
      input_watermark_seq INTEGER NOT NULL DEFAULT 0 CHECK (input_watermark_seq >= 0),
      memory_revision INTEGER NOT NULL DEFAULT 1 CHECK (memory_revision > 0),
      queued_at_ms INTEGER NOT NULL DEFAULT 0,
      heartbeat_at_ms INTEGER,
      usage TEXT, provider_config TEXT,
      CHECK ((execution_status IN ('queued','running','cancelling') AND ended_at_ms IS NULL) OR
             (execution_status NOT IN ('queued','running','cancelling') AND ended_at_ms IS NOT NULL AND ended_at_ms >= started_at_ms))
    ) STRICT;
    INSERT INTO turns_v3 (id, session_id, user_message_id, execution_status, run_epoch, started_at_ms, ended_at_ms,
      reason, queued_at_ms, input_watermark_seq)
    SELECT t.id, t.session_id, t.user_message_id, t.execution_status, t.run_epoch, t.started_at_ms, t.ended_at_ms,
      t.reason, t.started_at_ms, coalesce((SELECT m.seq FROM messages m WHERE m.id = t.user_message_id), 0)
    FROM turns t ORDER BY t.rowid;
    DROP TABLE turns;
    ALTER TABLE turns_v3 RENAME TO turns;
    CREATE INDEX turns_session ON turns(session_id);
    CREATE UNIQUE INDEX turns_dispatch ON turns(dispatch_key) WHERE dispatch_key IS NOT NULL;
    CREATE INDEX turns_queue ON turns(session_id, source, queued_at_ms) WHERE execution_status = 'queued';
    CREATE INDEX turns_primary_active ON turns(session_id, queued_at_ms)
      WHERE execution_status IN ('queued','running','cancelling');
    CREATE INDEX turns_active ON turns(session_id, source, queued_at_ms)
      WHERE execution_status IN ('queued','running','cancelling');

    CREATE TABLE messages_v3 (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
      turn_id TEXT REFERENCES turns(id), seq INTEGER NOT NULL CHECK (seq > 0), local_id TEXT,
      role TEXT NOT NULL CHECK (role IN ('user','assistant','system')), text TEXT NOT NULL,
      attachments TEXT NOT NULL DEFAULT '[]', created_at_ms INTEGER NOT NULL,
      kind TEXT CHECK (kind IN ('scheduled_reminder','receipt','worker_result','system_notice')), payload_hash TEXT,
      UNIQUE(session_id, seq), UNIQUE(session_id, local_id)
    ) STRICT;
    INSERT INTO messages_v3 (id, session_id, turn_id, seq, local_id, role, text, attachments, created_at_ms, kind)
    SELECT id, session_id, turn_id, seq, local_id, role, text, attachments, created_at_ms, kind
    FROM messages ORDER BY rowid;
    DROP TABLE messages;
    ALTER TABLE messages_v3 RENAME TO messages;

    CREATE TABLE memory_docs (
      key TEXT PRIMARY KEY CHECK (key IN ('soul','user','memory')), content TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0), updated_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE memory_history (
      key TEXT NOT NULL REFERENCES memory_docs(key), revision INTEGER NOT NULL,
      content TEXT NOT NULL, PRIMARY KEY(key, revision)
    ) STRICT;
    CREATE TABLE attachments (
      id TEXT PRIMARY KEY, session_id TEXT REFERENCES sessions(id), message_id TEXT REFERENCES messages(id),
      turn_id TEXT REFERENCES turns(id), origin TEXT NOT NULL CHECK (origin IN ('upload','report')),
      name TEXT NOT NULL, media_type TEXT NOT NULL, byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
      width INTEGER, height INTEGER, sha256 TEXT NOT NULL, storage_path TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
      bound_at_ms INTEGER, stored INTEGER NOT NULL DEFAULT 1 CHECK (stored IN (0, 1))
    ) STRICT;
    CREATE INDEX attachment_orphans ON attachments(created_at_ms) WHERE message_id IS NULL;
    CREATE INDEX attachment_message ON attachments(message_id);
    CREATE TABLE worker_dispatches (
      dispatch_key TEXT PRIMARY KEY, router_turn_id TEXT NOT NULL REFERENCES turns(id), request_key TEXT NOT NULL,
      origin_user_message_id TEXT NOT NULL REFERENCES messages(id), worker_turn_id TEXT NOT NULL UNIQUE REFERENCES turns(id),
      title TEXT NOT NULL, instruction TEXT NOT NULL, attachment_ids TEXT NOT NULL DEFAULT '[]',
      input_watermark_seq INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, UNIQUE(router_turn_id, request_key)
    ) STRICT;
    CREATE TABLE steer_queue (
      id TEXT PRIMARY KEY, target_turn_id TEXT NOT NULL REFERENCES turns(id), expected_generation INTEGER NOT NULL,
      instruction TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','dispatching','consumed','cancelled','needs_review')),
      successor_turn_id TEXT REFERENCES turns(id), created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
      UNIQUE(target_turn_id, expected_generation)
    ) STRICT;
    CREATE TABLE operation_receipts (
      id TEXT PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES turns(id), generation INTEGER NOT NULL, tool_call_id TEXT NOT NULL,
      target_summary TEXT, status TEXT NOT NULL CHECK (status IN ('dispatched_unknown','succeeded','failed')),
      created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, UNIQUE(turn_id, generation, tool_call_id)
    ) STRICT;
    CREATE TABLE context_checkpoints (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id), watermark_seq INTEGER NOT NULL,
      summary TEXT NOT NULL, updated_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE opening_receipts (
      turn_id TEXT NOT NULL REFERENCES turns(id), generation INTEGER NOT NULL, segment_no INTEGER NOT NULL,
      message_id TEXT NOT NULL REFERENCES messages(id), PRIMARY KEY(turn_id, generation, segment_no)
    ) STRICT;
    CREATE TABLE turn_inputs (
      turn_id TEXT PRIMARY KEY REFERENCES turns(id), instruction TEXT NOT NULL, attachment_ids TEXT NOT NULL DEFAULT '[]',
      desktop INTEGER NOT NULL DEFAULT 0 CHECK (desktop IN (0, 1)), context TEXT
    ) STRICT;
    PRAGMA user_version = 3;
  `)
}
