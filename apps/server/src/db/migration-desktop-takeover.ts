import type { DatabaseSync } from 'node:sqlite'

export const desktopTakeoverVersion = 25

export function desktopTakeoverSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE desktop_takeover_waits (
      id TEXT PRIMARY KEY,
      scope_id TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      chain_id TEXT NOT NULL REFERENCES task_chains(id),
      turn_id TEXT NOT NULL REFERENCES turns(id),
      user_message_id TEXT NOT NULL REFERENCES messages(id),
      reason TEXT NOT NULL CHECK (reason IN ('login_required','human_verification','mfa_or_hardware_key','manual_interaction')),
      summary TEXT,
      daemon_instance_id TEXT NOT NULL,
      browser_epoch INTEGER NOT NULL,
      scope_incarnation INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('waiting','resumed','superseded','cancelled','expired')),
      resumed_turn_id TEXT REFERENCES turns(id),
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX desktop_takeover_waits_active_scope ON desktop_takeover_waits(scope_id) WHERE status = 'waiting';
    CREATE INDEX desktop_takeover_waits_active_chain ON desktop_takeover_waits(chain_id) WHERE status = 'waiting';
    CREATE UNIQUE INDEX desktop_takeover_waits_resumed_turn ON desktop_takeover_waits(resumed_turn_id) WHERE resumed_turn_id IS NOT NULL;
    PRAGMA user_version = ${desktopTakeoverVersion};
  `)
}
