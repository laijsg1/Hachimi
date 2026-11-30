import type { DatabaseSync } from 'node:sqlite'

export const ambientV3Version = 16

export function ambientV3Schema(db: DatabaseSync) {
  db.exec(`
    ALTER TABLE ambient_source_grants ADD COLUMN ingest_claim_token TEXT;
    ALTER TABLE ambient_source_grants ADD COLUMN ingest_claim_until_ms INTEGER;
    ALTER TABLE ambient_source_grants ADD COLUMN backfill_json TEXT;
    ALTER TABLE ambient_source_grants ADD COLUMN next_live_at_ms INTEGER;
    ALTER TABLE ambient_source_grants ADD COLUMN next_backfill_at_ms INTEGER;
    ALTER TABLE ambient_source_grants ADD COLUMN pending_upgrade_json TEXT;

    CREATE TABLE watch_items_v16 (
      id TEXT PRIMARY KEY,
      source_grant_id TEXT NOT NULL REFERENCES ambient_source_grants(id),
      source_object_id TEXT NOT NULL,
      source_object_version TEXT NOT NULL,
      grant_generation INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('unanswered_question','pending_commitment','pain_point_watch','event_prep')),
      title TEXT NOT NULL,
      user_context_anchor TEXT NOT NULL,
      entity_kind TEXT NOT NULL CHECK (entity_kind IN ('arxiv_paper','github_repo','public_release','approved_topic','topic','paper','repo','release','discussion','news')),
      entity_id TEXT NOT NULL,
      query_template TEXT NOT NULL CHECK (query_template IN ('arxiv_latest','github_latest_release','arxiv_topic_latest','public_search')),
      resolved_public_query TEXT NOT NULL,
      public_search_query TEXT,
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
      last_evidence_at_ms INTEGER NOT NULL,
      CHECK ((query_template = 'public_search') = (public_search_query IS NOT NULL)),
      UNIQUE(source_grant_id, source_object_id)
    ) STRICT;
    INSERT INTO watch_items_v16 (id, source_grant_id, source_object_id, source_object_version, grant_generation,
      kind, title, user_context_anchor, entity_kind, entity_id, query_template, resolved_public_query, public_search_query,
      approval_status, check_interval_ms, next_check_at_ms, last_checked_at_ms, last_fingerprint, public_snapshot_json,
      claim_token, claim_until_ms, status, expires_at_ms, created_at_ms, updated_at_ms, last_evidence_at_ms)
    SELECT id, source_grant_id, source_object_id, source_object_version, grant_generation,
      kind, title, user_context_anchor, entity_kind, entity_id, query_template, resolved_public_query, public_search_query,
      approval_status, check_interval_ms, next_check_at_ms, last_checked_at_ms, last_fingerprint, public_snapshot_json,
      NULL, NULL, status, expires_at_ms, created_at_ms, updated_at_ms, updated_at_ms FROM watch_items;

    DROP TABLE watch_items;
    ALTER TABLE watch_items_v16 RENAME TO watch_items;
    CREATE INDEX watch_items_due ON watch_items(next_check_at_ms)
      WHERE status IN ('watching','notified') AND approval_status = 'approved';

    CREATE TABLE watch_sources (
      source_grant_id TEXT NOT NULL REFERENCES ambient_source_grants(id),
      source_object_id TEXT NOT NULL,
      watch_id TEXT NOT NULL REFERENCES watch_items(id),
      source_object_version TEXT NOT NULL,
      grant_generation INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (source_grant_id, source_object_id)
    ) STRICT;
    CREATE INDEX watch_sources_watch ON watch_sources(watch_id);
    INSERT INTO watch_sources SELECT source_grant_id, source_object_id, id, source_object_version, grant_generation, updated_at_ms
      FROM watch_items WHERE status <> 'dismissed';

    PRAGMA user_version = ${ambientV3Version};
  `)
}
