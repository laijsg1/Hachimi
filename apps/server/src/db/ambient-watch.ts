import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { WatchItem } from '@hachimi/protocol'
import { watchItemSchema } from '@hachimi/protocol'
import { z } from 'zod'
import { currentAmbientGrant, getAmbientGrant } from './ambient.ts'
import type { AmbientGrant } from './ambient.ts'
import { settleContextEntry } from './context-archive.ts'
import { transaction } from './database.ts'
import { insertOutbox } from './outbox.ts'
import { insertMessage } from './sessions.ts'

export const watchInterval = 1_800_000
const watchLifetime = 30 * 86_400_000
const claimLifetime = 60_000

type Question = Pick<WatchItem, 'kind' | 'title' | 'entityKind' | 'entityId' | 'queryTemplate' | 'resolvedPublicQuery' | 'publicSearchQuery' | 'approvalStatus'>
  & { userContextAnchor: string }
export type AmbientObject = { id: string; version: string; summary: string; question?: Question }
export type AmbientPage = { cursor: string; objects: AmbientObject[] }
type Snapshot = { version: string; text: string }
const anchorSchema = z.union([z.string(), z.array(z.string()).transform((questions) => questions.join('\n'))])

function watchView(row: Record<string, unknown>) {
  return watchItemSchema.parse({
    id: row.id, sourceGrantId: row.source_grant_id, title: row.title, kind: row.kind, entityKind: row.entity_kind,
    entityId: row.entity_id, queryTemplate: row.query_template, resolvedPublicQuery: row.resolved_public_query,
    ...(typeof row.public_search_query === 'string' && { publicSearchQuery: row.public_search_query }),
    approvalStatus: row.approval_status, status: row.status, expiresAtMs: row.expires_at_ms,
    nextCheckAtMs: row.next_check_at_ms, lastCheckedAtMs: row.last_checked_at_ms,
  })
}

export function ambientWatches(db: DatabaseSync, now: number) {
  return db.prepare(`
    SELECT w.* FROM watch_items w JOIN ambient_source_grants g ON g.id = w.source_grant_id
      AND g.grant_generation = w.grant_generation WHERE w.status NOT IN ('resolved','dismissed') AND w.expires_at_ms > ?
    ORDER BY w.created_at_ms DESC, w.id
  `).all(now).map(watchView)
}

function writeObject(db: DatabaseSync, grant: AmbientGrant, object: AmbientObject, now: number) {
  db.prepare(`
    INSERT INTO ambient_spill VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(source_grant_id, source_object_id) DO UPDATE SET source_object_version = excluded.source_object_version,
      grant_generation = excluded.grant_generation, summary = excluded.summary, updated_at_ms = excluded.updated_at_ms
    WHERE ambient_spill.source_object_version <> excluded.source_object_version
  `).run(grant.id, object.id, object.version, grant.grantGeneration, object.summary, now)
  const { question } = object
  if (!question) {
    db.prepare(`
      UPDATE watch_items SET status = 'resolved', claim_token = NULL, claim_until_ms = NULL, updated_at_ms = ?
      WHERE source_grant_id = ? AND source_object_id = ? AND grant_generation = ?
        AND source_object_version <> ? AND status IN ('watching','notified')
    `).run(now, grant.id, object.id, grant.grantGeneration, object.version)
    return
  }
  db.prepare(`
    INSERT INTO watch_items (id, source_grant_id, source_object_id, source_object_version, grant_generation, kind, title,
      user_context_anchor, entity_kind, entity_id, query_template, resolved_public_query, public_search_query, approval_status, check_interval_ms,
      next_check_at_ms, status, expires_at_ms, created_at_ms, updated_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'watching', ?, ?, ?)
    ON CONFLICT(source_grant_id, source_object_id) DO UPDATE SET
      id = watch_items.id, source_object_version = excluded.source_object_version, grant_generation = excluded.grant_generation,
      kind = excluded.kind, title = excluded.title, user_context_anchor = excluded.user_context_anchor,
      entity_kind = excluded.entity_kind, entity_id = excluded.entity_id, query_template = excluded.query_template,
      resolved_public_query = excluded.resolved_public_query, public_search_query = excluded.public_search_query,
      approval_status = excluded.approval_status, status = 'watching',
      last_fingerprint = NULL, public_snapshot_json = NULL, claim_token = NULL, claim_until_ms = NULL,
      last_checked_at_ms = NULL, next_check_at_ms = excluded.next_check_at_ms,
      expires_at_ms = excluded.expires_at_ms, updated_at_ms = excluded.updated_at_ms
    WHERE watch_items.grant_generation <> excluded.grant_generation OR
      (watch_items.source_object_version <> excluded.source_object_version AND watch_items.status <> 'dismissed')
  `).run(randomUUID(), grant.id, object.id, object.version, grant.grantGeneration, question.kind, question.title,
    JSON.stringify(question.userContextAnchor), question.entityKind, question.entityId, question.queryTemplate, question.resolvedPublicQuery,
    question.publicSearchQuery ?? null, question.approvalStatus, watchInterval, now, now + watchLifetime, now, now)
}

