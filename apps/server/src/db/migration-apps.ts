import type { DatabaseSync } from 'node:sqlite'

export function appsSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE oauth_transactions (
      state TEXT PRIMARY KEY,
      verifier_record_version INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('mcp', 'composio')),
      target_id TEXT NOT NULL,
      issuer TEXT NOT NULL,
      resource TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms = created_at_ms + 300000),
      consumed_at_ms INTEGER,
      metadata TEXT NOT NULL CHECK (json_valid(metadata))
    ) STRICT;
    CREATE INDEX oauth_transactions_expiry ON oauth_transactions(expires_at_ms);
    CREATE TABLE app_connectors (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('mcp', 'composio')),
      data TEXT NOT NULL CHECK (json_valid(data))
    ) STRICT;
    PRAGMA user_version = 5;
  `)
}
