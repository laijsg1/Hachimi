import type { DatabaseSync } from 'node:sqlite'

export const subsessionRouterVersion = 32

export function subsessionRouterSchemaAvailable(db: DatabaseSync) {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= subsessionRouterVersion
}

export function subsessionRouterSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE router_decisions_v32 (
      router_turn_id TEXT PRIMARY KEY REFERENCES turns(id),
      origin_user_message_id TEXT NOT NULL REFERENCES messages(id),
      phase TEXT NOT NULL DEFAULT 'pending' CHECK (phase IN ('pending','committed','failed')),
      committed_action TEXT CHECK (committed_action IN (
        'direct_reply','dispatch_worker','stop_worker','steer_worker','append_worker',
        'ask_clarification','fallback_dispatch','open_task_thread','reply_task_thread'
      )),
      target_turn_id TEXT REFERENCES turns(id),
      target_generation INTEGER,
      allow_fallback_dispatch INTEGER NOT NULL CHECK (allow_fallback_dispatch IN (0, 1)),
      action_result_json TEXT,
      updated_at_ms INTEGER NOT NULL
    ) STRICT;
    INSERT INTO router_decisions_v32 SELECT * FROM router_decisions;
    DROP TABLE router_decisions;
    ALTER TABLE router_decisions_v32 RENAME TO router_decisions;
    CREATE INDEX router_decisions_origin ON router_decisions(origin_user_message_id);
    CREATE UNIQUE INDEX router_decisions_pending_origin
      ON router_decisions(origin_user_message_id) WHERE phase = 'pending';

    CREATE TABLE IF NOT EXISTS task_thread_router_forwards (
      message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES task_threads(session_id) ON DELETE CASCADE,
      primary_message_id TEXT NOT NULL REFERENCES messages(id),
      router_turn_id TEXT NOT NULL REFERENCES turns(id),
      created_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_router_forwards_session ON task_thread_router_forwards(session_id, created_at_ms DESC);

    PRAGMA user_version = ${subsessionRouterVersion};
  `)
}
