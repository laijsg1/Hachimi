import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { WatchItem } from '@hachimi/protocol'
import {
  activeChatInferredCount,
  chatInferredWatchLimit,
  chatWatchVisibility,
  evictOldestInferredChatWatch,
  normalizeChatSuppressionFingerprint,
} from './ambient-watch-chat.ts'
import { canonicalCrossSourceEntityKey } from './ambient-watch-links.ts'
import { watchLimitPerGrant, watchLimitTotal } from './ambient-watch.ts'
import { parseAnchorText } from './chat-dream-corpus.ts'
import { limitBytes } from './context-text.ts'
import {
  recordCapacityBlocked,
  recordTelemetryDrop,
} from '../memory-pipeline-telemetry.ts'
import type { AttemptTelemetryBuffer, WatchCapacityBlockReason } from '../memory-pipeline-telemetry.ts'
import { ambientV5SchemaAvailable } from './migration-ambient-v5.ts'
import { chatDreamRadarSchemaAvailable } from './migration-chat-dream-radar.ts'

export const chatCandidateTtlMs = 45 * 86_400_000
export const chatWatchLifetimeMs = 30 * 86_400_000
export const chatWatchCheckIntervalMs = 1_800_000
export const chatMaxEvidencePerCandidate = 8
export const chatMaxNewWatchesPerDream = 2
export const nonBlankWTitleSql = "trim(replace(w.title, char(12288), ' ')) <> ''"

export type ResolvedChatWatchPlan = Pick<
  WatchItem,
  'kind' | 'title' | 'entityKind' | 'entityId' | 'queryTemplate' | 'resolvedPublicQuery' | 'publicSearchQuery'
> & {
  userContextAnchor: string
  mergeIntoWatchId?: string
  linkToWatchId?: string
  linkReason?: string
}

export type ChatWatchResolution = {
  watchId: string
  basis: 'explicit_resolution'
  evidenceMessageIds: string[]
}

function findMatchingActiveChatWatch(
  db: DatabaseSync,
  grantId: string,
  grantGeneration: number,
  plan: ResolvedChatWatchPlan,
  now: number,
): string | undefined {
  if (plan.mergeIntoWatchId) {
    const row = db.prepare(`
      SELECT id FROM watch_items
      WHERE id = ? AND source_grant_id = ? AND grant_generation = ?
        AND status IN ('watching', 'notified') AND expires_at_ms > ? AND forgotten_at_ms IS NULL
    `).get(plan.mergeIntoWatchId, grantId, grantGeneration, now)
    if (row?.id) return String(row.id)
  }
  const activeRows = db.prepare(`
    SELECT id, entity_kind, entity_id, public_search_query, title
    FROM watch_items
    WHERE source_grant_id = ? AND grant_generation = ?
      AND status IN ('watching', 'notified') AND expires_at_ms > ? AND forgotten_at_ms IS NULL
      AND trim(replace(title, char(12288), ' ')) <> ''
    ORDER BY created_at_ms ASC, id ASC
  `).all(grantId, grantGeneration, now) as Array<{
    id: string
    entity_kind: string
    entity_id: string
    public_search_query: string | null
    title: string
  }>
  const normEntity = normalizeChatSuppressionFingerprint(plan.entityId)
  const normQuery = normalizeChatSuppressionFingerprint(plan.publicSearchQuery ?? '')
  const planCanonical = plan.entityKind !== 'discussion'
    ? canonicalCrossSourceEntityKey(plan.entityKind, plan.entityId)
    : undefined
  for (const row of activeRows) {
    if (row.entity_kind === plan.entityKind && normalizeChatSuppressionFingerprint(row.entity_id) === normEntity) {
      return row.id
    }
    if (planCanonical?.id && row.entity_kind !== 'discussion') {
      const rowCanonical = canonicalCrossSourceEntityKey(row.entity_kind, row.entity_id)
      if (rowCanonical.group === planCanonical.group && rowCanonical.id === planCanonical.id) {
        return row.id
      }
    }
    if (normQuery && row.public_search_query && normalizeChatSuppressionFingerprint(row.public_search_query) === normQuery) {
      return row.id
    }
  }
  return undefined
}