export function commitAmbientPage(db: DatabaseSync, grant: AmbientGrant, { cursor, objects }: AmbientPage, now: number) {
  return transaction(db, () => {
    const live = currentAmbientGrant(db, grant)
    if (!live || live.cursor !== grant.cursor || live.lastSyncAtMs !== grant.lastSyncAtMs) return false
    for (const object of objects) writeObject(db, grant, object, now)
    db.prepare("UPDATE ambient_source_grants SET cursor_json = ?, last_sync_at_ms = ?, last_status = 'synced', updated_at_ms = ? WHERE id = ?")
      .run(cursor, now, now, grant.id)
    return true
  })
}

function liveWatchGrant(db: DatabaseSync, watchId: string, now: number, enabled = true) {
  const row = db.prepare(`
    SELECT w.source_grant_id FROM watch_items w JOIN ambient_source_grants g ON g.id = w.source_grant_id
      AND g.grant_generation = w.grant_generation
    WHERE w.id = ? AND w.status IN ('watching','notified') AND w.expires_at_ms > ? AND (g.enabled OR ? = 0)
  `).get(watchId, now, Number(enabled))
  if (typeof row?.source_grant_id === 'string') return getAmbientGrant(db, row.source_grant_id)
}

export function approvalGrant(db: DatabaseSync, id: string, now: number) {
  return liveWatchGrant(db, id, now)
}

export function changeWatch(db: DatabaseSync, id: string, now: number, publicQuery?: string) {
  return transaction(db, () => {
    if (!liveWatchGrant(db, id, now, publicQuery !== undefined)) return false
    if (publicQuery === undefined) {
      return db.prepare(`
        UPDATE watch_items SET status = 'dismissed', claim_token = NULL, claim_until_ms = NULL, updated_at_ms = ? WHERE id = ?
      `).run(now, id).changes === 1
    }
    return db.prepare(`
      UPDATE watch_items SET approval_status = 'approved', next_check_at_ms = ?, updated_at_ms = ?
      WHERE id = ? AND approval_status = 'pending_approval' AND resolved_public_query = ?
    `).run(now, now, id, publicQuery).changes === 1
  })
}

const due = `
  w.status IN ('watching','notified') AND w.approval_status = 'approved' AND g.enabled = 1
  AND g.grant_generation = w.grant_generation AND w.expires_at_ms > ?
  AND coalesce(w.claim_until_ms, 0) <= ? AND w.next_check_at_ms <= ?
  AND coalesce(w.last_checked_at_ms + w.check_interval_ms * ?, 0) <= ?
`

export function hasDueWatch(db: DatabaseSync, now: number) {
  return Boolean(db.prepare(`SELECT 1 FROM watch_items w JOIN ambient_source_grants g ON g.id = w.source_grant_id WHERE ${due} LIMIT 1`)
    .get(now, now, now, 1, now))
}

export function claimAmbientWatch(db: DatabaseSync, now: number, multiplier: number) {
  return transaction(db, () => {
    const row = db.prepare(`
      SELECT w.* FROM watch_items w JOIN ambient_source_grants g ON g.id = w.source_grant_id WHERE ${due}
      ORDER BY w.next_check_at_ms, w.id LIMIT 1
    `).get(now, now, now, multiplier, now)
    if (!row) return
    const watch = watchView(row)
    const grant = getAmbientGrant(db, watch.sourceGrantId)!
    const token = randomUUID()
    db.prepare('UPDATE watch_items SET claim_token = ?, claim_until_ms = ? WHERE id = ?').run(token, now + claimLifetime, watch.id)
    return { watch, grant, token, priorFingerprint: typeof row.last_fingerprint === 'string' ? row.last_fingerprint : null,
      interval: z.int().parse(row.check_interval_ms),
      userContextAnchor: anchorSchema.parse(JSON.parse(String(row.user_context_anchor))),
      priorSnapshot: typeof row.public_snapshot_json === 'string' ? z.object({ version: z.string(), text: z.string() })
        .parse(JSON.parse(row.public_snapshot_json)) : undefined }
  })
}

