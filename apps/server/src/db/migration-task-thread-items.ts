import type { DatabaseSync } from 'node:sqlite'

export const taskThreadItemsVersion = 51

export function taskThreadItemsSchemaAvailable(db: DatabaseSync) {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= taskThreadItemsVersion
}

export function taskThreadItemsSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_thread_items (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
      generation INTEGER NOT NULL CHECK (generation > 0),
      seq INTEGER NOT NULL CHECK (seq > 0),
      kind TEXT NOT NULL CHECK (kind IN ('progress', 'decision', 'blocker')),
      title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 200),
      detail TEXT CHECK (detail IS NULL OR length(detail) <= 2000),
      created_at_ms INTEGER NOT NULL,
      UNIQUE(session_id, seq)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS task_thread_items_session_seq
      ON task_thread_items(session_id, seq);
    CREATE INDEX IF NOT EXISTS task_thread_items_turn
      ON task_thread_items(session_id, turn_id, seq);
    CREATE TABLE IF NOT EXISTS message_item_quotes (
      message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      item_id TEXT NOT NULL REFERENCES task_thread_items(id) ON DELETE CASCADE,
      created_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS message_item_quotes_session_item
      ON message_item_quotes(session_id, item_id);
    PRAGMA user_version = ${taskThreadItemsVersion};
  `)
}
