import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { ambientSourceGrantSchema, ambientUpgradeSchema } from '@hachimi/protocol'
import type { AmbientGrantChange, AmbientSourceGrant } from '@hachimi/protocol'
import { z } from 'zod'
import { backfillView, newBackfill, readBackfill } from './ambient-backfill.ts'
import { forgetPrivateRepositories } from './ambient-repositories.ts'
import { transaction } from './database.ts'
import { ambientAlertsV3SchemaAvailable } from './migration-ambient-alerts-v3.ts'
import { ambientV5SchemaAvailable } from './migration-ambient-v5.ts'
import {
  CHAT_AMBIENT_GRANT_ID,
  CHAT_AMBIENT_LABEL,
  CHAT_AMBIENT_SCOPE,
  CHAT_AMBIENT_SCOPE_HINT,
  chatDreamRadarSchemaAvailable,
} from './migration-chat-dream-radar.ts'
import { chatFastRadarSchemaAvailable } from './migration-chat-fast-radar.ts'
import { readState, saveState } from './runtime-state.ts'

export type AmbientDatabase = DatabaseSync
export type AmbientSource = {
  connectorKind: AmbientSourceGrant['connectorKind']; accountId: string; connectedAccountId: string
  label: string; tools: Record<string, string>; scope: string; scopeHint: string
  compatScopes?: Readonly<Record<string, string>>; requiredTools?: readonly string[]; displayName?: string
  narrower?: { scope: string; hint: string }
}

const toolsSchema = z.record(z.string(), z.string())
const rowSchema = z.object({
  id: z.string(), connector_kind: ambientSourceGrantSchema.shape.connectorKind, account_id: z.string(),
  connected_account_id: z.string(), label: z.string(), granted_read_tools: z.string(), tool_versions_json: z.string(),
  allowed_scope_json: z.string(), scope_hint: z.string(), grant_generation: z.int(), cursor_json: z.string(),
  scope_started_at_ms: z.int().nullable(), enabled: z.int(), interval_ms: z.int(), last_sync_at_ms: z.int().nullable(),
  last_status: ambientSourceGrantSchema.shape.lastStatus,
  backfill_json: z.string().nullable(), pending_upgrade_json: z.string().nullable(),
  ingest_claim_token: z.string().nullable(), ingest_claim_until_ms: z.int().nullable(),
  next_live_at_ms: z.int().nullable(), next_backfill_at_ms: z.int().nullable(),
})

function grantRow(row: unknown) {
  const value = rowSchema.parse(row)
  const tools = toolsSchema.parse(JSON.parse(value.tool_versions_json))
  const backfillState = readBackfill(value.backfill_json)
  const view = ambientSourceGrantSchema.parse({
    id: value.id, connectorKind: value.connector_kind, accountId: value.account_id, label: value.label,
    grantedReadTools: Object.keys(tools), scopeHint: value.scope_hint, grantGeneration: value.grant_generation,
    ...(backfillState && { backfill: backfillView(backfillState) }),
    ...(value.pending_upgrade_json && { upgradeAvailable: ambientUpgradeSchema.parse(JSON.parse(value.pending_upgrade_json)) }),
    intervalMs: value.interval_ms, enabled: value.enabled === 1, lastSyncAtMs: value.last_sync_at_ms, lastStatus: value.last_status, canRestrict: false,
  })
  return { ...view, connectedAccountId: value.connected_account_id, tools,
    scope: z.string().parse(JSON.parse(value.allowed_scope_json)), cursor: value.cursor_json, scopeStartedAtMs: value.scope_started_at_ms,
    backfillState, ingestToken: value.ingest_claim_token, ingestUntil: value.ingest_claim_until_ms,
    nextLiveAt: value.next_live_at_ms, nextBackfillAt: value.next_backfill_at_ms }
}

export type AmbientGrant = ReturnType<typeof grantRow>

const chatRadarDecisionRevisionKey = 'chat_radar_decision_revision'

export function isChatAmbientGrant(grant: Pick<AmbientGrant, 'connectorKind'> | undefined): boolean {
  return grant?.connectorKind === 'chat'
}

export function readChatRadarDecisionRevision(db: DatabaseSync): number {
  return Number(readState(db, chatRadarDecisionRevisionKey) ?? 0)
}

export function bumpChatRadarDecisionRevision(db: DatabaseSync): number {
  const row = db.prepare(`
    INSERT INTO kv_state(key, value) VALUES (?, '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)
    RETURNING value
  `).get(chatRadarDecisionRevisionKey)
  return Number(row?.value ?? 1)
}

