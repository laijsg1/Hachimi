import type { DatabaseSync } from 'node:sqlite'

export const schemaVersion = 13

export function ambientSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE ambient_source_grants (
      id TEXT PRIMARY KEY,
      connector_kind TEXT NOT NULL CHECK (connector_kind IN ('composio', 'mcp')),
      account_id TEXT NOT NULL,
      connected_account_id TEXT NOT NULL,
      label TEXT NOT NULL,
      granted_read_tools TEXT NOT NULL,
      tool_versions_json TEXT NOT NULL,
      allowed_scope_json TEXT NOT NULL,
      scope_hint TEXT NOT NULL,
      grant_generation INTEGER NOT NULL CHECK (grant_generation > 0),
      cursor_json TEXT NOT NULL DEFAULT '{}',
      scope_started_at_ms INTEGER,
      interval_ms INTEGER NOT NULL CHECK (interval_ms >= 900000),
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      last_sync_at_ms INTEGER,
      last_status TEXT NOT NULL CHECK (last_status IN ('invited','ready','synced','error','paused','revoked','stale')),
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      UNIQUE(connector_kind, account_id)
    ) STRICT;

    CREATE TABLE watch_items (
      id TEXT PRIMARY KEY,
      source_grant_id TEXT NOT NULL REFERENCES ambient_source_grants(id),
      source_object_id TEXT NOT NULL,
      source_object_version TEXT NOT NULL,
      grant_generation INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('unanswered_question','pending_commitment','pain_point_watch','event_prep')),
      title TEXT NOT NULL,
      user_context_anchor TEXT NOT NULL,
      entity_kind TEXT NOT NULL CHECK (entity_kind IN ('arxiv_paper','github_repo','public_release','approved_topic')),
      entity_id TEXT NOT NULL,
      query_template TEXT NOT NULL CHECK (query_template IN ('arxiv_latest','github_latest_release','arxiv_topic_latest')),
      resolved_public_query TEXT NOT NULL,
      approval_status TEXT NOT NULL CHECK (approval_status IN ('pending_approval','approved')),
      check_interval_ms INTEGER NOT NULL CHECK (check_interval_ms >= 1800000),
      next_check_at_ms INTEGER NOT NULL,
      last_checked_at_ms INTEGER,
      last_fingerprint TEXT,
      public_snapshot_json TEXT,
      claim_token TEXT,
      claim_until_ms INTEGER,
      status TEXT NOT NULL CHECK (status IN ('watching','notified','resolved','dismissed')),
      expires_at_ms INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      UNIQUE(source_grant_id, source_object_id)
    ) STRICT;
    CREATE INDEX watch_items_due ON watch_items(next_check_at_ms)
      WHERE status IN ('watching','notified') AND approval_status = 'approved';

    CREATE TABLE ambient_spill (
      source_grant_id TEXT NOT NULL REFERENCES ambient_source_grants(id),
      source_object_id TEXT NOT NULL,
      source_object_version TEXT NOT NULL,
      grant_generation INTEGER NOT NULL,
      summary TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (source_grant_id, source_object_id)
    ) STRICT;

    CREATE TABLE ambient_notices (
      message_id TEXT PRIMARY KEY REFERENCES messages(id),
      watch_id TEXT NOT NULL REFERENCES watch_items(id),
      grant_generation INTEGER NOT NULL,
      fingerprint TEXT NOT NULL,
      UNIQUE(watch_id, grant_generation, fingerprint)
    ) STRICT;

    ALTER TABLE delivery_outbox RENAME TO delivery_outbox_v12;
    CREATE TABLE delivery_outbox (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('permission','scheduled_reminder','done','heartbeat','ambient')),
      session_id TEXT NOT NULL REFERENCES sessions(id), dedupe_key TEXT NOT NULL, payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','delivered','skipped','failed','unknown')),
      attempts INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL, delivered_at_ms INTEGER,
      next_attempt_at_ms INTEGER NOT NULL, outcome TEXT, token_receipts TEXT NOT NULL DEFAULT '{}',
      UNIQUE(kind, dedupe_key)
    ) STRICT;
    INSERT INTO delivery_outbox SELECT * FROM delivery_outbox_v12;
    DROP TABLE delivery_outbox_v12;
    CREATE INDEX delivery_outbox_ready ON delivery_outbox(next_attempt_at_ms) WHERE status = 'pending';

    PRAGMA user_version = ${schemaVersion};
  `)
}