function linkChatWatchToExternal(
  db: DatabaseSync,
  chatGrantId: string,
  chatGrantGen: number,
  chatWatchId: string,
  plan: ResolvedChatWatchPlan,
  now: number,
) {
  if (!ambientV5SchemaAvailable(db)) return
  const v43 = chatDreamRadarSchemaAvailable(db)
  const vis = chatWatchVisibility(db, 'w', 'g')
  const targets = new Map<string, { id: string; grantId: string; grantGen: number; reason: string }>()
  if (plan.linkToWatchId) {
    const explicit = db.prepare(`
      SELECT w.id, w.source_grant_id, w.grant_generation
      FROM watch_items w
      JOIN ambient_source_grants g ON g.id = w.source_grant_id AND g.grant_generation = w.grant_generation
      WHERE w.id = ? AND w.source_grant_id <> ? AND g.enabled = 1 AND g.last_status NOT IN ('paused', 'revoked', 'stale')
        AND w.approval_status IN ('approved', 'pending_approval') AND w.status IN ('watching', 'notified') AND w.expires_at_ms > ?
        AND ${nonBlankWTitleSql}
        ${v43 ? 'AND w.forgotten_at_ms IS NULL' : ''}
        AND ${vis.sql}
    `).get(plan.linkToWatchId, chatGrantId, now, ...vis.params) as { id?: string; source_grant_id?: string; grant_generation?: number } | undefined
    if (explicit?.id && explicit.source_grant_id) {
      targets.set(explicit.id, {
        id: explicit.id,
        grantId: explicit.source_grant_id,
        grantGen: Number(explicit.grant_generation),
        reason: (plan.linkReason ?? 'same_topic').slice(0, 240),
      })
    }
  }
  if (plan.entityKind !== 'discussion') {
    const planCanonical = canonicalCrossSourceEntityKey(plan.entityKind, plan.entityId)
    const normQuery = normalizeChatSuppressionFingerprint(plan.publicSearchQuery ?? '')
    const candidates = db.prepare(`
      SELECT w.id, w.source_grant_id, w.grant_generation, w.entity_kind, w.entity_id, w.public_search_query
      FROM watch_items w
      JOIN ambient_source_grants g ON g.id = w.source_grant_id AND g.grant_generation = w.grant_generation
      WHERE w.source_grant_id <> ? AND g.enabled = 1 AND g.last_status NOT IN ('paused', 'revoked', 'stale')
        AND w.approval_status IN ('approved', 'pending_approval') AND w.status IN ('watching', 'notified') AND w.expires_at_ms > ?
        AND ${nonBlankWTitleSql}
        ${v43 ? 'AND w.forgotten_at_ms IS NULL' : ''}
        AND ${vis.sql}
      ORDER BY w.created_at_ms ASC, w.id ASC
    `).all(chatGrantId, now, ...vis.params) as Array<{
      id: string; source_grant_id: string; grant_generation: number
      entity_kind: string; entity_id: string; public_search_query: string | null
    }>
    for (const c of candidates) {
      if (targets.has(c.id)) continue
      const candCanonical = canonicalCrossSourceEntityKey(c.entity_kind, c.entity_id)
      const entityMatch = Boolean(planCanonical.id && candCanonical.group === planCanonical.group && candCanonical.id === planCanonical.id)
      const queryMatch = Boolean(normQuery && c.public_search_query && normalizeChatSuppressionFingerprint(c.public_search_query) === normQuery)
      if (entityMatch || queryMatch) {
        targets.set(c.id, {
          id: c.id,
          grantId: c.source_grant_id,
          grantGen: c.grant_generation,
          reason: (plan.linkReason ?? 'same_entity').slice(0, 240),
        })
      }
    }
  }
  if (targets.size === 0) return
  const upsert = db.prepare(`
    INSERT INTO watch_links (
      from_watch_id, to_watch_id, from_grant_id, from_grant_generation,
      to_grant_id, to_grant_generation, reason, created_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(from_watch_id, to_watch_id) DO UPDATE SET
      from_grant_generation = excluded.from_grant_generation,
      to_grant_generation = excluded.to_grant_generation,
      reason = excluded.reason
  `)
  for (const t of targets.values()) {
    upsert.run(chatWatchId, t.id, chatGrantId, chatGrantGen, t.grantId, t.grantGen, t.reason, now)
  }
}

