import type { DatabaseSync } from 'node:sqlite'

export const chatFastRadarVersion = 44

export function chatFastRadarSchemaAvailable(db: DatabaseSync): boolean {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= chatFastRadarVersion
    || Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'chat_fast_radar_jobs'").get())
}

export function chatFastRadarSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_fast_radar_jobs (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      seq_start INTEGER NOT NULL CHECK (seq_start >= 0),
      seq_end INTEGER NOT NULL CHECK (seq_end > seq_start),
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'running', 'completed', 'superseded', 'failed')),
      retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
      lease_token TEXT,
      lease_until_ms INTEGER,
      next_attempt_at_ms INTEGER NOT NULL DEFAULT 0,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    ) STRICT;

    CREATE UNIQUE INDEX IF NOT EXISTS chat_fast_radar_jobs_active_unique
      ON chat_fast_radar_jobs(session_id, seq_start, seq_end)
      WHERE status IN ('pending', 'running');

    CREATE INDEX IF NOT EXISTS chat_fast_radar_jobs_ready
      ON chat_fast_radar_jobs(status, next_attempt_at_ms, created_at_ms, id)
      WHERE status IN ('pending', 'running');

    CREATE INDEX IF NOT EXISTS chat_fast_radar_jobs_session_seq
      ON chat_fast_radar_jobs(session_id, seq_end)
      WHERE status IN ('pending', 'running');

    PRAGMA user_version = ${chatFastRadarVersion};
  `)
}
