import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { ambientSourceGrantSchema } from '@hachimi/protocol'
import type { AmbientGrantChange, AmbientSourceGrant } from '@hachimi/protocol'
import { z } from 'zod'
import { transaction } from './database.ts'

export type AmbientDatabase = DatabaseSync
export type AmbientSource = {
  connectorKind: AmbientSourceGrant['connectorKind']; accountId: string; connectedAccountId: string
  label: string; tools: Record<string, string>; scope: string; scopeHint: string
  narrower?: { scope: string; hint: string }
}

const toolsSchema = z.record(z.string(), z.string())
const rowSchema = z.object({
  id: z.string(), connector_kind: ambientSourceGrantSchema.shape.connectorKind, account_id: z.string(),
  connected_account_id: z.string(), label: z.string(), granted_read_tools: z.string(), tool_versions_json: z.string(),
  allowed_scope_json: z.string(), scope_hint: z.string(), grant_generation: z.int(), cursor_json: z.string(),
  scope_started_at_ms: z.int().nullable(), enabled: z.int(), interval_ms: z.int(), last_sync_at_ms: z.int().nullable(),
  last_status: ambientSourceGrantSchema.shape.lastStatus,
})

function grantRow(row: unknown) {
  const value = rowSchema.parse(row)
  const tools = toolsSchema.parse(JSON.parse(value.tool_versions_json))
  const view = ambientSourceGrantSchema.parse({
    id: value.id, connectorKind: value.connector_kind, accountId: value.account_id, label: value.label,
    grantedReadTools: Object.keys(tools), scopeHint: value.scope_hint, grantGeneration: value.grant_generation,
    intervalMs: value.interval_ms, enabled: value.enabled === 1, lastSyncAtMs: value.last_sync_at_ms, lastStatus: value.last_status, canRestrict: false,
  })
  return { ...view, connectedAccountId: value.connected_account_id, tools,
    scope: z.string().parse(JSON.parse(value.allowed_scope_json)), cursor: value.cursor_json, scopeStartedAtMs: value.scope_started_at_ms }
}

export type AmbientGrant = ReturnType<typeof grantRow>

export function ambientGrantView(grant: AmbientGrant): AmbientSourceGrant {
  const { connectedAccountId: _, tools: _tools, scope: _scope, cursor: _cursor, scopeStartedAtMs: _scopeStartedAtMs, ...view } = grant
  return view
}

export function ambientGrants(db: DatabaseSync) {
  return db.prepare('SELECT * FROM ambient_source_grants ORDER BY created_at_ms, id').all().map(grantRow)
}

export function getAmbientGrant(db: DatabaseSync, id: string) {
  const row = db.prepare('SELECT * FROM ambient_source_grants WHERE id = ?').get(id)
  if (row) return grantRow(row)
}

function toolJson(tools: Record<string, string>) {
  return JSON.stringify(Object.fromEntries(Object.entries(tools).sort(([a], [b]) => a.localeCompare(b))))
}

export function selectedSource(grant: AmbientGrant, source: AmbientSource): AmbientSource {
  if (source.narrower?.scope === grant.scope) return { ...source, scope: grant.scope, scopeHint: source.narrower.hint }
  return source
}

export function sameAmbientSource(grant: AmbientGrant, source: AmbientSource) {
  return grant.accountId === source.accountId && grant.connectorKind === source.connectorKind
    && grant.connectedAccountId === source.connectedAccountId && grant.scope === source.scope
    && toolJson(grant.tools) === toolJson(source.tools)
}

export function currentAmbientGrant(db: DatabaseSync, expected: AmbientGrant) {
  const live = getAmbientGrant(db, expected.id)
  if (live?.enabled && live.grantGeneration === expected.grantGeneration && sameAmbientSource(live, expected)) return live
}

function clearPrivateSource(db: DatabaseSync, id: string) {
  db.prepare('DELETE FROM ambient_spill WHERE source_grant_id = ?').run(id)
  db.prepare(`
    UPDATE watch_items SET status = 'dismissed', title = '', user_context_anchor = '[]', public_snapshot_json = NULL,
      claim_token = NULL, claim_until_ms = NULL WHERE source_grant_id = ?
  `).run(id)
}