export function ensureChatAmbientGrant(db: DatabaseSync, now = 0): AmbientGrant | undefined {
  if (!chatDreamRadarSchemaAvailable(db)) return undefined
  db.prepare(`
    INSERT OR IGNORE INTO ambient_source_grants (
      id, connector_kind, account_id, connected_account_id, label, granted_read_tools, tool_versions_json,
      allowed_scope_json, scope_hint, grant_generation, cursor_json, scope_started_at_ms, interval_ms, enabled,
      last_sync_at_ms, last_status, created_at_ms, updated_at_ms
    ) VALUES (?, 'chat', 'chat', 'chat', ?, '[]', '{}', ?, ?, 1, '{}', NULL, 900000, 1, NULL, 'ready', ?, ?)
  `).run(CHAT_AMBIENT_GRANT_ID, CHAT_AMBIENT_LABEL, JSON.stringify(CHAT_AMBIENT_SCOPE), CHAT_AMBIENT_SCOPE_HINT, now, now)
  return getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)
}

export function ambientGrantView(grant: AmbientGrant): AmbientSourceGrant {
  const { id, connectorKind, accountId, label, grantedReadTools, scopeHint, grantGeneration, intervalMs, enabled,
    lastSyncAtMs, lastStatus, canRestrict, backfill, upgradeAvailable } = grant
  return { id, connectorKind, accountId, label, grantedReadTools, scopeHint, grantGeneration, intervalMs, enabled,
    lastSyncAtMs, lastStatus, canRestrict, ...(backfill && { backfill }), ...(upgradeAvailable && { upgradeAvailable }) }
}

export function ambientGrants(db: DatabaseSync) {
  return db.prepare(`
    SELECT * FROM ambient_source_grants
    ORDER BY CASE WHEN connector_kind = 'chat' THEN 1 ELSE 0 END, created_at_ms, id
  `).all().map(grantRow)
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
  const hint = source.compatScopes?.[grant.scope]
  return hint ? { ...source, scope: grant.scope, scopeHint: hint } : source
}

export function sameAmbientSource(grant: AmbientGrant, source: AmbientSource) {
  return grant.accountId === source.accountId && grant.connectorKind === source.connectorKind
    && grant.connectedAccountId === source.connectedAccountId && grant.scope === source.scope
    && toolJson(grant.tools) === toolJson(source.tools)
}

export function compatibleAmbientSource(grant: AmbientGrant, source: AmbientSource) {
  const selected = selectedSource(grant, source)
  return grant.accountId === selected.accountId && grant.connectorKind === selected.connectorKind
    && grant.connectedAccountId === selected.connectedAccountId && grant.scope === selected.scope
    && Object.entries(grant.tools).every(([name, identity]) => selected.tools[name] === identity)
    && (selected.requiredTools ?? Object.keys(selected.tools)).every((name) => selected.tools[name] === grant.tools[name])
}

export function currentAmbientGrant(db: DatabaseSync, expected: AmbientGrant) {
  const live = getAmbientGrant(db, expected.id)
  if (live?.enabled && live.grantGeneration === expected.grantGeneration && sameAmbientSource(live, expected)) return live
}

function clearPrivateSource(db: DatabaseSync, id: string) {
  forgetPrivateRepositories(db, id)
  db.prepare('DELETE FROM watch_sources WHERE source_grant_id = ?').run(id)
  db.prepare('UPDATE ambient_source_grants SET backfill_json = NULL, ingest_claim_token = NULL, ingest_claim_until_ms = NULL, next_live_at_ms = NULL, next_backfill_at_ms = NULL, pending_upgrade_json = NULL WHERE id = ?').run(id)
  db.prepare('DELETE FROM ambient_spill WHERE source_grant_id = ?').run(id)
  db.prepare('DELETE FROM ambient_alerts WHERE source_grant_id = ?').run(id)
  if (ambientAlertsV3SchemaAvailable(db)) {
    db.prepare('DELETE FROM ambient_alert_themes WHERE source_grant_id = ?').run(id)
  }
  if (ambientV5SchemaAvailable(db)) {
    db.prepare('DELETE FROM watch_links WHERE from_grant_id = ? OR to_grant_id = ?').run(id, id)
  }
  db.prepare(`
    UPDATE watch_items SET status = 'dismissed', title = '', user_context_anchor = '[]', public_snapshot_json = NULL,
      claim_token = NULL, claim_until_ms = NULL WHERE source_grant_id = ?
  `).run(id)
}

