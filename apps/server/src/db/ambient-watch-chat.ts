import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { WatchItem } from '@hachimi/protocol'
import {
  deleteRecallExchangeFts,
  invalidateCheckpointsForSuppressedExchanges,
  recordExchangeForgetSuppression,
} from './context-suppression.ts'
import { latestForgetRevision } from './memory-forget-chain.ts'
import { ambientV5SchemaAvailable } from './migration-ambient-v5.ts'
import { chatDreamRadarSchemaAvailable } from './migration-chat-dream-radar.ts'

export const chatInferredWatchLimit = 5
export const chatRadarSlotLimit = 4

export function normalizeChatSuppressionFingerprint(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\u3000]+/gu, ' ').trim()
}

export function chatWatchVisiblePredicate(watchAlias = 'w', grantAlias = 'g', forgetRevParam = '?'): string {
  return `(${grantAlias}.connector_kind <> 'chat' OR (${watchAlias}.forgotten_at_ms IS NULL AND ${watchAlias}.guard_checked_forget_revision >= ${forgetRevParam}))`
}

export function chatWatchVisibility(db: DatabaseSync, watchAlias = 'w', grantAlias = 'g'): {
  sql: string
  params: number[]
} {
  if (!chatDreamRadarSchemaAvailable(db)) {
    return { sql: '1 = 1', params: [] }
  }
  return {
    sql: chatWatchVisiblePredicate(watchAlias, grantAlias, '?'),
    params: [latestForgetRevision(db)],
  }
}

export function singleChatWatchVisibility(db: DatabaseSync, watchAlias?: string): {
  sql: string
  params: number[]
} {
  if (!chatDreamRadarSchemaAvailable(db)) {
    return { sql: '1 = 1', params: [] }
  }
  const prefix = watchAlias ? `${watchAlias}.` : ''
  return {
    sql: `(${prefix}forgotten_at_ms IS NULL AND ${prefix}guard_checked_forget_revision >= ?)`,
    params: [latestForgetRevision(db)],
  }
}

export function recordChatWatchSuppression(
  db: DatabaseSync,
  kind: 'dismiss' | 'forget',
  params: { fingerprint: string; entityKey?: string | null; titleHint?: string },
  now: number,
): boolean {
  if (!chatDreamRadarSchemaAvailable(db)) return false
  const fingerprint = normalizeChatSuppressionFingerprint(params.fingerprint)
    || normalizeChatSuppressionFingerprint(params.entityKey ?? '')
    || (kind === 'dismiss' ? normalizeChatSuppressionFingerprint(params.titleHint ?? '') : '')
  if (!fingerprint) return false
  const entityKey = params.entityKey ? normalizeChatSuppressionFingerprint(params.entityKey) || null : null
  const titleHint = kind === 'forget' ? '' : (params.titleHint ?? '').replace(/[\s\u3000]+/gu, ' ').trim().slice(0, 200)
  db.prepare(`
    INSERT INTO chat_radar_suppressions (id, kind, fingerprint, entity_key, title_hint, created_at_ms)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(kind, fingerprint) DO UPDATE SET
      entity_key = coalesce(excluded.entity_key, chat_radar_suppressions.entity_key),
      title_hint = CASE WHEN excluded.title_hint <> '' THEN excluded.title_hint ELSE chat_radar_suppressions.title_hint END,
      created_at_ms = excluded.created_at_ms
  `).run(randomUUID(), kind, fingerprint, entityKey, titleHint, now)
  return true
}

export function eraseForgottenWatchRow(db: DatabaseSync, watchId: string, now: number): boolean {
  const v43 = chatDreamRadarSchemaAvailable(db)
  const noticeMsgIds = v43
    ? (db.prepare('SELECT message_id FROM ambient_notices WHERE watch_id = ?').all(watchId) as Array<{ message_id: string }>)
      .map((row) => String(row.message_id))
      .filter(Boolean)
    : []
  db.prepare('DELETE FROM watch_sources WHERE watch_id = ?').run(watchId)
  if (ambientV5SchemaAvailable(db)) {
    db.prepare('DELETE FROM watch_links WHERE from_watch_id = ? OR to_watch_id = ?').run(watchId, watchId)
  }
  const updated = v43
    ? db.prepare(`
      UPDATE watch_items
      SET title = '',
          user_context_anchor = '[]',
          entity_id = '',
          resolved_public_query = '',
          public_search_query = NULL,
          public_snapshot_json = NULL,
          last_fingerprint = NULL,
          claim_token = NULL,
          claim_until_ms = NULL,
          status = 'dismissed',
          forgotten_at_ms = ?,
          updated_at_ms = ?
      WHERE id = ?
    `).run(now, now, watchId)
    : db.prepare(`
      UPDATE watch_items
      SET title = '',
          user_context_anchor = '[]',
          entity_id = '',
          resolved_public_query = '',
          public_search_query = CASE WHEN query_template = 'public_search' THEN '' ELSE NULL END,
          public_snapshot_json = NULL,
          last_fingerprint = NULL,
          claim_token = NULL,
          claim_until_ms = NULL,
          status = 'dismissed',
          updated_at_ms = ?
      WHERE id = ?
    `).run(now, watchId)
  if (v43) {
    db.prepare(`
      UPDATE ambient_notices
      SET suppressed_at_ms = coalesce(suppressed_at_ms, ?)
      WHERE watch_id = ?
    `).run(now, watchId)
    if (noticeMsgIds.length > 0) {
      deleteRecallExchangeFts(db, noticeMsgIds)
      for (const msgId of noticeMsgIds) {
        recordExchangeForgetSuppression(db, msgId, now)
      }
      invalidateCheckpointsForSuppressedExchanges(db, noticeMsgIds)
    }
  }
  return updated.changes > 0
}