function writeChatWatchSources(
  db: DatabaseSync,
  grantId: string,
  grantGeneration: number,
  watchId: string,
  evidenceMessageIds: readonly string[],
  now: number,
) {
  const upsertSource = db.prepare(`
    INSERT INTO watch_sources (source_grant_id, source_object_id, watch_id, source_object_version, grant_generation, updated_at_ms)
    VALUES (?, ?, ?, '1', ?, ?)
    ON CONFLICT(source_grant_id, source_object_id, watch_id) DO UPDATE SET
      grant_generation = excluded.grant_generation,
      updated_at_ms = excluded.updated_at_ms
  `)
  for (const msgId of evidenceMessageIds) {
    upsertSource.run(grantId, `chat_msg:${msgId}`, watchId, grantGeneration, now)
  }
}

function activeChatWatchCounts(db: DatabaseSync, grantId: string, grantGeneration: number, now: number) {
  const grantApproved = Number(db.prepare(`
    SELECT count(*) AS cnt FROM watch_items
    WHERE source_grant_id = ? AND grant_generation = ? AND approval_status = 'approved'
      AND status IN ('watching', 'notified') AND expires_at_ms > ?
      AND forgotten_at_ms IS NULL AND trim(replace(title, char(12288), ' ')) <> ''
  `).get(grantId, grantGeneration, now)?.cnt ?? 0)
  const totalApproved = Number(db.prepare(`
    SELECT count(*) AS cnt FROM watch_items w
    JOIN ambient_source_grants g ON g.id = w.source_grant_id AND g.grant_generation = w.grant_generation
    WHERE w.approval_status = 'approved' AND w.status IN ('watching', 'notified') AND w.expires_at_ms > ?
      AND w.forgotten_at_ms IS NULL AND ${nonBlankWTitleSql}
  `).get(now)?.cnt ?? 0)
  return { grantApproved, totalApproved }
}

