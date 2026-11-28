import type { DatabaseSync } from 'node:sqlite'

export const schemaVersion = 11

export function routerSchema(db: DatabaseSync) {
  db.exec(`
    ALTER TABLE turn_inputs ADD COLUMN allow_workbench_tools INTEGER NOT NULL DEFAULT 0 CHECK (allow_workbench_tools IN (0, 1));
    ALTER TABLE turn_inputs ADD COLUMN allow_desktop INTEGER NOT NULL DEFAULT 0 CHECK (allow_desktop IN (0, 1));
    UPDATE turn_inputs SET allow_desktop = desktop WHERE desktop = 1;
    CREATE TABLE router_decisions (
      router_turn_id TEXT PRIMARY KEY REFERENCES turns(id),
      origin_user_message_id TEXT NOT NULL UNIQUE REFERENCES messages(id),
      phase TEXT NOT NULL DEFAULT 'pending' CHECK (phase IN ('pending','committed','failed')),
      committed_action TEXT CHECK (committed_action IN (
        'direct_reply','dispatch_worker','stop_worker','steer_worker','ask_clarification','fallback_dispatch'
      )),
      target_turn_id TEXT REFERENCES turns(id),
      target_generation INTEGER,
      allow_fallback_dispatch INTEGER NOT NULL CHECK (allow_fallback_dispatch IN (0, 1)),
      action_result_json TEXT,
      updated_at_ms INTEGER NOT NULL
    ) STRICT;
    PRAGMA user_version = ${schemaVersion};
  `)
}
