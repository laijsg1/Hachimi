import type { DatabaseSync } from 'node:sqlite'

export function brokerSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE vault_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      epoch INTEGER NOT NULL DEFAULT 1,
      backup_restore_pending INTEGER NOT NULL DEFAULT 0 CHECK (backup_restore_pending IN (0, 1))
    ) STRICT;
    INSERT INTO vault_state(id) VALUES (1);
    CREATE TABLE broker_accounts (
      id TEXT PRIMARY KEY,
      connection_id TEXT NOT NULL,
      label TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      record_id TEXT NOT NULL,
      binding_hash TEXT NOT NULL,
      credential_version INTEGER NOT NULL,
      record_version INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('connected','disconnected','reconnect_required','reverify_required'))
    ) STRICT;
    CREATE TABLE broker_approvals (
      permission_id TEXT PRIMARY KEY REFERENCES permission_requests(id),
      turn_id TEXT NOT NULL REFERENCES turns(id),
      generation INTEGER NOT NULL,
      account_id TEXT NOT NULL REFERENCES broker_accounts(id),
      tool_name TEXT NOT NULL,
      canonical_params_hash TEXT NOT NULL,
      credential_version INTEGER NOT NULL,
      grant_id TEXT NOT NULL,
      consumed_at_ms INTEGER,
      UNIQUE(turn_id, generation, account_id, tool_name, canonical_params_hash)
    ) STRICT;
    PRAGMA user_version = 4;
  `)
}