export function upsertOrMergeChatWatch(
  db: DatabaseSync,
  params: {
    grantId: string
    grantGeneration: number
    origin: 'explicit' | 'chat_fast' | 'chat_dream'
    plan: ResolvedChatWatchPlan
    evidenceMessageIds: readonly string[]
    lastEvidenceAtMs: number
    forgetRevision: number
    now: number
    allowNewWatch: boolean
    candidateId?: string
    telemetry?: AttemptTelemetryBuffer
  },
): { watchId: string; created: boolean } | undefined {
  const {
    grantId, grantGeneration, origin, plan, evidenceMessageIds,
    lastEvidenceAtMs, forgetRevision, now, allowNewWatch, candidateId, telemetry,
  } = params
  if (evidenceMessageIds.length === 0) return undefined
  const existingId = findMatchingActiveChatWatch(db, grantId, grantGeneration, plan, now)
  if (existingId) {
    const row = db.prepare('SELECT user_context_anchor, last_evidence_at_ms FROM watch_items WHERE id = ?').get(existingId) as {
      user_context_anchor?: string; last_evidence_at_ms?: number
    } | undefined
    const priorAnchor = row?.user_context_anchor ? parseAnchorText(row.user_context_anchor) : ''
    const nextAnchor = priorAnchor.includes(plan.userContextAnchor)
      ? priorAnchor
      : (priorAnchor ? `${plan.userContextAnchor}\n${priorAnchor}` : plan.userContextAnchor)
    const nextLastEvidence = Math.max(Number(row?.last_evidence_at_ms ?? 0), lastEvidenceAtMs)
    db.prepare(`
      UPDATE watch_items
      SET user_context_anchor = ?,
          last_evidence_at_ms = ?,
          expires_at_ms = ?,
          origin = CASE WHEN ? = 'explicit' THEN 'explicit' ELSE origin END,
          updated_at_ms = ?
      WHERE id = ?
    `).run(JSON.stringify(limitBytes(nextAnchor, 2048)), nextLastEvidence, now + chatWatchLifetimeMs, origin, now, existingId)
    writeChatWatchSources(db, grantId, grantGeneration, existingId, evidenceMessageIds, now)
    linkChatWatchToExternal(db, grantId, grantGeneration, existingId, plan, now)
    return { watchId: existingId, created: false }
  }

  if (!allowNewWatch) {
    recordTelemetryDrop(telemetry, 'watch_dream_per_run_cap')
    if (candidateId) recordCapacityBlocked(telemetry, candidateId, 'watch_dream_per_run_cap')
    return undefined
  }
  const oldestInferred = db.prepare(`
    SELECT id, last_evidence_at_ms FROM watch_items
    WHERE origin IN ('chat_fast', 'chat_dream')
      AND approval_status = 'approved'
      AND status IN ('watching', 'notified')
      AND expires_at_ms > ?
      AND forgotten_at_ms IS NULL
      AND (claim_token IS NULL OR coalesce(claim_until_ms, 0) <= ?)
      AND trim(replace(title, char(12288), ' ')) <> ''
    ORDER BY last_evidence_at_ms ASC, created_at_ms ASC, id ASC
    LIMIT 1
  `).get(now, now) as { id?: string; last_evidence_at_ms?: number } | undefined

  if (origin !== 'explicit' && activeChatInferredCount(db, now) >= chatInferredWatchLimit) {
    if (!oldestInferred?.id || lastEvidenceAtMs <= Number(oldestInferred.last_evidence_at_ms ?? 0)) {
      recordTelemetryDrop(telemetry, 'watch_inferred_cap')
      if (candidateId) recordCapacityBlocked(telemetry, candidateId, 'watch_inferred_cap')
      return undefined
    }
    if (!evictOldestInferredChatWatch(db, now, grantId)) {
      recordTelemetryDrop(telemetry, 'watch_inferred_cap')
      if (candidateId) recordCapacityBlocked(telemetry, candidateId, 'watch_inferred_cap')
      return undefined
    }
    recordTelemetryDrop(telemetry, 'watch_inferred_evicted')
  }

  const counts = activeChatWatchCounts(db, grantId, grantGeneration, now)
  if (counts.grantApproved >= watchLimitPerGrant || counts.totalApproved >= watchLimitTotal) {
    const blockReason: WatchCapacityBlockReason = counts.grantApproved >= watchLimitPerGrant
      ? 'watch_grant_cap'
      : 'watch_total_cap'
    if (origin !== 'explicit' && (!oldestInferred?.id || lastEvidenceAtMs <= Number(oldestInferred.last_evidence_at_ms ?? 0))) {
      recordTelemetryDrop(telemetry, blockReason)
      if (candidateId) recordCapacityBlocked(telemetry, candidateId, blockReason)
      return undefined
    }
    if (!evictOldestInferredChatWatch(db, now, counts.grantApproved >= watchLimitPerGrant ? grantId : undefined)) {
      recordTelemetryDrop(telemetry, blockReason)
      if (candidateId) recordCapacityBlocked(telemetry, candidateId, blockReason)
      return undefined
    }
    recordTelemetryDrop(telemetry, 'watch_inferred_evicted')
    const afterEvict = activeChatWatchCounts(db, grantId, grantGeneration, now)
    if (afterEvict.grantApproved >= watchLimitPerGrant || afterEvict.totalApproved >= watchLimitTotal) {
      const afterReason: WatchCapacityBlockReason = afterEvict.grantApproved >= watchLimitPerGrant
        ? 'watch_grant_cap'
        : 'watch_total_cap'
      recordTelemetryDrop(telemetry, afterReason)
      if (candidateId) recordCapacityBlocked(telemetry, candidateId, afterReason)
      return undefined
    }
  }

  const watchId = randomUUID()
  const primaryObjectId = `chat_msg:${evidenceMessageIds[0]!}`
  db.prepare(`
    INSERT INTO watch_items (
      id, source_grant_id, source_object_id, source_object_version, grant_generation,
      kind, title, user_context_anchor, entity_kind, entity_id, query_template,
      resolved_public_query, public_search_query, approval_status, check_interval_ms,
      next_check_at_ms, status, expires_at_ms, created_at_ms, updated_at_ms,
      last_evidence_at_ms, origin, guard_checked_forget_revision
    ) VALUES (?, ?, ?, '1', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?, 'watching', ?, ?, ?, ?, ?, ?)
  `).run(
    watchId, grantId, primaryObjectId, grantGeneration,
    plan.kind, plan.title, JSON.stringify(limitBytes(plan.userContextAnchor, 2048)),
    plan.entityKind, plan.entityId, plan.queryTemplate,
    plan.resolvedPublicQuery, plan.publicSearchQuery ?? null,
    chatWatchCheckIntervalMs, now, now + chatWatchLifetimeMs,
    now, now, lastEvidenceAtMs, origin, forgetRevision,
  )
  writeChatWatchSources(db, grantId, grantGeneration, watchId, evidenceMessageIds, now)
  linkChatWatchToExternal(db, grantId, grantGeneration, watchId, plan, now)
  return { watchId, created: true }
}

