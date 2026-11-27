import type { DatabaseSync } from 'node:sqlite'

export function pairingSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE pairing_codes (
      code_hash BLOB PRIMARY KEY, label TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('owner','device')),
      expires_at_ms INTEGER NOT NULL, created_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX pairing_codes_expiry ON pairing_codes(expires_at_ms);
    CREATE TABLE device_tokens (
      id TEXT PRIMARY KEY, token_hash BLOB UNIQUE NOT NULL, name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('owner','device')), created_at_ms INTEGER NOT NULL,
      last_seen_at_ms INTEGER NOT NULL, revoked_at_ms INTEGER
    ) STRICT;
    ALTER TABLE push_tokens ADD COLUMN device_id TEXT REFERENCES device_tokens(id);
    CREATE INDEX push_tokens_device ON push_tokens(device_id);
    PRAGMA user_version = 8;
  `)
}
