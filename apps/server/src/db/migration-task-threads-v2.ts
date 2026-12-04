import type { DatabaseSync } from 'node:sqlite'

export const taskThreadsV2Version = 24

export function taskThreadsV2Schema(db: DatabaseSync) {
  db.exec(`
    DROP TRIGGER IF EXISTS task_threads_anchor_owner;
    DROP TRIGGER IF EXISTS task_threads_message;
    DROP TRIGGER IF EXISTS task_threads_turn;
    DROP TRIGGER IF EXISTS task_threads_permission_insert;
    DROP TRIGGER IF EXISTS task_threads_permission_update;

    CREATE TABLE task_threads_v24 (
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
      initial_turn_id TEXT REFERENCES turns(id) DEFERRABLE INITIALLY DEFERRED,
      launch_state TEXT NOT NULL DEFAULT 'started' CHECK (launch_state IN ('pending', 'started', 'cancelled')),
      initial_brief TEXT,
      routing_mode TEXT NOT NULL DEFAULT 'auto' CHECK (routing_mode IN ('auto', 'pinned')),
      pinned_model TEXT,
      pinned_thought_level TEXT,
      UNIQUE(primary_session_id, creation_key),
      CHECK ((launch_state = 'started') = (initial_turn_id IS NOT NULL)),
      CHECK ((routing_mode = 'auto' AND pinned_model IS NULL AND pinned_thought_level IS NULL)
        OR (routing_mode = 'pinned' AND pinned_model IS NOT NULL))
    ) STRICT;

    INSERT INTO task_threads_v24 (
      rowid, session_id, primary_session_id, anchor_message_id, title, cwd, branch_label, status_label, latest_preview,
      needs_title, version, last_active_at_ms, created_at_ms, updated_at_ms, creation_key, creation_digest,
      source_message_id, inherited_context, initial_turn_id
    )
    SELECT
      rowid, session_id, primary_session_id, anchor_message_id, title, cwd, branch_label, status_label, latest_preview,
      needs_title, version, last_active_at_ms, created_at_ms, updated_at_ms, creation_key, creation_digest,
      source_message_id, inherited_context, initial_turn_id
    FROM task_threads;

    DROP TABLE task_threads;
    ALTER TABLE task_threads_v24 RENAME TO task_threads;

    CREATE INDEX task_threads_recent ON task_threads(last_active_at_ms DESC);
    CREATE INDEX task_threads_owner ON task_threads(primary_session_id, last_active_at_ms DESC);
    CREATE UNIQUE INDEX sc_thread_owner ON task_threads(primary_session_id, session_id);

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

    ALTER TABLE turn_inputs ADD COLUMN operation_kind TEXT NOT NULL DEFAULT 'message' CHECK (operation_kind IN ('message', 'compact'));

    CREATE TABLE task_thread_compactions (
      session_id TEXT PRIMARY KEY REFERENCES task_threads(session_id),
      summary TEXT NOT NULL,
      watermark_seq INTEGER NOT NULL CHECK (watermark_seq >= 0),
      privacy_revision INTEGER NOT NULL CHECK (privacy_revision >= 0),
      created_at_ms INTEGER NOT NULL
    ) STRICT;

    PRAGMA user_version = ${taskThreadsV2Version};
  `)
}