export function applyChatWatchResolutions(
  db: DatabaseSync,
  grantId: string,
  resolutions: readonly ChatWatchResolution[],
  now: number,
): number {
  let resolvedCount = 0
  for (const res of resolutions) {
    if (res.basis !== 'explicit_resolution') continue
    const row = db.prepare(`
      SELECT id, title, entity_id, public_search_query
      FROM watch_items
      WHERE id = ? AND source_grant_id = ? AND status IN ('watching', 'notified') AND forgotten_at_ms IS NULL
    `).get(res.watchId, grantId) as {
      id: string; title: string; entity_id: string; public_search_query: string | null
    } | undefined
    if (!row) continue
    const updated = db.prepare(`
      UPDATE watch_items
      SET status = 'resolved', claim_token = NULL, claim_until_ms = NULL, updated_at_ms = ?
      WHERE id = ? AND status IN ('watching', 'notified')
    `).run(now, row.id)
    if (updated.changes === 1) {
      resolvedCount++
      if (ambientV5SchemaAvailable(db)) {
        db.prepare('DELETE FROM watch_links WHERE from_watch_id = ? OR to_watch_id = ?').run(row.id, row.id)
      }
      const normEntity = normalizeChatSuppressionFingerprint(row.entity_id)
      const normQuery = normalizeChatSuppressionFingerprint(row.public_search_query ?? '')
      const activeCandidates = db.prepare(`
        SELECT id, entity_id, public_search_query FROM chat_interest_candidates WHERE status = 'active'
      `).all() as Array<{ id: string; entity_id: string | null; public_search_query: string | null }>
      for (const c of activeCandidates) {
        const matchEntity = normEntity && c.entity_id && normalizeChatSuppressionFingerprint(c.entity_id) === normEntity
        const matchQuery = normQuery && c.public_search_query && normalizeChatSuppressionFingerprint(c.public_search_query) === normQuery
        if (matchEntity || matchQuery) {
          db.prepare("UPDATE chat_interest_candidates SET status = 'expired', updated_at_ms = ? WHERE id = ?").run(now, c.id)
        }
      }
    }
  }
  return resolvedCount
}
