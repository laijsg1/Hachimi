import type { DatabaseSync } from 'node:sqlite'
import { transaction } from './database.ts'
import { latestForgetRevision } from './memory-forget-chain.ts'
import { ambientV5SchemaAvailable } from './migration-ambient-v5.ts'
import { chatDreamRadarSchemaAvailable } from './migration-chat-dream-radar.ts'
import { readState } from './runtime-state.ts'

const revisionKey = 'router_ambient_revision'

export function installRouterAmbientRevision(db: DatabaseSync) {
  const tables = ['watch_items', 'ambient_source_grants', 'watch_sources', 'ambient_spill']
  if (ambientV5SchemaAvailable(db)) tables.push('watch_links')
  for (const table of tables) {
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
  const v43 = chatDreamRadarSchemaAvailable(db)
  const forgetRev = v43 ? latestForgetRevision(db) : 0
  const predicate = v43
    ? `(
        (g.connector_kind <> 'chat' AND w.status IN ('watching','notified') AND w.expires_at_ms > ?)
        OR
        (g.connector_kind = 'chat' AND w.forgotten_at_ms IS NULL AND w.guard_checked_forget_revision >= ?)
      )`
    : `w.status IN ('watching','notified') AND w.expires_at_ms > ?`
  const params = v43 ? [now, forgetRev] : [now]
  return db.prepare(`
    SELECT w.id AS watch, g.id AS grantId, g.grant_generation AS generation, w.expires_at_ms AS expiry,
      g.tool_versions_json AS tools,g.allowed_scope_json AS scope,g.connected_account_id AS account
    FROM watch_items w JOIN ambient_source_grants g ON g.id=w.source_grant_id AND g.grant_generation=w.grant_generation
    WHERE g.enabled=1 AND g.last_status NOT IN ('paused','revoked','stale')
      AND w.approval_status='approved' AND ${predicate}
    ORDER BY w.id
  `).all(...params).map(({ watch, grantId, generation, expiry, tools, scope, account }) => ({
    watch: String(watch), grant: String(grantId), generation: Number(generation), expiry: Number(expiry), tools: String(tools), scope: String(scope), account: String(account),
  }))
}

export type RouterAmbientExposureEntry = {
  watchId: string
  grantId: string
  grantGeneration: number
  permissionDigest: string
}

export function recordRouterAmbientExposuresInTransaction(
  db: DatabaseSync,
  homeScope: string,
  entries: readonly RouterAmbientExposureEntry[],
  now: number,
  turnId?: string,
): boolean {
  if (!ambientV5SchemaAvailable(db)) return false
  const liveBinding = db.prepare("SELECT 1 FROM session_bindings WHERE home_scope = ? AND status = 'busy'").get(homeScope)
  if (!liveBinding) return false
  if (entries.length === 0) return true
  const stmt = db.prepare(`
    INSERT INTO router_ambient_exposures (
      home_scope, watch_id, grant_id, grant_generation, permission_digest, exposed_turn_id, exposed_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(home_scope, watch_id, grant_id, grant_generation) DO UPDATE SET
      permission_digest = excluded.permission_digest,
      exposed_turn_id = excluded.exposed_turn_id,
      exposed_at_ms = excluded.exposed_at_ms
  `)
  for (const entry of entries) {
    stmt.run(homeScope, entry.watchId, entry.grantId, entry.grantGeneration, entry.permissionDigest, turnId ?? null, now)
  }
  return true
}

export function backfillRouterAmbientExposuresInTransaction(
  db: DatabaseSync,
  homeScope: string,
  entries: readonly RouterAmbientExposureEntry[],
  now: number,
): boolean {
  if (!ambientV5SchemaAvailable(db)) return false
  const liveBinding = db.prepare("SELECT 1 FROM session_bindings WHERE home_scope = ? AND status = 'busy'").get(homeScope)
  if (!liveBinding) return false
  if (entries.length === 0) return true
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO router_ambient_exposures (
      home_scope, watch_id, grant_id, grant_generation, permission_digest, exposed_turn_id, exposed_at_ms
    ) VALUES (?, ?, ?, ?, ?, NULL, ?)
  `)
  for (const entry of entries) {
    stmt.run(homeScope, entry.watchId, entry.grantId, entry.grantGeneration, entry.permissionDigest, now)
  }
  return true
}

export function recordRouterTopLevelAmbientExposures(
  db: DatabaseSync,
  homeScope: string,
  delivered: readonly RouterAmbientExposureEntry[],
  backfill: readonly RouterAmbientExposureEntry[],
  now: number,
  turnId?: string,
): boolean {
  if (delivered.length === 0 && backfill.length === 0) return true
  if (!ambientV5SchemaAvailable(db)) return true
  return transaction(db, () =>
    recordRouterAmbientExposuresInTransaction(db, homeScope, delivered, now, turnId)
    && backfillRouterAmbientExposuresInTransaction(db, homeScope, backfill, now))
}

export function listRouterAmbientExposures(db: DatabaseSync, homeScope: string) {
  if (!ambientV5SchemaAvailable(db)) return [] as Array<RouterAmbientExposureEntry & { exposedTurnId: string | null }>
  return db.prepare(`
    SELECT watch_id, grant_id, grant_generation, permission_digest, exposed_turn_id
    FROM router_ambient_exposures
    WHERE home_scope = ?
  `).all(homeScope).map((row) => ({
    watchId: String(row.watch_id),
    grantId: String(row.grant_id),
    grantGeneration: Number(row.grant_generation),
    permissionDigest: String(row.permission_digest),
    exposedTurnId: typeof row.exposed_turn_id === 'string' ? row.exposed_turn_id : null,
  }))
}

export function hasNewAmbientExposureForTurn(db: DatabaseSync, homeScope: string, turnId: string) {
  if (!ambientV5SchemaAvailable(db)) return false
  return Boolean(db.prepare(`
    SELECT 1 FROM router_ambient_exposures
    WHERE home_scope = ? AND exposed_turn_id = ?
    LIMIT 1
  `).get(homeScope, turnId))
}
