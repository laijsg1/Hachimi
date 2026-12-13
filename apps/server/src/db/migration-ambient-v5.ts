import type { DatabaseSync } from 'node:sqlite'

export const ambientV5Version = 41

export function ambientV5SchemaAvailable(db: DatabaseSync) {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= ambientV5Version
    || Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'watch_links'").get())
}

export function ambientV5Schema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS watch_links (
      from_watch_id TEXT NOT NULL REFERENCES watch_items(id) ON DELETE CASCADE,
      to_watch_id TEXT NOT NULL REFERENCES watch_items(id) ON DELETE CASCADE,
      from_grant_id TEXT NOT NULL REFERENCES ambient_source_grants(id) ON DELETE CASCADE,
      from_grant_generation INTEGER NOT NULL CHECK (from_grant_generation > 0),
      to_grant_id TEXT NOT NULL REFERENCES ambient_source_grants(id) ON DELETE CASCADE,
      to_grant_generation INTEGER NOT NULL CHECK (to_grant_generation > 0),
      reason TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      PRIMARY KEY (from_watch_id, to_watch_id),
      CHECK (from_watch_id <> to_watch_id),
      CHECK (from_grant_id <> to_grant_id)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS watch_links_to_watch
      ON watch_links(to_watch_id);

    CREATE INDEX IF NOT EXISTS watch_links_from_grant
      ON watch_links(from_grant_id, from_grant_generation);

    CREATE INDEX IF NOT EXISTS watch_links_to_grant
      ON watch_links(to_grant_id, to_grant_generation);

    CREATE TABLE IF NOT EXISTS router_ambient_exposures (
      home_scope TEXT NOT NULL REFERENCES session_bindings(home_scope) ON DELETE CASCADE,
      watch_id TEXT NOT NULL,
      grant_id TEXT NOT NULL,
      grant_generation INTEGER NOT NULL CHECK (grant_generation > 0),
      permission_digest TEXT NOT NULL,
      exposed_turn_id TEXT,
      exposed_at_ms INTEGER NOT NULL,
      PRIMARY KEY (home_scope, watch_id, grant_id, grant_generation)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS router_ambient_exposures_grant
      ON router_ambient_exposures(grant_id, grant_generation);

    CREATE INDEX IF NOT EXISTS router_ambient_exposures_turn
      ON router_ambient_exposures(home_scope, exposed_turn_id);

    PRAGMA user_version = ${ambientV5Version};
  `)
}
