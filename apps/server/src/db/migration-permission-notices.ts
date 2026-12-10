import type { DatabaseSync } from 'node:sqlite'

export const permissionNoticesVersion = 35

export function permissionNoticesSchemaAvailable(db: DatabaseSync) {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= permissionNoticesVersion
}

export function permissionNoticesSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_thread_permission_notices (
      message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      permission_id TEXT NOT NULL UNIQUE REFERENCES permission_requests(id) ON DELETE CASCADE,
      primary_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      thread_session_id TEXT NOT NULL REFERENCES task_threads(session_id) ON DELETE CASCADE,
      thread_title TEXT NOT NULL,
      repo_name TEXT,
      branch_label TEXT,
      summary TEXT NOT NULL,
      viewed_at_ms INTEGER,
      created_at_ms INTEGER NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_thread_perm_notices_open
      ON task_thread_permission_notices(thread_session_id, created_at_ms DESC);

    CREATE INDEX IF NOT EXISTS idx_thread_perm_notices_primary
      ON task_thread_permission_notices(primary_session_id, created_at_ms DESC);

    PRAGMA user_version = ${permissionNoticesVersion};
  `)
}
