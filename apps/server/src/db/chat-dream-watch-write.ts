import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { MemoryCategory, WatchItem } from '@hachimi/protocol'
import {
  activeChatInferredCount, chatInferredWatchLimit, chatWatchVisibility,
  evictOldestInferredChatWatch, isCandidateTopicKeySuppressed, normalizeChatSuppressionFingerprint,
} from './ambient-watch-chat.ts'
import { canonicalCrossSourceEntityKey } from './ambient-watch-links.ts'
import { watchLimitPerGrant, watchLimitTotal } from './ambient-watch.ts'
import {
  computeSessionEpisodeKeys, hasForgetSuppression, parseAnchorText, parseStringArray,
  type ChatInterestCandidateRecord,
} from './chat-dream-corpus.ts'
import { formatTopicHashSuppression, parseMergedTopicHashes } from './chat-dream-topic-hash.ts'
import { captureAmbientPrivacy, patrolPrivacyRevisionsMatch, type CapturedAmbientPrivacy } from './ambient-patrol-context.ts'
import { isMessageForgottenOrSuppressedSql } from './context-suppression.ts'
import { memoryBucket, type MemoryBucket } from '../memory-format.ts'
import {
  recordCapacityBlocked, recordTelemetryDrop,
  type AttemptTelemetryBuffer, type MemoryPipelineDropReason, type WatchCapacityBlockReason,
} from '../memory-pipeline-telemetry.ts'
import { activeGuardsForDigest, buildForgottenGuardText, hasLegacyForgottenDigest, memoryContentDigest } from './memory-forget-chain.ts'
import type { BeforeNonForgetEditsContext, MemoryEdit, MemoryWriteDisposition } from './memory-write.ts'
import {
  hasContaminatedObservationSource, readLockedForgetRevisionFromKv,
  resolveChatRadarLinkedObservationOnMemoryDisposition, upsertChatRadarLinkedObservation,
  type PendingRadarObservationInput,
} from './memory-observations.ts'
import { ambientV5SchemaAvailable } from './migration-ambient-v5.ts'
import { chatDreamRadarSchemaAvailable } from './migration-chat-dream-radar.ts'
import { memoryObservationsSchemaAvailable } from './migration-memory-observations.ts'
import { patrolLifecycleSchemaAvailable } from './migration-patrol-lifecycle.ts'
import {
  clampWatchAnchorBytes, resolveMergedWatchAnchor, watchAnchorMaxBytes,
  type WatchAnchorRewriteCas, type WatchQueryIdentity,
} from './watch-anchor-merge.ts'

export const chatCandidateTtlMs = 45 * 86_400_000
export const chatWatchLifetimeMs = 30 * 86_400_000
export const chatWatchCheckIntervalMs = 1_800_000
export const chatMaxEvidencePerCandidate = 8
export const chatMaxNewWatchesPerDream = 2
export const chatWatchStaleAbort = 'chat_watch_stale_abort'
export const nonBlankWTitleSql = "trim(replace(w.title, char(12288), ' ')) <> ''"

export type ChatWatchCasTarget = {
  id: string; anchor: string; identity: WatchQueryIdentity; grantGeneration: number; privacy: CapturedAmbientPrivacy
}

export type ResolvedChatWatchPlan = Pick<
  WatchItem, 'kind' | 'title' | 'entityKind' | 'entityId' | 'queryTemplate' | 'resolvedPublicQuery' | 'publicSearchQuery'
> & {
  userContextAnchor: string; checkFirstPoll?: boolean; mergeIntoWatchId?: string
  targetWatchIdentity?: WatchQueryIdentity; expectedGrantGeneration?: number
  capturedPrivacy?: CapturedAmbientPrivacy; anchorRewrite?: WatchAnchorRewriteCas
  linkToWatchId?: string; linkReason?: string
}

export type ChatWatchResolution = { watchId: string; basis: 'explicit_resolution'; evidenceMessageIds: string[] }

