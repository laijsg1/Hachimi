import type { DatabaseSync } from 'node:sqlite'

export const ambientAlertsV3Version = 38

export function ambientAlertsV3SchemaAvailable(db: DatabaseSync) {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= ambientAlertsV3Version
}

export function ambientAlertsV3Schema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ambient_alert_themes (
      source_grant_id TEXT NOT NULL REFERENCES ambient_source_grants(id) ON DELETE CASCADE,
      theme_key TEXT NOT NULL,
      theme_label TEXT NOT NULL,
      occurrence_count INTEGER NOT NULL CHECK (occurrence_count >= 0),
      seen_object_ids_json TEXT NOT NULL DEFAULT '[]',
      first_seen_at_ms INTEGER NOT NULL,
      last_seen_at_ms INTEGER NOT NULL,
      last_alerted_at_ms INTEGER,
      PRIMARY KEY (source_grant_id, theme_key)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS ambient_alert_themes_recent
      ON ambient_alert_themes(source_grant_id, last_seen_at_ms DESC);

    PRAGMA user_version = ${ambientAlertsV3Version};
  `)
}