export function reconcileAmbientSources(db: DatabaseSync, sources: AmbientSource[], now: number) {
  const pending = new Map(sources.map((source) => [source.connectorKind + ':' + source.accountId, source]))
  return transaction(db, () => {
    let changed = false
    if (chatDreamRadarSchemaAvailable(db) && !db.prepare("SELECT 1 FROM ambient_source_grants WHERE connector_kind = 'chat' LIMIT 1").get()) {
      ensureChatAmbientGrant(db, 0)
      changed = true
    }
    for (const grant of ambientGrants(db)) {
      if (isChatAmbientGrant(grant)) continue
      const key = grant.connectorKind + ':' + grant.accountId
      const available = pending.get(key)
      const source = available && selectedSource(grant, available)
      pending.delete(key)
      if (available && source && compatibleAmbientSource(grant, available) && grant.lastStatus !== 'stale') {
        const upgrade = available.compatScopes?.[grant.scope] && (grant.enabled || grant.lastStatus === 'paused')
          ? JSON.stringify({ scope: available.scope, scopeHint: available.scopeHint }) : null
        const tools = toolJson(available.tools)
        const updated = db.prepare(`
          UPDATE ambient_source_grants SET pending_upgrade_json = ?, tool_versions_json = ?, granted_read_tools = ?, label = ?,
            ingest_claim_token = CASE WHEN tool_versions_json = ? THEN ingest_claim_token END,
            ingest_claim_until_ms = CASE WHEN tool_versions_json = ? THEN ingest_claim_until_ms END
          WHERE id = ? AND (pending_upgrade_json IS NOT ? OR tool_versions_json <> ? OR label <> ?)
        `).run(upgrade, tools, JSON.stringify(Object.keys(available.tools)), available.label, tools, tools,
          grant.id, upgrade, tools, available.label)
        changed ||= updated.changes > 0
        continue
      }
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

function advanceSourceGeneration(db: DatabaseSync, grant: AmbientGrant) {
  const args = [grant.id, grant.grantGeneration] as const
  db.prepare(`
    UPDATE watch_items SET grant_generation = grant_generation + 1, claim_token = NULL, claim_until_ms = NULL
    WHERE source_grant_id = ? AND grant_generation = ?
  `).run(...args)
  db.prepare('UPDATE ambient_spill SET grant_generation = grant_generation + 1 WHERE source_grant_id = ? AND grant_generation = ?').run(...args)
  db.prepare('UPDATE watch_sources SET grant_generation = grant_generation + 1 WHERE source_grant_id = ? AND grant_generation = ?').run(...args)
  if (ambientV5SchemaAvailable(db)) {
    db.prepare('UPDATE watch_links SET from_grant_generation = from_grant_generation + 1 WHERE from_grant_id = ? AND from_grant_generation = ?').run(...args)
    db.prepare('UPDATE watch_links SET to_grant_generation = to_grant_generation + 1 WHERE to_grant_id = ? AND to_grant_generation = ?').run(...args)
  }
}

function canChange(grant: AmbientGrant, action: AmbientGrantChange['action'], source?: AmbientSource) {
  if (isChatAmbientGrant(grant)) {
    if (action === 'enable') return grant.lastStatus === 'paused'
    if (action === 'pause') return grant.enabled
    return false
  }
  switch (action) {
    case 'backfill': return grant.enabled
    case 'approve': case 'approve_with_backfill': return ['invited', 'revoked'].includes(grant.lastStatus)
    case 'approve_restricted': return Boolean(source?.narrower) && ['invited', 'revoked'].includes(grant.lastStatus)
    case 'upgrade': return Boolean(source?.compatScopes?.[grant.scope]) && (grant.enabled || grant.lastStatus === 'paused')
    case 'enable': return grant.lastStatus === 'paused'
    case 'pause': return grant.enabled
    case 'revoke': return !['revoked', 'stale'].includes(grant.lastStatus)
    case 'restrict': return (grant.enabled || grant.lastStatus === 'paused') && Boolean(source?.narrower && grant.scope !== source.narrower.scope)
  }
}

export function changeAmbientGrant(db: DatabaseSync, id: string, change: AmbientGrantChange, now: number, source?: AmbientSource) {
  return transaction(db, () => {
    const grant = getAmbientGrant(db, id)
    const { action, includeBackfill } = change
    if (!grant || grant.grantGeneration !== change.grantGeneration || !canChange(grant, action, source)) return false
    if (action === 'backfill') {
      if (grant.backfillState?.status !== 'running') {
        db.prepare('UPDATE ambient_source_grants SET backfill_json = ?, next_backfill_at_ms = ?, updated_at_ms = ? WHERE id = ?')
          .run(JSON.stringify(newBackfill(grant.scope, now)), now, now, id)
      }
      return true
    }
    const approval = action === 'approve' || action === 'approve_with_backfill' || action === 'approve_restricted'
    const restricted = action === 'restrict' || action === 'approve_restricted'
    const upgrade = action === 'upgrade'
    const defaultApproval = action === 'approve_with_backfill' && grant.scope !== source?.narrower?.scope
    const target = restricted ? source?.narrower : upgrade || defaultApproval ? source : undefined
    const scope = target?.scope ?? grant.scope
    const scopeHint = restricted ? source?.narrower?.hint ?? grant.scopeHint : scope === source?.scope ? source.scopeHint : grant.scopeHint
    const revoke = action === 'revoke'
    if (action === 'restrict' && source?.narrower) {
      clearPrivateSource(db, id)
      updateSource(db, grant, { ...source, scope, scopeHint }, now)
      return true
    }
    const reset = revoke || restricted || upgrade
    if (revoke || restricted) clearPrivateSource(db, id)
    else if (!approval) advanceSourceGeneration(db, grant)
    const enabled = approval || action === 'enable' || (upgrade && grant.enabled)
    const status = revoke ? 'revoked' : enabled ? 'ready' : 'paused'
    const backfill = action === 'approve_with_backfill' || ((action === 'approve_restricted' || upgrade) && includeBackfill)
      ? (upgrade && grant.backfillState?.status === 'running' ? grant.backfillState : newBackfill(scope, now))
      : revoke || restricted ? undefined : grant.backfillState
    db.prepare(`
      UPDATE ambient_source_grants SET grant_generation = grant_generation + 1, enabled = ?, last_status = ?,
        allowed_scope_json = ?, scope_hint = ?, pending_upgrade_json = CASE WHEN ? THEN NULL ELSE pending_upgrade_json END,
        cursor_json = CASE WHEN ? THEN '{}' ELSE cursor_json END, backfill_json = ?,
        scope_started_at_ms = ?, next_live_at_ms = NULL, next_backfill_at_ms = ?,
        ingest_claim_token = NULL, ingest_claim_until_ms = NULL, last_sync_at_ms = NULL, updated_at_ms = ? WHERE id = ?
    `).run(Number(enabled), status, JSON.stringify(scope), scopeHint, Number(reset || action === 'approve_with_backfill'),
      Number(reset || approval), backfill ? JSON.stringify(backfill) : null, revoke ? null : approval || reset ? now : grant.scopeStartedAtMs,
      backfill?.status === 'running' ? now : null, now, id)
    if (isChatAmbientGrant(grant)) {
      bumpChatRadarDecisionRevision(db)
      if (chatFastRadarSchemaAvailable(db) && (action === 'pause' || action === 'enable')) {
        db.prepare("DELETE FROM chat_fast_radar_jobs WHERE status IN ('pending', 'running')").run()
      }
      if (action === 'enable' && chatDreamRadarSchemaAvailable(db)) {
        db.prepare(`
          INSERT OR IGNORE INTO memory_review_watermarks(session_id)
          SELECT DISTINCT session_id FROM messages
        `).run()
        db.prepare(`
          UPDATE memory_review_watermarks
          SET radar_dreamed_through_seq = max(
            radar_dreamed_through_seq,
            reviewed_through_seq,
            coalesce((SELECT max(m.seq) FROM messages m WHERE m.session_id = memory_review_watermarks.session_id), 0)
          )
        `).run()
        saveState(db, 'chat_radar_resumed_at_ms', String(now))
      }
    }
    return true
  })
}

export function ambientInteractive(db: DatabaseSync) {
  return Boolean(db.prepare("SELECT 1 FROM turns WHERE execution_status IN ('queued','running','cancelling') LIMIT 1").get())
}

export function ambientPrimaryInteractive(db: DatabaseSync, now: number, graceMs = 5 * 60_000) {
  return Boolean(db.prepare(`
    SELECT 1 FROM turns t
    WHERE t.execution_status IN ('queued','running','cancelling')
      AND NOT EXISTS (SELECT 1 FROM task_threads tt WHERE tt.session_id = t.session_id)
      AND t.started_at_ms > ?
    LIMIT 1
  `).get(now - graceMs))
}

export function recordAmbientReadFailure(db: DatabaseSync, grant: AmbientGrant, now: number) {
  return db.prepare(`
    UPDATE ambient_source_grants SET last_status = 'error', last_sync_at_ms = ?, updated_at_ms = ?
    WHERE id = ? AND grant_generation = ? AND enabled = 1 AND cursor_json = ? AND last_sync_at_ms IS ?
  `).run(now, now, grant.id, grant.grantGeneration, grant.cursor, grant.lastSyncAtMs).changes === 1
}
