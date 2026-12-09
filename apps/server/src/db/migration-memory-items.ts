import type { DatabaseSync } from 'node:sqlite'
import { memoryDocSchema } from '@hachimi/protocol'
import { importLegacyMemory, memoryRevision } from './memory-items.ts'
import { saveState } from './runtime-state.ts'

export function memoryItemsSchema(db: DatabaseSync, activeLimit: number) {
  db.exec(`
    CREATE TABLE memory_items (
      id TEXT PRIMARY KEY,
      category TEXT NOT NULL CHECK (category IN ('response_style','user_profile','preference','ongoing_fact')),
      fact_key TEXT NOT NULL,
      content TEXT NOT NULL CHECK (length(content) BETWEEN 1 AND 500),
      status TEXT NOT NULL CHECK (status IN ('active','superseded','forgotten')),
      source_user_message_id TEXT REFERENCES messages(id),
      superseded_by_id TEXT REFERENCES memory_items(id),
      created_revision INTEGER NOT NULL CHECK (created_revision > 0),
      retired_revision INTEGER,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      CHECK ((status = 'active' AND retired_revision IS NULL)
        OR (status <> 'active' AND retired_revision > created_revision AND retired_revision IS NOT NULL))
    ) STRICT;
    CREATE UNIQUE INDEX memory_items_active_key ON memory_items(category, fact_key) WHERE status = 'active';
    CREATE INDEX memory_items_snapshot ON memory_items(created_revision, retired_revision);
    CREATE TABLE memory_distillation (
      id INTEGER PRIMARY KEY,
      source_user_message_id TEXT NOT NULL UNIQUE REFERENCES messages(id),
      processed INTEGER NOT NULL DEFAULT 0 CHECK (processed IN (0, 1))
    ) STRICT;
    CREATE INDEX memory_distillation_pending ON memory_distillation(id) WHERE processed = 0;
  `)
  const revision = memoryRevision(db)
  saveState(db, 'memory_revision', String(revision))
  saveState(db, 'memory_items_start_revision', String(revision))
  const docs = db.prepare(`
    SELECT key, content, revision, updated_at_ms AS updatedAtMs FROM memory_docs
  `).all().map((row) => memoryDocSchema.parse(row))
  importLegacyMemory(db, docs, revision, activeLimit)
  db.exec('PRAGMA user_version = 10;')
}
