import type { DatabaseSync } from 'node:sqlite'

export const memoryReseedVersion = 31

export function memoryReseedSchema(db: DatabaseSync) {
  db.exec(`
    ALTER TABLE session_bindings ADD COLUMN memory_reseed_pending INTEGER NOT NULL DEFAULT 0
      CHECK (memory_reseed_pending IN (0, 1));
    UPDATE session_bindings SET memory_reseed_pending = 1
      WHERE chain_id IS NOT NULL AND auto_compacted_at_ms >= last_model_call_ms;
    PRAGMA user_version = 31;
  `)
}