export function reconcileAmbientSources(db: DatabaseSync, sources: AmbientSource[], now: number) {
  const pending = new Map(sources.map((source) => [source.connectorKind + ':' + source.accountId, source]))
  return transaction(db, () => {
    let changed = false
    for (const grant of ambientGrants(db)) {
      const key = grant.connectorKind + ':' + grant.accountId
      const available = pending.get(key)
      const source = available && selectedSource(grant, available)
      pending.delete(key)
      if (source && sameAmbientSource(grant, source) && grant.lastStatus !== 'stale') continue
      if (!source && ['stale', 'revoked'].includes(grant.lastStatus)) continue
      clearPrivateSource(db, grant.id)
      updateSource(db, grant, source, now)
      changed = true
    }
    for (const source of pending.values()) {
      db.prepare(`
        INSERT INTO ambient_source_grants (id, connector_kind, account_id, connected_account_id, label, granted_read_tools,
          tool_versions_json, allowed_scope_json, scope_hint, grant_generation, interval_ms, enabled, last_status, created_at_ms, updated_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 900000, 0, 'invited', ?, ?)
      `).run(randomUUID(), source.connectorKind, source.accountId, source.connectedAccountId, source.label,
        JSON.stringify(Object.keys(source.tools)), toolJson(source.tools), JSON.stringify(source.scope), source.scopeHint, now, now)
      changed = true
    }
    return changed
  })
}

function updateSource(db: DatabaseSync, previous: AmbientGrant, source: AmbientSource | undefined, now: number) {
  const next = source ?? previous
  db.prepare(`
    UPDATE ambient_source_grants SET connected_account_id = ?, label = ?, granted_read_tools = ?, tool_versions_json = ?,
      allowed_scope_json = ?, scope_hint = ?, grant_generation = grant_generation + 1, cursor_json = '{}', scope_started_at_ms = NULL,
      enabled = 0, last_sync_at_ms = NULL, last_status = ?, updated_at_ms = ? WHERE id = ?
  `).run(next.connectedAccountId, next.label, JSON.stringify(Object.keys(next.tools)), toolJson(next.tools),
    JSON.stringify(next.scope), next.scopeHint, source ? 'invited' : 'stale', now, previous.id)
}

export function changeAmbientGrant(db: DatabaseSync, id: string, change: AmbientGrantChange, now: number, source?: AmbientSource) {
  return transaction(db, () => {
    const grant = getAmbientGrant(db, id)
    if (!grant || grant.grantGeneration !== change.grantGeneration) return false
    const { action } = change
    if (action === 'approve' && !['invited', 'revoked'].includes(grant.lastStatus)) return false
    if (action === 'enable' && grant.lastStatus !== 'paused') return false
    if (action === 'pause' && !grant.enabled) return false
    if (action === 'revoke' && ['revoked', 'stale'].includes(grant.lastStatus)) return false
    if (action === 'restrict') {
      if ((!grant.enabled && grant.lastStatus !== 'paused') || !source?.narrower || grant.scope === source.narrower.scope) return false
      clearPrivateSource(db, id)
      updateSource(db, grant, { ...source, scope: source.narrower.scope, scopeHint: source.narrower.hint }, now)
      return true
    }
    if (action === 'revoke') clearPrivateSource(db, id)
    const enabled = action === 'approve' || action === 'enable'
    const status = enabled ? 'ready' : action === 'pause' ? 'paused' : 'revoked'
    db.prepare(`
      UPDATE ambient_source_grants SET grant_generation = grant_generation + 1, enabled = ?, last_status = ?,
        cursor_json = CASE WHEN ? THEN '{}' ELSE cursor_json END,
        scope_started_at_ms = CASE WHEN ? THEN ? WHEN ? THEN NULL ELSE scope_started_at_ms END,
        last_sync_at_ms = NULL, updated_at_ms = ? WHERE id = ?
    `).run(Number(enabled), status, Number(action === 'revoke'), Number(action === 'approve'), now, Number(action === 'revoke'), now, id)
    if (action === 'pause' || action === 'enable') {
      db.prepare(`
        UPDATE watch_items SET grant_generation = grant_generation + 1, claim_token = NULL, claim_until_ms = NULL
        WHERE source_grant_id = ? AND grant_generation = ?
      `).run(id, grant.grantGeneration)
      db.prepare('UPDATE ambient_spill SET grant_generation = grant_generation + 1 WHERE source_grant_id = ? AND grant_generation = ?')
        .run(id, grant.grantGeneration)
    }
    return true
  })
}

export function ambientInteractive(db: DatabaseSync) {
  return Boolean(db.prepare("SELECT 1 FROM turns WHERE execution_status IN ('queued','running','cancelling') LIMIT 1").get())
}

export function recordAmbientReadFailure(db: DatabaseSync, grant: AmbientGrant, now: number) {
  return db.prepare(`
    UPDATE ambient_source_grants SET last_status = 'error', last_sync_at_ms = ?, updated_at_ms = ?
    WHERE id = ? AND grant_generation = ? AND enabled = 1 AND cursor_json = ? AND last_sync_at_ms IS ?
  `).run(now, now, grant.id, grant.grantGeneration, grant.cursor, grant.lastSyncAtMs).changes === 1
}