/** Reads pre-inference CAS identity, anchor, grant generation, and privacy state for active chat watches. */
export function listChatWatchCasTargets(db: DatabaseSync, watchIds: readonly string[]): Map<string, ChatWatchCasTarget> {
  const map = new Map<string, ChatWatchCasTarget>()
  const ids = [...new Set(watchIds.filter(Boolean))]
  if (ids.length === 0) return map
  const privacy = captureAmbientPrivacy(db)
  const rows = db.prepare(`
    SELECT id, kind, user_context_anchor, entity_kind, entity_id, query_template, resolved_public_query, public_search_query, grant_generation
    FROM watch_items WHERE id IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify(ids)) as Array<{
    id: string; kind: string; user_context_anchor: string; entity_kind: string; entity_id: string
    query_template: string; resolved_public_query: string; public_search_query: string | null; grant_generation: number
  }>
  for (const r of rows) {
    map.set(r.id, {
      id: r.id, anchor: parseAnchorText(r.user_context_anchor), grantGeneration: Number(r.grant_generation), privacy,
      identity: {
        entityKind: r.entity_kind, entityId: r.entity_id, queryTemplate: r.query_template,
        resolvedPublicQuery: r.resolved_public_query, publicSearchQuery: r.public_search_query, watchKind: r.kind,
      },
    })
  }
  return map
}

export function isActiveChatWatchTarget(
  db: DatabaseSync, watchId: string | undefined, grantId: string, grantGeneration: number, forgetRevision: number, now: number,
): boolean {
  if (!watchId) return false
  return Boolean(db.prepare(`
    SELECT 1 FROM watch_items WHERE id = ? AND source_grant_id = ? AND grant_generation = ?
      AND status IN ('watching', 'notified') AND expires_at_ms > ? AND forgotten_at_ms IS NULL
      AND guard_checked_forget_revision >= ? AND trim(replace(title, char(12288), ' ')) <> ''
  `).get(watchId, grantId, grantGeneration, now, forgetRevision))
}

function findMatchingActiveChatWatch(
  db: DatabaseSync, grantId: string, grantGeneration: number, plan: ResolvedChatWatchPlan, forgetRevision: number, now: number,
): string | undefined {
  if (isActiveChatWatchTarget(db, plan.mergeIntoWatchId, grantId, grantGeneration, forgetRevision, now)) {
    return plan.mergeIntoWatchId
  }
  const activeRows = db.prepare(`
    SELECT id, entity_kind, entity_id, public_search_query, title FROM watch_items
    WHERE source_grant_id = ? AND grant_generation = ? AND status IN ('watching', 'notified') AND expires_at_ms > ?
      AND forgotten_at_ms IS NULL AND guard_checked_forget_revision >= ? AND trim(replace(title, char(12288), ' ')) <> ''
    ORDER BY created_at_ms ASC, id ASC
  `).all(grantId, grantGeneration, now, forgetRevision) as Array<{
    id: string; entity_kind: string; entity_id: string; public_search_query: string | null; title: string
  }>
  const normEntity = normalizeChatSuppressionFingerprint(plan.entityId)
  const normQuery = normalizeChatSuppressionFingerprint(plan.publicSearchQuery ?? '')
  const planCanonical = plan.entityKind !== 'discussion' ? canonicalCrossSourceEntityKey(plan.entityKind, plan.entityId) : undefined
  for (const row of activeRows) {
    if (row.entity_kind === plan.entityKind && normalizeChatSuppressionFingerprint(row.entity_id) === normEntity) return row.id
    if (planCanonical?.id && row.entity_kind !== 'discussion') {
      const rowCanonical = canonicalCrossSourceEntityKey(row.entity_kind, row.entity_id)
      if (rowCanonical.group === planCanonical.group && rowCanonical.id === planCanonical.id) return row.id
    }
    if (normQuery && row.public_search_query && normalizeChatSuppressionFingerprint(row.public_search_query) === normQuery) return row.id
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
    grantId: string; grantGeneration: number; origin: 'explicit' | 'chat_fast' | 'chat_dream'
    plan: ResolvedChatWatchPlan; evidenceMessageIds: readonly string[]; lastEvidenceAtMs: number
    forgetRevision: number; now: number; allowNewWatch: boolean; candidateId?: string
    telemetry?: AttemptTelemetryBuffer; replacedWatchIds?: Set<string>
  },
): { watchId: string; created: boolean } | undefined {
  const {
    grantId, grantGeneration, origin, plan, evidenceMessageIds,
    lastEvidenceAtMs, forgetRevision, now, allowNewWatch, candidateId, telemetry, replacedWatchIds,
  } = params
  if (evidenceMessageIds.length === 0) return undefined
  if (plan.capturedPrivacy && !patrolPrivacyRevisionsMatch(db, plan.capturedPrivacy)) {
    throw new Error(chatWatchStaleAbort)
  }
  const dropCap = (reason: WatchCapacityBlockReason): undefined => {
    recordTelemetryDrop(telemetry, reason)
    if (candidateId) recordCapacityBlocked(telemetry, candidateId, reason)
    return undefined
  }
  const existingId = findMatchingActiveChatWatch(db, grantId, grantGeneration, plan, forgetRevision, now)
  if (existingId) {
    const row = db.prepare(`
      SELECT kind, user_context_anchor, entity_kind, entity_id, query_template,
             resolved_public_query, public_search_query, grant_generation, approval_status, last_evidence_at_ms
      FROM watch_items WHERE id = ?
    `).get(existingId) as {
      kind: string; user_context_anchor?: string; entity_kind: string; entity_id: string
      query_template: string; resolved_public_query: string; public_search_query: string | null
      grant_generation: number; approval_status: string; last_evidence_at_ms?: number
    } | undefined
    const priorAnchor = row?.user_context_anchor ? parseAnchorText(row.user_context_anchor) : ''
    const merged = resolveMergedWatchAnchor({
      existingWatchId: existingId, currentAnchor: priorAnchor, incomingAnchor: plan.userContextAnchor,
      currentIdentity: {
        entityKind: String(row?.entity_kind ?? ''), entityId: String(row?.entity_id ?? ''),
        queryTemplate: String(row?.query_template ?? ''), resolvedPublicQuery: String(row?.resolved_public_query ?? ''),
        publicSearchQuery: typeof row?.public_search_query === 'string' ? row.public_search_query : null,
        watchKind: String(row?.kind ?? ''),
      },
      currentGrantGeneration: Number(row?.grant_generation ?? grantGeneration),
      currentPrivacy: captureAmbientPrivacy(db), existingApproved: row?.approval_status === 'approved',
      candidateUntrusted: false, targetWatchIdentity: plan.targetWatchIdentity,
      expectedGrantGeneration: plan.expectedGrantGeneration, capturedPrivacy: plan.capturedPrivacy,
      anchorRewrite: plan.anchorRewrite, replacedWatchIds,
    })
    if (merged.mode === 'stale_abort') throw new Error(chatWatchStaleAbort)
    if (merged.mode !== 'preserve') {
      const nextLastEvidence = Math.max(Number(row?.last_evidence_at_ms ?? 0), lastEvidenceAtMs)
      db.prepare(`
        UPDATE watch_items SET user_context_anchor = ?, last_evidence_at_ms = ?, expires_at_ms = ?,
          origin = CASE WHEN ? = 'explicit' THEN 'explicit' ELSE origin END, updated_at_ms = ? WHERE id = ?
      `).run(JSON.stringify(merged.anchor), nextLastEvidence, now + chatWatchLifetimeMs, origin, now, existingId)
      writeChatWatchSources(db, grantId, grantGeneration, existingId, evidenceMessageIds, now)
      linkChatWatchToExternal(db, grantId, grantGeneration, existingId, plan, now)
    }
    return { watchId: existingId, created: false }
  }
  if (plan.mergeIntoWatchId && plan.expectedGrantGeneration !== undefined) {
    const tRow = db.prepare('SELECT grant_generation FROM watch_items WHERE id = ?').get(plan.mergeIntoWatchId) as { grant_generation?: number } | undefined
    if (tRow && Number(tRow.grant_generation) !== plan.expectedGrantGeneration) throw new Error(chatWatchStaleAbort)
  }

  if (!allowNewWatch) return dropCap('watch_dream_per_run_cap')
  const oldestInferred = db.prepare(`
    SELECT id, last_evidence_at_ms FROM watch_items
    WHERE origin IN ('chat_fast', 'chat_dream') AND approval_status = 'approved'
      AND status IN ('watching', 'notified') AND expires_at_ms > ? AND forgotten_at_ms IS NULL
      AND (claim_token IS NULL OR coalesce(claim_until_ms, 0) <= ?)
      AND trim(replace(title, char(12288), ' ')) <> ''
    ORDER BY last_evidence_at_ms ASC, created_at_ms ASC, id ASC LIMIT 1
  `).get(now, now) as { id?: string; last_evidence_at_ms?: number } | undefined

  if (origin !== 'explicit' && activeChatInferredCount(db, now) >= chatInferredWatchLimit) {
    if (!oldestInferred?.id || lastEvidenceAtMs <= Number(oldestInferred.last_evidence_at_ms ?? 0)) {
      return dropCap('watch_inferred_cap')
    }
    if (!evictOldestInferredChatWatch(db, now, grantId)) return dropCap('watch_inferred_cap')
    recordTelemetryDrop(telemetry, 'watch_inferred_evicted')
  }

  const counts = activeChatWatchCounts(db, grantId, grantGeneration, now)
  if (counts.grantApproved >= watchLimitPerGrant || counts.totalApproved >= watchLimitTotal) {
    const blockReason: WatchCapacityBlockReason = counts.grantApproved >= watchLimitPerGrant ? 'watch_grant_cap' : 'watch_total_cap'
    if (origin !== 'explicit' && (!oldestInferred?.id || lastEvidenceAtMs <= Number(oldestInferred.last_evidence_at_ms ?? 0))) {
      return dropCap(blockReason)
    }
    if (!evictOldestInferredChatWatch(db, now, counts.grantApproved >= watchLimitPerGrant ? grantId : undefined)) {
      return dropCap(blockReason)
    }
    recordTelemetryDrop(telemetry, 'watch_inferred_evicted')
    const afterEvict = activeChatWatchCounts(db, grantId, grantGeneration, now)
    if (afterEvict.grantApproved >= watchLimitPerGrant || afterEvict.totalApproved >= watchLimitTotal) {
      return dropCap(afterEvict.grantApproved >= watchLimitPerGrant ? 'watch_grant_cap' : 'watch_total_cap')
    }
  }

  const watchId = randomUUID()
  const primaryObjectId = `chat_msg:${evidenceMessageIds[0]!}`
  const hasV47 = patrolLifecycleSchemaAvailable(db)
  const firstPollPolicy = plan.checkFirstPoll === true ? 'check_once' : 'baseline_only'
  const clampedAnchor = clampWatchAnchorBytes(plan.userContextAnchor, watchAnchorMaxBytes)
  db.prepare(`
    INSERT INTO watch_items (
      id, source_grant_id, source_object_id, source_object_version, grant_generation,
      kind, title, user_context_anchor, entity_kind, entity_id, query_template,
      resolved_public_query, public_search_query, approval_status, check_interval_ms,
      next_check_at_ms, status, expires_at_ms, created_at_ms, updated_at_ms,
      last_evidence_at_ms, origin, guard_checked_forget_revision${hasV47 ? ', first_poll_policy' : ''}
    ) VALUES (?, ?, ?, '1', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?, 'watching', ?, ?, ?, ?, ?, ?${hasV47 ? ', ?' : ''})
  `).run(
    watchId, grantId, primaryObjectId, grantGeneration,
    plan.kind, plan.title, JSON.stringify(clampedAnchor),
    plan.entityKind, plan.entityId, plan.queryTemplate,
    plan.resolvedPublicQuery, plan.publicSearchQuery ?? null,
    chatWatchCheckIntervalMs, now, now + chatWatchLifetimeMs,
    now, now, lastEvidenceAtMs, origin, forgetRevision,
    ...(hasV47 ? [firstPollPolicy] : []),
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

export type CandidateDbRow = {
  id: string
  topic_key: string
  title: string
  anchor: string
  entity_kind: string | null
  entity_id: string | null
  public_search_query: string | null
  evidence_message_ids_json: string
  episode_keys_json: string
  merged_topic_hashes_json?: string
  first_evidence_at_ms: number
  last_evidence_at_ms: number
  expires_at_ms: number
  guard_checked_forget_revision: number
  linked_observation_id?: string | null
  status: string
  updated_at_ms: number
}

export function hasContaminatedRadarEvidence(db: DatabaseSync, messageIds: readonly string[]): boolean {
  const unique = [...new Set(messageIds.map((id) => id.trim()).filter(Boolean))]
  if (unique.length === 0) return false
  const json = JSON.stringify(unique)
  const forgottenPred = isMessageForgottenOrSuppressedSql(db, 'je.value')
  if (forgottenPred === '1 = 1') return true
  if (db.prepare(`SELECT 1 FROM json_each(?) je WHERE ${forgottenPred} LIMIT 1`).get(json)) return true
  if (
    chatDreamRadarSchemaAvailable(db)
    && db.prepare(`
      SELECT 1
      FROM json_each(?) je
      JOIN watch_items w
        ON w.forgotten_at_ms IS NOT NULL
        AND w.source_object_id IN (je.value, 'chat_msg:' || je.value, 'msg:' || je.value, 'message:' || je.value)
      LIMIT 1
    `).get(json)
  ) {
    return true
  }
  return false
}

export function hasForgottenWatchId(db: DatabaseSync, watchIds: readonly (string | undefined)[]): boolean {
  const ids = [...new Set(watchIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))]
  if (ids.length === 0 || !chatDreamRadarSchemaAvailable(db)) return false
  return Boolean(
    db.prepare(`
      SELECT 1 FROM watch_items
      WHERE id IN (SELECT value FROM json_each(?))
        AND forgotten_at_ms IS NOT NULL
      LIMIT 1
    `).get(JSON.stringify(ids)),
  )
}

export function hasSuppressedCandidateById(db: DatabaseSync, candidateId: string): boolean {
  if (!candidateId || !chatDreamRadarSchemaAvailable(db)) return false
  const row = db.prepare('SELECT status FROM chat_interest_candidates WHERE id = ?').get(candidateId) as { status?: string } | undefined
  return row?.status === 'suppressed'
}

export function isCandidateForgetOrSuppressBlocked(
  db: DatabaseSync,
  input: {
    existingStatus?: string
    title: string
    entityKind?: string | null
    entityId?: string | null
    publicSearchQuery?: string | null
  },
): boolean {
  if (input.existingStatus === 'suppressed') return true
  const entityKey = input.entityId ? `${input.entityKind ?? 'topic'}:${input.entityId}` : null
  if (hasForgetSuppression(db, input.title, entityKey)) return true
  if (input.entityId && hasForgetSuppression(db, input.entityId, entityKey)) return true
  if (input.publicSearchQuery && hasForgetSuppression(db, input.publicSearchQuery, entityKey)) return true
  return false
}

export function isExistingCandidateTainted(
  db: DatabaseSync,
  row: CandidateDbRow,
  forgetRevision: number,
  hasIdentity: boolean,
): boolean {
  if (row.status === 'suppressed') return true
  if (Number(row.guard_checked_forget_revision) < forgetRevision) return true
  if (isCandidateTopicKeySuppressed(db, String(row.topic_key))) return true
  const aliases = hasIdentity ? parseMergedTopicHashes(row.merged_topic_hashes_json) : []
  if (aliases.some((h) => hasForgetSuppression(db, formatTopicHashSuppression(h, true)))) return true
  if (hasContaminatedRadarEvidence(db, parseStringArray(row.evidence_message_ids_json))) return true
  return isCandidateForgetOrSuppressBlocked(db, {
    existingStatus: row.status,
    title: String(row.title ?? ''),
    entityKind: row.entity_kind,
    entityId: row.entity_id,
    publicSearchQuery: row.public_search_query,
  })
}

export function resolveEvidenceEpisodeMap(
  db: DatabaseSync,
  ids: readonly string[],
  currentByMsgId: ReadonlyMap<string, { episodeKey: string }>,
  priorEpisodeKeys: readonly string[],
  sessionCache: Map<string, Map<string, { episodeKey: string; date: string }>>,
): Map<string, string> {
  const episodeByMessageId = new Map<string, string>()
  const sessionStmt = db.prepare('SELECT session_id FROM messages WHERE id = ?')
  for (const id of ids) {
    const current = currentByMsgId.get(id)
    if (current) {
      episodeByMessageId.set(id, current.episodeKey)
      continue
    }
    const msgRow = sessionStmt.get(id) as { session_id?: string } | undefined
    if (msgRow?.session_id) {
      let epMap = sessionCache.get(msgRow.session_id)
      if (!epMap) {
        epMap = computeSessionEpisodeKeys(db, msgRow.session_id)
        sessionCache.set(msgRow.session_id, epMap)
      }
      const ep = epMap.get(id)
      if (ep) {
        episodeByMessageId.set(id, ep.episodeKey)
        continue
      }
    }
    if (priorEpisodeKeys.length === 1) {
      episodeByMessageId.set(id, priorEpisodeKeys[0]!)
    }
  }
  return episodeByMessageId
}

export function resolveRadarEditEligibility(
  input: { shouldTrackPublicWatch: boolean; hasValidOrDismissedWatchIntent?: boolean; watchPlan?: ResolvedChatWatchPlan },
  edit: MemoryEdit,
  qualifies: boolean,
  activeMemByRef: ReadonlyMap<string, { category: MemoryCategory }>,
): boolean {
  let targetCategory: MemoryCategory | undefined
  if (edit.op === 'add') {
    targetCategory = edit.category ?? (edit.bucket === 'user' ? 'preference' : 'ongoing_fact')
  } else if (edit.op === 'replace') {
    targetCategory = edit.category ?? activeMemByRef.get(edit.targets[0] ?? '')?.category ?? (edit.bucket === 'user' ? 'preference' : 'ongoing_fact')
  } else if (edit.op === 'reinforce') {
    targetCategory = activeMemByRef.get(edit.targets[0] ?? '')?.category ?? (edit.bucket === 'user' ? 'preference' : 'ongoing_fact')
  } else {
    return true
  }
  const hasWatchIntent = Boolean(input.hasValidOrDismissedWatchIntent || (input.shouldTrackPublicWatch && input.watchPlan))
  return (
    qualifies
    || !hasWatchIntent
    || targetCategory === 'preference'
    || targetCategory === 'user_profile'
    || targetCategory === 'response_style'
  )
}

export type BatchCandidateState = {
  id: string
  topicKey: string
  status: ChatInterestCandidateRecord['status']
  evidenceIds: string[]
  episodeKeys: string[]
  mergedTopicHashes: string[]
  firstEvidenceAtMs: number
  lastEvidenceAtMs: number
  expiresAtMs: number
  guardCheckedForgetRevision: number
  linkedObservationId: string | null
}

function rowToBatchCandidateState(row: CandidateDbRow, hasIdentity: boolean): BatchCandidateState {
  return {
    id: row.id,
    topicKey: String(row.topic_key),
    status: row.status as ChatInterestCandidateRecord['status'],
    evidenceIds: parseStringArray(row.evidence_message_ids_json),
    episodeKeys: parseStringArray(row.episode_keys_json),
    mergedTopicHashes: hasIdentity ? parseMergedTopicHashes(row.merged_topic_hashes_json) : [],
    firstEvidenceAtMs: Number(row.first_evidence_at_ms),
    lastEvidenceAtMs: Number(row.last_evidence_at_ms),
    expiresAtMs: Number(row.expires_at_ms),
    guardCheckedForgetRevision: Number(row.guard_checked_forget_revision),
    linkedObservationId: typeof row.linked_observation_id === 'string' ? row.linked_observation_id : null,
  }
}

export function resolveDreamCandidatePrior(
  db: DatabaseSync,
  params: {
    normTopicKey: string
    mergeIntoCandidateId?: string
    expectedUpdatedAtMs?: number
    visibleCandidateSnapshot?: ReadonlyMap<string, { updatedAtMs: number; topicKey: string; status: string }>
    forgetRevision: number
    now: number
    hasIdentity: boolean
    inBatchById: ReadonlyMap<string, BatchCandidateState>
    inBatchIdByTopicKey: ReadonlyMap<string, string>
    selectByIdStmt: ReturnType<DatabaseSync['prepare']>
    selectByTopicStmt: ReturnType<DatabaseSync['prepare']>
    txBuffer: AttemptTelemetryBuffer
  },
): { ok: true; priorState?: BatchCandidateState } | { ok: false } {
  const {
    normTopicKey, mergeIntoCandidateId, expectedUpdatedAtMs, visibleCandidateSnapshot,
    forgetRevision, now, hasIdentity, inBatchById, inBatchIdByTopicKey,
    selectByIdStmt, selectByTopicStmt, txBuffer,
  } = params
  if (mergeIntoCandidateId !== undefined) {
    const snapEntry = visibleCandidateSnapshot?.get(mergeIntoCandidateId)
    if (!snapEntry) {
      recordTelemetryDrop(
        txBuffer,
        hasSuppressedCandidateById(db, mergeIntoCandidateId) ? 'candidate_forget_suppressed' : 'candidate_invalid_or_empty',
      )
      return { ok: false }
    }
    const dbRow = selectByIdStmt.get(mergeIntoCandidateId) as CandidateDbRow | undefined
    if (!dbRow) {
      recordTelemetryDrop(txBuffer, 'candidate_invalid_or_empty')
      return { ok: false }
    }
    if (dbRow.status === 'suppressed') {
      recordTelemetryDrop(txBuffer, 'candidate_forget_suppressed')
      return { ok: false }
    }
    if ((dbRow.status !== 'active' && dbRow.status !== 'promoted_memory') || Number(dbRow.expires_at_ms) <= now) {
      recordTelemetryDrop(txBuffer, 'candidate_invalid_or_empty')
      return { ok: false }
    }
    const expectedTs = expectedUpdatedAtMs ?? snapEntry.updatedAtMs
    if (Number(dbRow.updated_at_ms) !== expectedTs) {
      recordTelemetryDrop(txBuffer, 'candidate_invalid_or_empty')
      return { ok: false }
    }
    if (isExistingCandidateTainted(db, dbRow, forgetRevision, hasIdentity)) {
      recordTelemetryDrop(txBuffer, 'candidate_forget_suppressed')
      return { ok: false }
    }
    return { ok: true, priorState: inBatchById.get(dbRow.id) ?? rowToBatchCandidateState(dbRow, hasIdentity) }
  }
  const batchId = inBatchIdByTopicKey.get(normTopicKey)
  if (batchId) {
    return { ok: true, priorState: inBatchById.get(batchId) }
  }
  const dbRow = selectByTopicStmt.get(normTopicKey) as CandidateDbRow | undefined
  if (!dbRow) return { ok: true, priorState: undefined }
  if (isExistingCandidateTainted(db, dbRow, forgetRevision, hasIdentity)) {
    recordTelemetryDrop(txBuffer, 'candidate_forget_suppressed')
    return { ok: false }
  }
  return { ok: true, priorState: rowToBatchCandidateState(dbRow, hasIdentity) }
}

export type ExpectedLinkedObservationSnapshot = {
  id: string
  draftFact: string
  scopeNote: string | null
  updatedAtMs?: number
}

/** Resolves, CAS-checks, and upserts or promotes a Radar candidate's linked observation inside `commitChatRadarDream`'s tx. */
export function resolveRadarLinkedObservationInTx(
  db: DatabaseSync,
  params: {
    priorLinkedObservationId: string | null
    hasMemoryEdit: boolean
    memoryEditBucket?: MemoryBucket
    failedPromotionOp?: boolean
    skipPendingObservationUpsert?: boolean
    disposition?: MemoryWriteDisposition
    pendingObservation?: PendingRadarObservationInput
    expectedLinkedObservation?: ExpectedLinkedObservationSnapshot | null
    mergedIds: readonly string[]
    rawEvidenceIds: readonly string[]
    mergedEps: readonly string[]
    forgetRevision: number
    now: number
    redact: (text: string) => string
    inBatchObsIds: Set<string>
    telemetry?: AttemptTelemetryBuffer
  },
): string | null {
  if (!memoryObservationsSchemaAvailable(db)) return params.priorLinkedObservationId
  const selectObs = db.prepare(
    'SELECT id, origin, bucket, status, draft_fact, scope_note, updated_at_ms, expires_at_ms, guard_checked_forget_revision FROM memory_observations WHERE id = ?',
  )
  let currentId = params.priorLinkedObservationId
  let liveRow: { bucket?: string; status?: string; expires_at_ms?: number } | undefined
  if (currentId) {
    liveRow = selectObs.get(currentId) as { bucket?: string; status?: string; expires_at_ms?: number } | undefined
    if (!liveRow || liveRow.status !== 'provisional' || Number(liveRow.expires_at_ms) <= params.now) {
      currentId = null
      liveRow = undefined
    }
  }
  if (params.failedPromotionOp) return currentId
  if (params.disposition && currentId && liveRow) {
    if (
      (params.memoryEditBucket && String(liveRow.bucket) !== params.memoryEditBucket)
      || (params.disposition.resultingBucket && String(liveRow.bucket) !== params.disposition.resultingBucket)
    ) {
      return currentId
    }
    return resolveChatRadarLinkedObservationOnMemoryDisposition(db, {
      linkedObservationId: currentId,
      disposition: params.disposition,
      evidenceMessageIds: params.mergedIds,
      now: params.now,
      telemetry: params.telemetry,
    })
  }
  if (params.hasMemoryEdit || !params.pendingObservation || params.skipPendingObservationUpsert) return currentId

  const expected = params.expectedLinkedObservation
  if (expected !== undefined) {
    if (expected === null) {
      if (currentId && !params.inBatchObsIds.has(currentId)) {
        const live = selectObs.get(currentId) as {
          origin?: string; status?: string; expires_at_ms?: number; guard_checked_forget_revision?: number
        } | undefined
        if (
          live && live.status === 'provisional' && live.origin === 'chat_radar'
          && Number(live.expires_at_ms) > params.now
          && Number(live.guard_checked_forget_revision) >= params.forgetRevision
        ) {
          return currentId
        }
      }
    } else if (!params.inBatchObsIds.has(expected.id)) {
      const live = selectObs.get(expected.id) as {
        origin?: string; status?: string; draft_fact?: string; scope_note?: string | null
        updated_at_ms?: number; expires_at_ms?: number
      } | undefined
      const liveScope = live && typeof live.scope_note === 'string' ? live.scope_note : null
      if (
        currentId !== expected.id
        || !live || live.status !== 'provisional' || live.origin !== 'chat_radar'
        || Number(live.expires_at_ms) <= params.now
        || String(live.draft_fact) !== expected.draftFact
        || liveScope !== expected.scopeNote
        || (expected.updatedAtMs !== undefined && Number(live.updated_at_ms) !== expected.updatedAtMs)
      ) {
        return currentId
      }
    }
  }

  const nextId = upsertChatRadarLinkedObservation(db, {
    priorLinkedObservationId: currentId,
    pending: params.pendingObservation,
    evidenceMessageIds: params.mergedIds,
    rawEvidenceMessageIds: params.rawEvidenceIds,
    episodeKeys: params.mergedEps,
    forgetRevision: params.forgetRevision,
    now: params.now,
    redact: params.redact,
    deferEviction: true,
    telemetry: params.telemetry,
  })
  if (nextId) params.inBatchObsIds.add(nextId)
  return nextId
}

function obsTextHitsForgetGuard(
  db: DatabaseSync,
  texts: ReadonlyArray<string | null | undefined>,
  redact: (text: string) => string,
  sameBatchForgetDigests: ReadonlySet<string>,
): boolean {
  for (const raw of texts) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    const candidates = new Set<string>([raw])
    const red = redact(raw).trim()
    if (red) candidates.add(red)
    const guard = buildForgottenGuardText(raw, redact)
    if (guard) candidates.add(guard)
    for (const c of candidates) {
      const digest = memoryContentDigest(c)
      if (
        sameBatchForgetDigests.has(digest)
        || activeGuardsForDigest(db, digest).length > 0
        || hasLegacyForgottenDigest(db, digest)
      ) {
        return true
      }
    }
  }
  return false
}

export type RadarEligiblePromotionEntry = {
  opId: string
  candidateId: string
  priorLinkedObservationId: string | null
  mergedIds: string[]
  fullBatchIds?: string[]
  rawEvidenceIds: string[]
  expectedLinkedObservation?: ExpectedLinkedObservationSnapshot | null
  effectiveMemoryEdit?: MemoryEdit
}

/** Pre-write CAS & full-provenance union verifier for Radar observation promotions inside `applyMemoryEdits`. */
export function verifyRadarPromotionsBeforeNonForgetEdits(
  db: DatabaseSync,
  params: {
    nonForgetEdits: BeforeNonForgetEditsContext['nonForgetEdits']
    eligibleByOpId: ReadonlyMap<string, RadarEligiblePromotionEntry>
    selectCandByIdStmt: ReturnType<DatabaseSync['prepare']>
    forgetFence: number
    sameBatchForgetDigests: ReadonlySet<string>
    sameBatchForgottenMessageIds: ReadonlySet<string>
    now: number
    redact: (text: string) => string
  },
) {
  const cancelledOperationIds = new Set<string>()
  const cancelledReasons = new Map<string, {
    status: 'stale_target' | 'guard_blocked' | 'invalid_evidence'
    dropReason: MemoryPipelineDropReason
  }>()
  const updatedEdits = new Map<string, MemoryEdit>()
  if (!memoryObservationsSchemaAvailable(db)) {
    return { cancelledOperationIds, cancelledReasons, updatedEdits }
  }

  const requiredRev = Math.max(params.forgetFence, readLockedForgetRevisionFromKv(db))
  const selectObsStmt = db.prepare(
    'SELECT id, bucket, status, draft_fact, scope_note, source_message_ids_json, guard_checked_forget_revision, updated_at_ms, expires_at_ms FROM memory_observations WHERE id = ?',
  )
  const cancel = (
    opId: string,
    status: 'stale_target' | 'guard_blocked' | 'invalid_evidence',
    dropReason: MemoryPipelineDropReason,
  ) => {
    cancelledOperationIds.add(opId)
    cancelledReasons.set(opId, { status, dropReason })
  }

  for (const { edit, operationId } of params.nonForgetEdits) {
    const entry = params.eligibleByOpId.get(operationId)
    if (!entry) continue
    if (edit.op !== 'add' && edit.op !== 'replace' && edit.op !== 'reinforce') continue

    const liveCand = params.selectCandByIdStmt.get(entry.candidateId) as { linked_observation_id?: string | null } | undefined
    const liveCandLinkedId = liveCand
      ? (typeof liveCand.linked_observation_id === 'string' ? liveCand.linked_observation_id : null)
      : entry.priorLinkedObservationId
    const expected = entry.expectedLinkedObservation
    if (expected && liveCandLinkedId !== expected.id) {
      cancel(operationId, 'stale_target', 'memory_write_invalid_or_stale_target')
      continue
    }
    const targetObsId = expected ? expected.id : liveCandLinkedId
    const editSources = edit.sourceMessageIds ?? []
    const editRawSources = edit.rawSourceMessageIds ?? []
    const batchIds = entry.fullBatchIds ?? entry.mergedIds
    if (!targetObsId) {
      if (batchIds.some((id) => !editSources.includes(id))) {
        const fullSources = [...new Set([...batchIds, ...editSources])]
        const fullRawSources = [...new Set([...entry.rawEvidenceIds, ...editRawSources, ...fullSources])]
        if (hasContaminatedObservationSource(db, fullRawSources, params.sameBatchForgottenMessageIds)) {
          cancel(operationId, 'guard_blocked', 'memory_write_guard_blocked')
          continue
        }
        const validRows = fullSources.length > 0
          ? (db.prepare("SELECT id FROM messages WHERE role = 'user' AND id IN (SELECT value FROM json_each(?))")
            .all(JSON.stringify(fullSources)) as Array<{ id: string }>)
          : []
        if (fullSources.length === 0 || validRows.length !== fullSources.length) {
          cancel(operationId, 'invalid_evidence', 'review_invalid_source_ids')
          continue
        }
        updatedEdits.set(operationId, {
          ...edit,
          sourceMessageIds: fullSources,
          rawSourceMessageIds: fullRawSources,
          trustedFullSources: true,
        })
      }
      continue
    }

    const liveObs = selectObsStmt.get(targetObsId) as {
      id: string; bucket: string; status: string; draft_fact: string; scope_note: string | null
      source_message_ids_json: string; guard_checked_forget_revision: number
      updated_at_ms: number; expires_at_ms: number
    } | undefined
    if (liveObs && String(liveObs.bucket) !== edit.bucket) {
      if (expected) {
        cancel(operationId, 'stale_target', 'memory_write_invalid_or_stale_target')
      }
      continue
    }
    if (!expected) {
      cancel(operationId, 'stale_target', 'memory_write_invalid_or_stale_target')
      continue
    }

    const liveScope = liveObs && typeof liveObs.scope_note === 'string' ? liveObs.scope_note : null
    const casDrift = Boolean(
      !liveObs
      || String(liveObs.draft_fact) !== expected.draftFact
      || liveScope !== expected.scopeNote
      || (expected.updatedAtMs !== undefined && Number(liveObs.updated_at_ms) !== expected.updatedAtMs),
    )
    if (
      !liveObs
      || liveObs.status !== 'provisional'
      || Number(liveObs.expires_at_ms) <= params.now
      || String(liveObs.bucket) !== edit.bucket
      || Number(liveObs.guard_checked_forget_revision) < requiredRev
      || casDrift
    ) {
      cancel(operationId, 'stale_target', 'memory_write_invalid_or_stale_target')
      continue
    }

    const obsSources = parseStringArray(liveObs.source_message_ids_json)
    const fullSources = [...new Set([...obsSources, ...batchIds, ...editSources])]
    const fullRawSources = [...new Set([...obsSources, ...entry.rawEvidenceIds, ...editRawSources, ...fullSources])]
    if (
      hasContaminatedObservationSource(db, obsSources, params.sameBatchForgottenMessageIds)
      || hasContaminatedObservationSource(db, fullRawSources, params.sameBatchForgottenMessageIds)
      || obsTextHitsForgetGuard(db, [liveObs.draft_fact, liveScope], params.redact, params.sameBatchForgetDigests)
    ) {
      cancel(operationId, 'guard_blocked', 'memory_write_guard_blocked')
      continue
    }

    const validRows = fullSources.length > 0
      ? (db.prepare("SELECT id FROM messages WHERE role = 'user' AND id IN (SELECT value FROM json_each(?))")
        .all(JSON.stringify(fullSources)) as Array<{ id: string }>)
      : []
    if (fullSources.length === 0 || validRows.length !== fullSources.length) {
      cancel(operationId, 'invalid_evidence', 'review_invalid_source_ids')
      continue
    }

    updatedEdits.set(operationId, {
      ...edit,
      sourceMessageIds: fullSources,
      rawSourceMessageIds: fullRawSources,
      trustedFullSources: true,
    })
  }
  return { cancelledOperationIds, cancelledReasons, updatedEdits }
}
