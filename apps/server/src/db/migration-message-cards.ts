import type { DatabaseSync } from 'node:sqlite'

export const messageCardsVersion = 37

export function messageCardsSchemaAvailable(db: DatabaseSync) {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= messageCardsVersion
}

export function messageCardsSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS message_cards (
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      card_id TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      target_thread_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      card_order INTEGER NOT NULL CHECK (card_order >= 0),
      spec_json TEXT NOT NULL,
      status TEXT CHECK (status IS NULL OR status IN ('open', 'submitted', 'stale')),
      revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
      response_json TEXT,
      response_client_id TEXT,
      response_message_id TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (message_id, card_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS message_cards_open_session
      ON message_cards(status, session_id) WHERE status = 'open';
    CREATE INDEX IF NOT EXISTS message_cards_target_thread
      ON message_cards(target_thread_session_id, status) WHERE target_thread_session_id IS NOT NULL;
    PRAGMA user_version = ${messageCardsVersion};
  `)
}