export type AmbientClaim = NonNullable<ReturnType<typeof claimAmbientWatch>>

export function ambientClaimLive(db: DatabaseSync, claim: AmbientClaim, now: number) {
  return Boolean(currentAmbientGrant(db, claim.grant) && db.prepare(`
    SELECT 1 FROM watch_items WHERE id = ? AND claim_token = ? AND claim_until_ms > ? AND expires_at_ms > ?
      AND approval_status = 'approved' AND status IN ('watching','notified') AND last_fingerprint IS ?
      AND query_template = ? AND entity_kind = ? AND entity_id = ? AND resolved_public_query = ? AND public_search_query IS ?
  `).get(claim.watch.id, claim.token, now, now, claim.priorFingerprint, claim.watch.queryTemplate, claim.watch.entityKind,
    claim.watch.entityId, claim.watch.resolvedPublicQuery, claim.watch.publicSearchQuery ?? null))
}

export function releaseAmbientClaim(db: DatabaseSync, claim: AmbientClaim, retryAt: number) {
  db.prepare(`
    UPDATE watch_items SET next_check_at_ms = ?, claim_token = NULL, claim_until_ms = NULL WHERE id = ? AND claim_token = ?
  `).run(retryAt, claim.watch.id, claim.token)
}

export function commitAmbientCheck(db: DatabaseSync, claim: AmbientClaim, now: number, sessionId: string,
  result?: { snapshot: Snapshot; fingerprint: string; text?: string },
) {
  return transaction(db, () => {
    if (!ambientClaimLive(db, claim, now)) return
    const { watch, grant } = claim
    const fingerprint = result?.fingerprint ?? claim.priorFingerprint
    const text = result?.text
    const publish = Boolean(claim.priorSnapshot && text && fingerprint && fingerprint !== claim.priorFingerprint && !db.prepare(`
      SELECT 1 FROM ambient_notices WHERE watch_id = ? AND fingerprint = ?
    `).get(watch.id, fingerprint))
    const updated = db.prepare(`
      UPDATE watch_items SET last_fingerprint = ?, public_snapshot_json = coalesce(?, public_snapshot_json),
        claim_token = NULL, claim_until_ms = NULL, status = CASE WHEN ? THEN 'notified' ELSE status END,
        last_checked_at_ms = ?, next_check_at_ms = ?, updated_at_ms = ?
      WHERE id = ? AND claim_token = ? AND last_fingerprint IS ?
    `).run(fingerprint, result ? JSON.stringify(result.snapshot) : null, Number(publish), now, now + claim.interval, now,
      watch.id, claim.token, claim.priorFingerprint)
    if (!updated.changes) return
    if (!publish || !text || !fingerprint) return {}
    const message = insertMessage(db, {
      id: randomUUID(), sessionId, turnId: null, localId: null, role: 'assistant', text, attachments: [], createdAtMs: now,
    })
    settleContextEntry(db, sessionId, message.id, now, 'heartbeat')
    db.prepare('INSERT INTO ambient_notices VALUES (?, ?, ?, ?)').run(message.id, watch.id, grant.grantGeneration, fingerprint)
    insertOutbox(db, { kind: 'ambient', sessionId, dedupeKey: message.id, now, payload: { messageId: message.id } })
    return { message }
  })
}

export function ambientNoticeGrant(db: DatabaseSync, messageId: string, now: number) {
  const row = db.prepare(`
    SELECT w.id FROM ambient_notices n JOIN watch_items w ON w.id = n.watch_id
    WHERE n.message_id = ? AND n.grant_generation = w.grant_generation AND w.approval_status = 'approved'
  `).get(messageId)
  if (typeof row?.id === 'string') return liveWatchGrant(db, row.id, now)
}
