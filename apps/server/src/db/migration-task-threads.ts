import type { DatabaseSync } from 'node:sqlite'

export function taskThreadsSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE messages_v14 (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
      turn_id TEXT REFERENCES turns(id), seq INTEGER NOT NULL CHECK (seq > 0), local_id TEXT,
      role TEXT NOT NULL CHECK (role IN ('user','assistant','system')), text TEXT NOT NULL,
      attachments TEXT NOT NULL DEFAULT '[]', created_at_ms INTEGER NOT NULL,
      kind TEXT CHECK (kind IN ('scheduled_reminder','receipt','worker_result','system_notice','task_thread_anchor')),
      payload_hash TEXT, reply_to_message_id TEXT REFERENCES messages(id),
      UNIQUE(session_id, seq), UNIQUE(session_id, local_id)
    ) STRICT;
    INSERT INTO messages_v14 SELECT * FROM messages ORDER BY rowid;
    DROP TABLE messages;
    ALTER TABLE messages_v14 RENAME TO messages;
    CREATE INDEX messages_reply_to ON messages(reply_to_message_id) WHERE reply_to_message_id IS NOT NULL;

    CREATE TABLE router_decisions_v14 (
      router_turn_id TEXT PRIMARY KEY REFERENCES turns(id),
      origin_user_message_id TEXT NOT NULL UNIQUE REFERENCES messages(id),
      phase TEXT NOT NULL DEFAULT 'pending' CHECK (phase IN ('pending','committed','failed')),
      committed_action TEXT CHECK (committed_action IN (
        'direct_reply','dispatch_worker','stop_worker','steer_worker','ask_clarification','fallback_dispatch','open_task_thread'
      )),
      target_turn_id TEXT REFERENCES turns(id),
      target_generation INTEGER,
      allow_fallback_dispatch INTEGER NOT NULL CHECK (allow_fallback_dispatch IN (0, 1)),
      action_result_json TEXT,
      updated_at_ms INTEGER NOT NULL
    ) STRICT;
    INSERT INTO router_decisions_v14 SELECT * FROM router_decisions;
    DROP TABLE router_decisions;
    ALTER TABLE router_decisions_v14 RENAME TO router_decisions;

    CREATE TABLE task_threads (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id),
      primary_session_id TEXT NOT NULL REFERENCES sessions(id) CHECK (primary_session_id <> session_id),
      anchor_message_id TEXT NOT NULL UNIQUE REFERENCES messages(id),
      title TEXT NOT NULL,
      cwd TEXT,
      branch_label TEXT,
      status_label TEXT,
      latest_preview TEXT,
      needs_title INTEGER NOT NULL DEFAULT 0 CHECK (needs_title IN (0, 1)),
      version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
      last_active_at_ms INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      creation_key TEXT NOT NULL,
      creation_digest TEXT NOT NULL,
      source_message_id TEXT REFERENCES messages(id),
      inherited_context TEXT,
      initial_turn_id TEXT NOT NULL REFERENCES turns(id) DEFERRABLE INITIALLY DEFERRED,
      UNIQUE(primary_session_id, creation_key)
    ) STRICT;
    CREATE INDEX task_threads_recent ON task_threads(last_active_at_ms DESC);
    CREATE INDEX task_threads_owner ON task_threads(primary_session_id, last_active_at_ms DESC);

    CREATE TRIGGER task_threads_anchor_owner BEFORE INSERT ON task_threads
      WHEN NOT EXISTS (
        SELECT 1 FROM messages WHERE id = NEW.anchor_message_id AND session_id = NEW.primary_session_id
          AND kind = 'task_thread_anchor' AND role = 'system'
      ) OR EXISTS (SELECT 1 FROM task_threads WHERE session_id = NEW.primary_session_id)
        OR (NEW.source_message_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM messages WHERE id = NEW.source_message_id AND session_id = NEW.primary_session_id
        ))
      BEGIN SELECT RAISE(ABORT, 'invalid task thread provenance'); END;

    CREATE TRIGGER task_threads_message AFTER INSERT ON messages
      WHEN NEW.role IN ('user','assistant') OR NEW.kind = 'system_notice'
      BEGIN
        UPDATE task_threads SET version = version + 1, last_active_at_ms = max(last_active_at_ms, NEW.created_at_ms),
          updated_at_ms = max(updated_at_ms, NEW.created_at_ms),
          latest_preview = CASE WHEN NEW.role <> 'user' THEN substr(NEW.text, 1, 1024) ELSE latest_preview END
        WHERE session_id = NEW.session_id;
      END;
    CREATE TRIGGER task_threads_turn AFTER UPDATE OF execution_status ON turns
      WHEN OLD.execution_status <> NEW.execution_status
      BEGIN
        UPDATE task_threads SET version = version + 1,
          updated_at_ms = max(updated_at_ms, coalesce(NEW.ended_at_ms, NEW.started_at_ms))
        WHERE session_id = NEW.session_id;
      END;
    CREATE TRIGGER task_threads_permission_insert AFTER INSERT ON permission_requests
      BEGIN
        UPDATE task_threads SET version = version + 1, updated_at_ms = max(updated_at_ms, NEW.created_at_ms)
        WHERE session_id = NEW.session_id;
      END;
    CREATE TRIGGER task_threads_permission_update AFTER UPDATE OF status ON permission_requests WHEN OLD.status <> NEW.status
      BEGIN
        UPDATE task_threads SET version = version + 1,
          updated_at_ms = max(updated_at_ms, coalesce(NEW.resolved_at_ms, NEW.created_at_ms))
        WHERE session_id = NEW.session_id;
      END;
    PRAGMA user_version = 14;
  `)
}