export function activeChatInferredCount(db: DatabaseSync, now: number): number {
  if (!chatDreamRadarSchemaAvailable(db)) return 0
  const forgetRev = latestForgetRevision(db)
  return Number(db.prepare(`
    SELECT count(*) AS count
    FROM watch_items w
    JOIN ambient_source_grants g ON g.id = w.source_grant_id AND g.grant_generation = w.grant_generation
    WHERE w.origin IN ('chat_fast', 'chat_dream')
      AND w.approval_status = 'approved'
      AND w.status IN ('watching', 'notified')
      AND w.expires_at_ms > ?
      AND w.forgotten_at_ms IS NULL
      AND w.guard_checked_forget_revision >= ?
      AND trim(replace(w.title, char(12288), ' ')) <> ''
  `).get(now, forgetRev)?.count ?? 0)
}

export function evictOldestInferredChatWatch(db: DatabaseSync, now: number, grantId?: string): boolean {
  if (!chatDreamRadarSchemaAvailable(db)) return false
  const candidate = db.prepare(`
    SELECT id
    FROM watch_items
    WHERE origin IN ('chat_fast', 'chat_dream')
      AND approval_status = 'approved'
      AND status IN ('watching', 'notified')
      AND expires_at_ms > ?
      AND forgotten_at_ms IS NULL
      AND (claim_token IS NULL OR coalesce(claim_until_ms, 0) <= ?)
      AND trim(replace(title, char(12288), ' ')) <> ''
      ${grantId ? 'AND source_grant_id = ?' : ''}
    ORDER BY last_evidence_at_ms ASC, created_at_ms ASC, id ASC
    LIMIT 1
  `).get(...(grantId ? [now, now, grantId] : [now, now])) as { id?: string } | undefined
  if (!candidate?.id) return false
  const updated = db.prepare(`
    UPDATE watch_items
    SET status = 'dismissed',
        title = '',
        user_context_anchor = '[]',
        public_snapshot_json = NULL,
        claim_token = NULL,
        claim_until_ms = NULL,
        updated_at_ms = ?
    WHERE id = ?
  `).run(now, candidate.id)
  if (updated.changes !== 1) return false
  if (ambientV5SchemaAvailable(db)) {
    db.prepare('DELETE FROM watch_links WHERE from_watch_id = ? OR to_watch_id = ?').run(candidate.id, candidate.id)
  }
  return true
}

export function hasDuplicateLinkedPatrolNotice(
  db: DatabaseSync,
  watch: Pick<WatchItem, 'id' | 'entityKind' | 'entityId' | 'publicSearchQuery' | 'resolvedPublicQuery'>,
  fingerprint: string,
  now: number,
): boolean {
  if (!ambientV5SchemaAvailable(db)) return false
  const v43 = chatDreamRadarSchemaAvailable(db)
  const vis = chatWatchVisibility(db, 'lw', 'lg')
  const rows = db.prepare(`
    SELECT
      n.fingerprint,
      m.created_at_ms,
      lw.entity_kind,
      lw.entity_id,
      lw.public_search_query,
      lw.resolved_public_query
    FROM watch_links l
    JOIN watch_items lw ON lw.id = CASE WHEN l.from_watch_id = ? THEN l.to_watch_id ELSE l.from_watch_id END
    JOIN ambient_source_grants lg ON lg.id = lw.source_grant_id AND lg.grant_generation = lw.grant_generation
    JOIN ambient_notices n ON n.watch_id = lw.id AND n.grant_generation = lw.grant_generation
    JOIN messages m ON m.id = n.message_id
    WHERE (l.from_watch_id = ? OR l.to_watch_id = ?)
      AND lg.enabled = 1
      AND lg.last_status NOT IN ('paused', 'revoked', 'stale')
      AND lw.approval_status = 'approved'
      AND lw.status IN ('watching', 'notified')
      AND lw.expires_at_ms > ?
      AND ${vis.sql}
      ${v43 ? 'AND n.suppressed_at_ms IS NULL' : ''}
  `).all(watch.id, watch.id, watch.id, now, ...vis.params) as Array<{
    fingerprint: string
    created_at_ms: number
    entity_kind: string
    entity_id: string
    public_search_query: string | null
    resolved_public_query: string
  }>
  if (rows.length === 0) return false
  const normEntity = normalizeChatSuppressionFingerprint(watch.entityId)
  const normQuery = watch.publicSearchQuery ? normalizeChatSuppressionFingerprint(watch.publicSearchQuery) : ''
  const normResolved = normalizeChatSuppressionFingerprint(watch.resolvedPublicQuery)
  const windowStart = now - 12 * 3_600_000
  return rows.some((row) => {
    if (row.fingerprint === fingerprint) return true
    if (row.created_at_ms < windowStart) return false
    if (row.entity_kind === watch.entityKind && normalizeChatSuppressionFingerprint(row.entity_id) === normEntity) return true
    if (normQuery && row.public_search_query && normalizeChatSuppressionFingerprint(row.public_search_query) === normQuery) return true
    return Boolean(normResolved && normalizeChatSuppressionFingerprint(row.resolved_public_query) === normResolved)
  })
}
