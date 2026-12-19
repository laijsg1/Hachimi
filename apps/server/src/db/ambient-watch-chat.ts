import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { WatchItem } from '@hachimi/protocol'
import {
  chatTopicKeyMaxLength,
  formatTopicHashSuppression,
  hashChatTopicKey,
  normalizeChatTopicKey,
} from './chat-dream-topic-hash.ts'
import {
  deleteRecallExchangeFts,
  invalidateCheckpointsForSuppressedExchanges,
  recordExchangeForgetSuppression,
  scrubForgottenNoticeDerivedData,
} from './context-suppression.ts'
import { latestForgetRevision } from './memory-forget-chain.ts'
import { ambientV5SchemaAvailable } from './migration-ambient-v5.ts'
import { chatDreamRadarSchemaAvailable } from './migration-chat-dream-radar.ts'
import { patrolLifecycleSchemaAvailable } from './migration-patrol-lifecycle.ts'
import { watchLifecycleBoundarySchemaAvailable } from './migration-watch-lifecycle-boundary.ts'

export {
  chatTopicKeyMaxLength,
  formatTopicHashSuppression,
  hashChatTopicKey,
  normalizeChatTopicKey,
}

export const chatInferredWatchLimit = 5
export const chatRadarSlotLimit = 4

export function normalizeChatSuppressionFingerprint(text: string, maxLength?: number): string {
  const normalized = text.normalize('NFKC').toLowerCase().replace(/[\s\u3000]+/gu, ' ').trim()
  return maxLength !== undefined ? normalized.slice(0, maxLength).trim() : normalized
}

export function recordCandidateTopicHashSuppression(
  db: DatabaseSync,
  rawTopicKeyOrHash: string,
  now: number,
  alreadyHashed = false,
): boolean {
  if (!chatDreamRadarSchemaAvailable(db)) return false
  const fingerprint = formatTopicHashSuppression(rawTopicKeyOrHash, alreadyHashed)
  if (!fingerprint) return false
  db.prepare(`
    INSERT INTO chat_radar_suppressions (id, kind, fingerprint, entity_key, title_hint, created_at_ms)
    VALUES (?, 'forget', ?, NULL, '', ?)
    ON CONFLICT(kind, fingerprint) DO UPDATE SET
      created_at_ms = excluded.created_at_ms
  `).run(randomUUID(), fingerprint, now)
  return true
}

