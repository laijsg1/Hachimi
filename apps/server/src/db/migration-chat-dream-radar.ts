import type { DatabaseSync } from 'node:sqlite'

export const chatDreamRadarVersion = 43
export const CHAT_AMBIENT_GRANT_ID = '00000000-0000-4000-8000-000000000001'
export const CHAT_AMBIENT_SCOPE = 'chat_dream_v1'
export const CHAT_AMBIENT_LABEL = '对话记录'
export const CHAT_AMBIENT_SCOPE_HINT = '从多轮对话记录的后台整理中提取可持续追踪的公开关注点。'

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table))
}

function columnExists(db: DatabaseSync, table: string, column: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column))
}

export function chatDreamRadarSchemaAvailable(db: DatabaseSync): boolean {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= chatDreamRadarVersion
    || (tableExists(db, 'chat_interest_candidates') && columnExists(db, 'watch_items', 'forgotten_at_ms'))
}

function latestForgetRevisionForMigration(db: DatabaseSync): number {
  const eventRev = Number(db.prepare("SELECT coalesce(max(revision), 0) AS rev FROM memory_events WHERE op = 'forget'").get()?.rev ?? 0)
  if (!tableExists(db, 'forgotten_memory_guards')) return eventRev
  const guardRev = Number(db.prepare('SELECT coalesce(max(forget_revision), 0) AS rev FROM forgotten_memory_guards').get()?.rev ?? 0)
  return Math.max(eventRev, guardRev)
}

