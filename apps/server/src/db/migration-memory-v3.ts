import type { DatabaseSync } from 'node:sqlite'

export const memoryV3Version = 40

export function hasMemoryV3(db: DatabaseSync) {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= memoryV3Version
}

export function memoryV3Schema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS forgotten_memory_guards (
      id TEXT PRIMARY KEY,
      head_item_id TEXT NOT NULL REFERENCES memory_items(id) ON DELETE CASCADE,
      bucket TEXT NOT NULL CHECK (bucket IN ('user', 'memory')),
      category TEXT NOT NULL CHECK (category IN ('user_profile', 'preference', 'response_style', 'ongoing_fact')),
      redacted_guard_text TEXT NOT NULL CHECK (length(redacted_guard_text) BETWEEN 1 AND 500),
      content_digest TEXT NOT NULL,
      forget_revision INTEGER NOT NULL CHECK (forget_revision > 0),
      created_at_ms INTEGER NOT NULL,
      cleared_at_ms INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS forgotten_memory_guards_active
      ON forgotten_memory_guards(bucket, forget_revision DESC) WHERE cleared_at_ms IS NULL;
    CREATE INDEX IF NOT EXISTS forgotten_memory_guards_digest
      ON forgotten_memory_guards(content_digest) WHERE cleared_at_ms IS NULL;
    CREATE INDEX IF NOT EXISTS forgotten_memory_guards_head
      ON forgotten_memory_guards(head_item_id);
    PRAGMA user_version = ${memoryV3Version};
  `)
}