export function isCandidateTopicKeySuppressed(db: DatabaseSync, rawTopicKey: string): boolean {
  if (!chatDreamRadarSchemaAvailable(db)) return false
  const normTopicKey = normalizeChatTopicKey(rawTopicKey)
  const normFull = normalizeChatSuppressionFingerprint(rawTopicKey)
  if (!normTopicKey && !normFull) return false
  if (
    db.prepare(`
      SELECT 1 FROM chat_interest_candidates
      WHERE status = 'suppressed' AND topic_key IN (?, ?)
      LIMIT 1
    `).get(normTopicKey, normFull)
  ) {
    return true
  }
  const hashFp = formatTopicHashSuppression(rawTopicKey)
  const candidates = [...new Set([hashFp, normTopicKey, normFull].filter(Boolean))]
  if (candidates.length === 0) return false
  return Boolean(
    db.prepare(`
      SELECT 1 FROM chat_radar_suppressions
      WHERE kind = 'forget' AND fingerprint IN (SELECT value FROM json_each(?))
      LIMIT 1
    `).get(JSON.stringify(candidates)),
  )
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

export function purgeMatchingDismissSuppressions(
  db: DatabaseSync,
  params: { fingerprint?: string | null; entityKey?: string | null; title?: string | null },
): number {
  if (!chatDreamRadarSchemaAvailable(db)) return 0
  const keys = new Set<string>()
  for (const raw of [params.fingerprint, params.entityKey, params.title]) {
    if (typeof raw !== 'string') continue
    const norm = normalizeChatSuppressionFingerprint(raw)
    if (norm) keys.add(norm)
    const colonIdx = norm.indexOf(':')
    if (colonIdx > 0 && colonIdx + 1 < norm.length) {
      keys.add(norm.slice(colonIdx + 1))
    }
  }
  if (keys.size === 0) return 0
  const rows = db.prepare(`
    SELECT id, fingerprint, entity_key, title_hint
    FROM chat_radar_suppressions
    WHERE kind = 'dismiss'
  `).all() as Array<{ id: string; fingerprint: string; entity_key: string | null; title_hint: string }>
  const del = db.prepare("DELETE FROM chat_radar_suppressions WHERE id = ? AND kind = 'dismiss'")
  let deleted = 0
  for (const row of rows) {
    const fp = normalizeChatSuppressionFingerprint(row.fingerprint)
    const ek = row.entity_key ? normalizeChatSuppressionFingerprint(row.entity_key) : ''
    const ekSuffix = ek.includes(':') ? ek.slice(ek.indexOf(':') + 1) : ''
    const th = row.title_hint ? normalizeChatSuppressionFingerprint(row.title_hint) : ''
    if (
      (fp && keys.has(fp))
      || (ek && keys.has(ek))
      || (ekSuffix && keys.has(ekSuffix))
      || (th && keys.has(th))
    ) {
      deleted += Number(del.run(row.id).changes ?? 0)
    }
  }
  return deleted
}

export function eraseForgottenWatchRow(db: DatabaseSync, watchId: string, now: number): boolean {
  const v43 = chatDreamRadarSchemaAvailable(db)
  const priorRow = v43
    ? db.prepare('SELECT entity_kind, entity_id, public_search_query, title FROM watch_items WHERE id = ?').get(watchId) as {
      entity_kind?: string; entity_id?: string; public_search_query?: string | null; title?: string
    } | undefined
    : undefined
  if (priorRow) {
    const entityKey = priorRow.entity_kind && priorRow.entity_id
      ? `${priorRow.entity_kind}:${priorRow.entity_id}`
      : null
    purgeMatchingDismissSuppressions(db, {
      fingerprint: priorRow.public_search_query ?? priorRow.entity_id ?? priorRow.title ?? null,
      entityKey,
      title: priorRow.title ?? null,
    })
  }
  const noticeMsgIds = v43
    ? (db.prepare('SELECT message_id FROM ambient_notices WHERE watch_id = ?').all(watchId) as Array<{ message_id: string }>)
      .map((row) => String(row.message_id))
      .filter(Boolean)
    : []
  db.prepare('DELETE FROM watch_sources WHERE watch_id = ?').run(watchId)
  if (ambientV5SchemaAvailable(db)) {
    db.prepare('DELETE FROM watch_links WHERE from_watch_id = ? OR to_watch_id = ?').run(watchId, watchId)
  }
  const v47 = patrolLifecycleSchemaAvailable(db)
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
          ${v47 ? "first_poll_policy = 'baseline_only'," : ''}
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
      scrubForgottenNoticeDerivedData(db, noticeMsgIds)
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

export function evictOldestInferredChatWatch(
  db: DatabaseSync,
  now: number,
  grantId?: string,
  onEvictedWatchId?: (watchId: string) => void,
): boolean {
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
  const boundarySql = watchLifecycleBoundarySchemaAvailable(db)
    ? ', resolved_boundary_ms = max(coalesce(last_evidence_at_ms, 0), created_at_ms)'
    : ''
  const updated = db.prepare(`
    UPDATE watch_items
    SET status = 'dismissed',
        title = '',
        user_context_anchor = '[]',
        public_snapshot_json = NULL,
        claim_token = NULL,
        claim_until_ms = NULL,
        updated_at_ms = ?${boundarySql}
    WHERE id = ?
  `).run(now, candidate.id)
  if (updated.changes !== 1) return false
  if (ambientV5SchemaAvailable(db)) {
    db.prepare('DELETE FROM watch_links WHERE from_watch_id = ? OR to_watch_id = ?').run(candidate.id, candidate.id)
  }
  onEvictedWatchId?.(candidate.id)
  return true
}

export function hasDuplicateLinkedPatrolNotice(
  db: DatabaseSync,
  watch: Pick<WatchItem, 'id'>,
  fingerprint: string,
  now: number,
): boolean {
  if (!ambientV5SchemaAvailable(db)) return false
  const v43 = chatDreamRadarSchemaAvailable(db)
  const vis = chatWatchVisibility(db, 'lw', 'lg')
  return Boolean(db.prepare(`
    SELECT 1
    FROM watch_links l
    JOIN watch_items lw ON lw.id = CASE WHEN l.from_watch_id = ? THEN l.to_watch_id ELSE l.from_watch_id END
    JOIN ambient_source_grants lg ON lg.id = lw.source_grant_id AND lg.grant_generation = lw.grant_generation
    JOIN ambient_notices n ON n.watch_id = lw.id AND n.grant_generation = lw.grant_generation
    WHERE (l.from_watch_id = ? OR l.to_watch_id = ?)
      AND lg.enabled = 1
      AND lg.last_status NOT IN ('paused', 'revoked', 'stale')
      AND lw.approval_status = 'approved'
      AND lw.status IN ('watching', 'notified')
      AND lw.expires_at_ms > ?
      AND n.fingerprint = ?
      AND n.fingerprint NOT LIKE 'retired:%'
      AND ${vis.sql}
      ${v43 ? 'AND n.suppressed_at_ms IS NULL' : ''}
    LIMIT 1
  `).get(watch.id, watch.id, watch.id, now, fingerprint, ...vis.params))
}