export function chatDreamRadarSchema(db: DatabaseSync) {
  const fkWasOn = Number(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys) === 1
  if (fkWasOn) db.exec('PRAGMA foreign_keys = OFF')
  try {
    const grantsSql = String(db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'ambient_source_grants'").get()?.sql ?? '')
    if (!grantsSql.includes("'chat'")) {
      db.exec(`
        CREATE TABLE ambient_source_grants_v43 (
          id TEXT PRIMARY KEY,
          connector_kind TEXT NOT NULL CHECK (connector_kind IN ('composio', 'mcp', 'chat')),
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
          ingest_claim_token TEXT,
          ingest_claim_until_ms INTEGER,
          backfill_json TEXT,
          next_live_at_ms INTEGER,
          next_backfill_at_ms INTEGER,
          pending_upgrade_json TEXT,
          UNIQUE(connector_kind, account_id)
        ) STRICT;

        INSERT INTO ambient_source_grants_v43 (
          id, connector_kind, account_id, connected_account_id, label, granted_read_tools, tool_versions_json,
          allowed_scope_json, scope_hint, grant_generation, cursor_json, scope_started_at_ms, interval_ms, enabled,
          last_sync_at_ms, last_status, created_at_ms, updated_at_ms, ingest_claim_token, ingest_claim_until_ms,
          backfill_json, next_live_at_ms, next_backfill_at_ms, pending_upgrade_json
        )
        SELECT
          id, connector_kind, account_id, connected_account_id, label, granted_read_tools, tool_versions_json,
          allowed_scope_json, scope_hint, grant_generation, cursor_json, scope_started_at_ms, interval_ms, enabled,
          last_sync_at_ms, last_status, created_at_ms, updated_at_ms, ingest_claim_token, ingest_claim_until_ms,
          backfill_json, next_live_at_ms, next_backfill_at_ms, pending_upgrade_json
        FROM ambient_source_grants;

        DROP TABLE ambient_source_grants;
        ALTER TABLE ambient_source_grants_v43 RENAME TO ambient_source_grants;
      `)
    }

    db.prepare(`
      INSERT OR IGNORE INTO ambient_source_grants (
        id, connector_kind, account_id, connected_account_id, label, granted_read_tools, tool_versions_json,
        allowed_scope_json, scope_hint, grant_generation, cursor_json, scope_started_at_ms, interval_ms, enabled,
        last_sync_at_ms, last_status, created_at_ms, updated_at_ms
      ) VALUES (?, 'chat', 'chat', 'chat', ?, '[]', '{}', ?, ?, 1, '{}', NULL, 900000, 1, NULL, 'ready', 0, 0)
    `).run(CHAT_AMBIENT_GRANT_ID, CHAT_AMBIENT_LABEL, JSON.stringify(CHAT_AMBIENT_SCOPE), CHAT_AMBIENT_SCOPE_HINT)

    if (!columnExists(db, 'watch_items', 'forgotten_at_ms')) {
      const backfillForgetRev = latestForgetRevisionForMigration(db)
      db.exec(`
        CREATE TABLE watch_items_v43 (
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
          origin TEXT NOT NULL DEFAULT 'connector' CHECK (origin IN ('connector', 'explicit', 'chat_fast', 'chat_dream')),
          guard_checked_forget_revision INTEGER NOT NULL DEFAULT 0,
          forgotten_at_ms INTEGER,
          CHECK (forgotten_at_ms IS NOT NULL OR (query_template = 'public_search') = (public_search_query IS NOT NULL))
        ) STRICT;
      `)
      db.prepare(`
        INSERT INTO watch_items_v43 (
          id, source_grant_id, source_object_id, source_object_version, grant_generation,
          kind, title, user_context_anchor, entity_kind, entity_id, query_template, resolved_public_query, public_search_query,
          approval_status, check_interval_ms, next_check_at_ms, last_checked_at_ms, last_fingerprint, public_snapshot_json,
          claim_token, claim_until_ms, status, expires_at_ms, created_at_ms, updated_at_ms, last_evidence_at_ms,
          origin, guard_checked_forget_revision, forgotten_at_ms
        )
        SELECT
          id, source_grant_id, source_object_id, source_object_version, grant_generation,
          kind, title, user_context_anchor, entity_kind, entity_id, query_template, resolved_public_query, public_search_query,
          approval_status, check_interval_ms, next_check_at_ms, last_checked_at_ms, last_fingerprint, public_snapshot_json,
          claim_token, claim_until_ms, status, expires_at_ms, created_at_ms, updated_at_ms, last_evidence_at_ms,
          CASE WHEN source_object_id LIKE 'workbench:%' THEN 'explicit' ELSE 'connector' END,
          ?,
          NULL
        FROM watch_items
      `).run(backfillForgetRev)
      db.exec(`
        DROP TABLE watch_items;
        ALTER TABLE watch_items_v43 RENAME TO watch_items;
        CREATE INDEX watch_items_due ON watch_items(next_check_at_ms)
          WHERE status IN ('watching','notified') AND approval_status = 'approved';
        CREATE INDEX watch_items_grant_object ON watch_items(source_grant_id, source_object_id);
        CREATE INDEX watch_items_guard_rev ON watch_items(guard_checked_forget_revision) WHERE forgotten_at_ms IS NULL;
      `)
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS chat_interest_candidates (
        id TEXT PRIMARY KEY,
        topic_key TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        anchor TEXT NOT NULL,
        entity_kind TEXT CHECK (entity_kind IS NULL OR entity_kind IN ('arxiv_paper','github_repo','public_release','approved_topic','topic','paper','repo','release','discussion','news')),
        entity_id TEXT,
        public_search_query TEXT,
        evidence_message_ids_json TEXT NOT NULL DEFAULT '[]',
        episode_keys_json TEXT NOT NULL DEFAULT '[]',
        first_evidence_at_ms INTEGER NOT NULL,
        last_evidence_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        guard_checked_forget_revision INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','promoted_memory','promoted_watch','suppressed','expired')),
        updated_at_ms INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS chat_interest_candidates_status_expires ON chat_interest_candidates(status, expires_at_ms);

      CREATE TABLE IF NOT EXISTS chat_radar_suppressions (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('dismiss','forget')),
        fingerprint TEXT NOT NULL,
        entity_key TEXT,
        title_hint TEXT NOT NULL DEFAULT '',
        created_at_ms INTEGER NOT NULL,
        UNIQUE(kind, fingerprint)
      ) STRICT;
    `)

    if (!columnExists(db, 'memory_review_watermarks', 'radar_dreamed_through_seq')) {
      db.exec('ALTER TABLE memory_review_watermarks ADD COLUMN radar_dreamed_through_seq INTEGER NOT NULL DEFAULT 0 CHECK (radar_dreamed_through_seq >= 0);')
      db.exec(`
        UPDATE memory_review_watermarks
        SET radar_dreamed_through_seq = coalesce((
          SELECT max(m.seq)
          FROM messages m
          WHERE m.session_id = memory_review_watermarks.session_id
            AND m.seq <= memory_review_watermarks.reviewed_through_seq
            AND m.created_at_ms < coalesce((SELECT max(created_at_ms) FROM messages), 0) - 30 * 86400000
        ), 0);
      `)
    }
    if (!columnExists(db, 'memory_review_watermarks', 'last_radar_dreamed_at_ms')) {
      db.exec('ALTER TABLE memory_review_watermarks ADD COLUMN last_radar_dreamed_at_ms INTEGER NOT NULL DEFAULT 0;')
    }

    if (!columnExists(db, 'ambient_notices', 'suppressed_at_ms')) {
      db.exec('ALTER TABLE ambient_notices ADD COLUMN suppressed_at_ms INTEGER;')
    }

    for (const table of ['watch_items', 'ambient_source_grants', 'watch_sources', 'ambient_spill', ...(tableExists(db, 'watch_links') ? ['watch_links'] : [])]) {
      for (const action of ['INSERT', 'UPDATE', 'DELETE']) {
        db.exec(`
          CREATE TRIGGER IF NOT EXISTS router_ambient_${table}_${action.toLowerCase()} AFTER ${action} ON ${table}
          BEGIN
            INSERT INTO kv_state(key,value) VALUES('router_ambient_revision','1')
            ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
          END
        `)
      }
    }

    if (db.prepare('PRAGMA foreign_key_check').get()) {
      throw new Error('chat_dream_radar_migration_fk_check_failed')
    }

    db.exec(`PRAGMA user_version = ${chatDreamRadarVersion};`)
  } finally {
    if (fkWasOn) db.exec('PRAGMA foreign_keys = ON')
  }
}
