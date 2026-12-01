import type { DatabaseSync } from 'node:sqlite'
import { readState } from './runtime-state.ts'

const revisionKey = 'router_ambient_revision'

export function installRouterAmbientRevision(db: DatabaseSync) {
  for (const table of ['watch_items', 'ambient_source_grants', 'watch_sources', 'ambient_spill']) {
    for (const action of ['INSERT', 'UPDATE', 'DELETE']) {
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS router_ambient_${table}_${action.toLowerCase()} AFTER ${action} ON ${table}
        BEGIN
          INSERT INTO kv_state(key,value) VALUES('${revisionKey}','1')
          ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
        END
      `)
    }
  }
}

export function routerAmbientRevision(db: DatabaseSync) {
  return Number(readState(db, revisionKey) ?? 0)
}

export function routerRadarPermissions(db: DatabaseSync, now: number) {
  return db.prepare(`
    SELECT w.id AS watch, g.id AS grantId, g.grant_generation AS generation, w.expires_at_ms AS expiry,
      g.tool_versions_json AS tools,g.allowed_scope_json AS scope,g.connected_account_id AS account
    FROM watch_items w JOIN ambient_source_grants g ON g.id=w.source_grant_id AND g.grant_generation=w.grant_generation
    WHERE g.enabled=1 AND g.last_status NOT IN ('paused','revoked','stale')
      AND w.approval_status='approved' AND w.status IN ('watching','notified') AND w.expires_at_ms>?
    ORDER BY w.id
  `).all(now).map(({ watch, grantId, generation, expiry, tools, scope, account }) => ({
    watch: String(watch), grant: String(grantId), generation: Number(generation), expiry: Number(expiry), tools: String(tools), scope: String(scope), account: String(account),
  }))
}
