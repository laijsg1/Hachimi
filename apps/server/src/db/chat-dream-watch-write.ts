import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { MemoryCategory } from '@hachimi/protocol'
import type { MemoryBucket } from '../memory-format.ts'
import {
  activeChatInferredCount, chatInferredWatchLimit, chatWatchVisibility,
  evictOldestInferredChatWatch, normalizeChatSuppressionFingerprint,
} from './ambient-watch-chat.ts'
import { canonicalCrossSourceEntityKey } from './ambient-watch-links.ts'
import { watchLimitPerGrant, watchLimitTotal } from './ambient-watch.ts'
import {
  parseAnchorText, parseStringArray,
  type ChatInterestCandidateRecord,
} from './chat-dream-corpus.ts'
import { exactGuardIdentityMatches } from './chat-dream-forget.ts'
import {
  applyChatWatchResolutions,
  applyChatWatchResolutionsWithMeta,
  filterPostLifecycleWatchIds,
  findMatchingActiveChatWatch,
  hasContaminatedRadarEvidence,
  hasForgottenWatchId,
  isActiveChatWatchTarget,
  isCandidateForgetOrSuppressBlocked,
  isExistingCandidateTainted,
  nonBlankWTitleSql,
  resolveEvidenceEpisodeMap,
  resolveTopicLifecycleBoundary,
  type ApplyChatWatchResolutionsResult,
  type BatchCandidateState,
  type CandidateDbRow,
  type ChatWatchResolution,
  type ExpectedLinkedObservationSnapshot,
  type ExpiredCandidatePreResolutionState,
  type ResolutionBoundaryInfo,
  type ResolvedChatWatchPlan,
} from './chat-dream-lifecycle-helpers.ts'
import { parseMergedTopicHashes } from './chat-dream-topic-hash.ts'
import { captureAmbientPrivacy, patrolPrivacyRevisionsMatch, type CapturedAmbientPrivacy } from './ambient-patrol-context.ts'
import {
  recordCapacityBlocked, recordPromotedCandidate, recordTelemetryDrop,
  type AttemptTelemetryBuffer, type MemoryPipelineDropReason, type WatchCapacityBlockReason,
} from '../memory-pipeline-telemetry.ts'
import { passesChatPromotionBasis, type ChatDreamBasis } from './chat-dream-promotion.ts'
import { activeGuardsForDigest, buildForgottenGuardText, hasLegacyForgottenDigest, memoryContentDigest } from './memory-forget-chain.ts'
import type { BeforeNonForgetEditsContext, MemoryEdit, MemoryWriteDisposition } from './memory-write.ts'
import {
  hasContaminatedObservationSource, readLockedForgetRevisionFromKv,
  resolveChatRadarLinkedObservationOnMemoryDisposition, stripDeferredBudgetMarker,
  upsertChatRadarLinkedObservation, type PendingRadarObservationInput,
} from './memory-observations.ts'
import { ambientV5SchemaAvailable } from './migration-ambient-v5.ts'
import { chatDreamRadarSchemaAvailable } from './migration-chat-dream-radar.ts'
import { memoryObservationsSchemaAvailable } from './migration-memory-observations.ts'
import { patrolLifecycleSchemaAvailable } from './migration-patrol-lifecycle.ts'
import {
  clampWatchAnchorBytes, resolveMergedWatchAnchor, watchAnchorMaxBytes,
  type WatchAnchorRewriteCas, type WatchQueryIdentity,
} from './watch-anchor-merge.ts'

export {
  applyChatWatchResolutions,
  applyChatWatchResolutionsWithMeta,
  findMatchingActiveChatWatch,
  hasContaminatedRadarEvidence,
  hasForgottenWatchId,
  isActiveChatWatchTarget,
  isCandidateForgetOrSuppressBlocked,
  isExistingCandidateTainted,
  nonBlankWTitleSql,
  resolveEvidenceEpisodeMap,
}
export type {
  ApplyChatWatchResolutionsResult,
  BatchCandidateState,
  CandidateDbRow,
  ChatWatchResolution,
  ExpectedLinkedObservationSnapshot,
  ExpiredCandidatePreResolutionState,
  ResolutionBoundaryInfo,
  ResolvedChatWatchPlan,
}

export const chatCandidateTtlMs = 45 * 86_400_000
export const chatWatchLifetimeMs = 30 * 86_400_000
export const chatWatchCheckIntervalMs = 1_800_000
export const chatMaxEvidencePerCandidate = 8
export const chatMaxNewWatchesPerDream = 2
export const chatWatchStaleAbort = 'chat_watch_stale_abort'

export type ChatWatchCasTarget = {
  id: string; anchor: string; identity: WatchQueryIdentity; grantGeneration: number; privacy: CapturedAmbientPrivacy
}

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
    telemetry?: AttemptTelemetryBuffer; replacedWatchIds?: Set<string>; evictedWatchIds?: Set<string>
  },
): { watchId: string; created: boolean } | undefined {
  const {
    grantId, grantGeneration, origin, plan, evidenceMessageIds,
    lastEvidenceAtMs, forgetRevision, now, allowNewWatch, candidateId, telemetry, replacedWatchIds, evictedWatchIds,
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
    if (!evictOldestInferredChatWatch(db, now, grantId, (id) => evictedWatchIds?.add(id))) return dropCap('watch_inferred_cap')
    recordTelemetryDrop(telemetry, 'watch_inferred_evicted')
  }

  const counts = activeChatWatchCounts(db, grantId, grantGeneration, now)
  if (counts.grantApproved >= watchLimitPerGrant || counts.totalApproved >= watchLimitTotal) {
    const blockReason: WatchCapacityBlockReason = counts.grantApproved >= watchLimitPerGrant ? 'watch_grant_cap' : 'watch_total_cap'
    if (origin !== 'explicit' && (!oldestInferred?.id || lastEvidenceAtMs <= Number(oldestInferred.last_evidence_at_ms ?? 0))) {
      return dropCap(blockReason)
    }
    if (!evictOldestInferredChatWatch(db, now, counts.grantApproved >= watchLimitPerGrant ? grantId : undefined, (id) => evictedWatchIds?.add(id))) {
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

export function hasSuppressedCandidateById(db: DatabaseSync, candidateId: string): boolean {
  if (!candidateId || !chatDreamRadarSchemaAvailable(db)) return false
  const row = db.prepare('SELECT status FROM chat_interest_candidates WHERE id = ?').get(candidateId) as { status?: string } | undefined
  return row?.status === 'suppressed'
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

function rowToBatchCandidateState(row: CandidateDbRow, hasIdentity: boolean): BatchCandidateState {
  return {
    id: row.id,
    topicKey: String(row.topic_key),
    status: row.status as ChatInterestCandidateRecord['status'],
    title: String(row.title ?? ''),
    entityKind: row.entity_kind,
    entityId: row.entity_id,
    publicSearchQuery: row.public_search_query,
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
    expiredInThisBatch?: ReadonlyMap<string, { preStatus: string; preUpdatedAtMs: number; preExpiresAtMs: number }>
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
    expiredInThisBatch, forgetRevision, now, hasIdentity, inBatchById, inBatchIdByTopicKey,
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
    if (isExistingCandidateTainted(db, dbRow, forgetRevision, hasIdentity)) {
      recordTelemetryDrop(txBuffer, 'candidate_forget_suppressed')
      return { ok: false }
    }
    const expectedTs = expectedUpdatedAtMs ?? snapEntry.updatedAtMs
    const batchExp = expiredInThisBatch?.get(mergeIntoCandidateId)
    if (batchExp && dbRow.status === 'expired') {
      const validPreCas = (batchExp.preStatus === 'active' || batchExp.preStatus === 'promoted_memory')
        && batchExp.preExpiresAtMs > now
        && batchExp.preUpdatedAtMs === expectedTs
      if (!validPreCas) {
        recordTelemetryDrop(txBuffer, 'candidate_invalid_or_empty')
        return { ok: false }
      }
      return { ok: true, priorState: inBatchById.get(dbRow.id) ?? rowToBatchCandidateState(dbRow, hasIdentity) }
    }
    if ((dbRow.status !== 'active' && dbRow.status !== 'promoted_memory') || Number(dbRow.expires_at_ms) <= now) {
      recordTelemetryDrop(txBuffer, 'candidate_invalid_or_empty')
      return { ok: false }
    }
    if (Number(dbRow.updated_at_ms) !== expectedTs) {
      recordTelemetryDrop(txBuffer, 'candidate_invalid_or_empty')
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

/** Resolves, CAS-checks, and upserts or promotes a Radar candidate's linked observation inside `commitChatRadarDream`'s tx. */
export function resolveRadarLinkedObservationInTx(
  db: DatabaseSync,
  params: {
    priorLinkedObservationId: string | null; hasMemoryEdit: boolean; memoryEditBucket?: MemoryBucket
    failedPromotionOp?: boolean; skipPendingObservationUpsert?: boolean; disposition?: MemoryWriteDisposition
    pendingObservation?: PendingRadarObservationInput; expectedLinkedObservation?: ExpectedLinkedObservationSnapshot | null
    mergedIds: readonly string[]; rawEvidenceIds: readonly string[]; mergedEps: readonly string[]
    forgetRevision: number; now: number; redact: (text: string) => string; inBatchObsIds: Set<string>
    sameBatchForgottenMessageIds?: ReadonlySet<string>; sameBatchForgetDigests?: ReadonlySet<string>
    sameBatchGuardTexts?: readonly string[]; semanticTimeZone?: string; telemetry?: AttemptTelemetryBuffer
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
      linkedObservationId: currentId, disposition: params.disposition,
      evidenceMessageIds: params.mergedIds, now: params.now,
      sameBatchForgottenMessageIds: params.sameBatchForgottenMessageIds, telemetry: params.telemetry,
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
          && Number(live.expires_at_ms) > params.now && Number(live.guard_checked_forget_revision) >= params.forgetRevision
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
        currentId !== expected.id || !live || live.status !== 'provisional' || live.origin !== 'chat_radar'
        || Number(live.expires_at_ms) <= params.now || String(live.draft_fact) !== expected.draftFact
        || liveScope !== expected.scopeNote
        || (expected.updatedAtMs !== undefined && Number(live.updated_at_ms) !== expected.updatedAtMs)
      ) {
        return currentId
      }
    }
  }

  const nextId = upsertChatRadarLinkedObservation(db, {
    priorLinkedObservationId: currentId, pending: params.pendingObservation,
    evidenceMessageIds: params.mergedIds, rawEvidenceMessageIds: params.rawEvidenceIds,
    episodeKeys: params.mergedEps, forgetRevision: params.forgetRevision, now: params.now,
    redact: params.redact, sameBatchForgottenMessageIds: params.sameBatchForgottenMessageIds,
    sameBatchForgetDigests: params.sameBatchForgetDigests, sameBatchGuardTexts: params.sameBatchGuardTexts,
    matchesGuardIdentity: exactGuardIdentityMatches, deferEviction: true,
    semanticTimeZone: params.semanticTimeZone, telemetry: params.telemetry,
  })
  if (nextId) params.inBatchObsIds.add(nextId)
  return nextId
}

export { persistDreamCandidateRowsInTx } from './chat-dream-obs-coord.ts'

function obsTextHitsForgetGuard(
  db: DatabaseSync,
  texts: ReadonlyArray<string | null | undefined>,
  redact: (text: string) => string,
  sameBatchForgetDigests: ReadonlySet<string>,
  sameBatchGuardTexts?: readonly string[],
): boolean {
  for (const raw of texts) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    const candidates = new Set<string>([raw])
    const red = redact(raw).trim()
    if (red) candidates.add(red)
    const guard = buildForgottenGuardText(raw, redact)
    if (guard) candidates.add(guard)
    for (const c of candidates) {
      if (sameBatchGuardTexts?.length && exactGuardIdentityMatches(c, sameBatchGuardTexts)) {
        return true
      }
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
  ownValidIds?: string[]
  ownRawEvidenceIds?: string[]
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
    trustedBatchSourcesByCandId?: ReadonlyMap<string, { validIds: readonly string[]; rawIds: readonly string[] }>
    selectCandByIdStmt: ReturnType<DatabaseSync['prepare']>
    forgetFence: number
    sameBatchForgetDigests: ReadonlySet<string>
    sameBatchForgottenMessageIds: ReadonlySet<string>
    sameBatchGuardTexts?: readonly string[]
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
    const trusted = params.trustedBatchSourcesByCandId?.get(entry.candidateId)
    const batchIds = trusted?.validIds ?? entry.ownValidIds ?? entry.fullBatchIds ?? entry.mergedIds
    const batchRawIds = trusted?.rawIds ?? entry.ownRawEvidenceIds ?? entry.rawEvidenceIds
    if (!targetObsId) {
      if (batchIds.some((id) => !editSources.includes(id))) {
        const fullSources = [...new Set([...batchIds, ...editSources])]
        const fullRawSources = [...new Set([...batchRawIds, ...editRawSources, ...fullSources])]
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
    const fullRawSources = [...new Set([...obsSources, ...batchRawIds, ...editRawSources, ...fullSources])]
    if (
      hasContaminatedObservationSource(db, obsSources, params.sameBatchForgottenMessageIds)
      || hasContaminatedObservationSource(db, fullRawSources, params.sameBatchForgottenMessageIds)
      || obsTextHitsForgetGuard(db, [liveObs.draft_fact, stripDeferredBudgetMarker(liveScope)], params.redact, params.sameBatchForgetDigests, params.sameBatchGuardTexts)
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

export type DreamWatchWriteEntry = {
  opId: string; candidateId: string; ownedActiveWatchId?: string; originalMergeWatchId?: string
  nextStatus: ChatInterestCandidateRecord['status']
  priorWatchIds: string[]; validIds: string[]; mergedIds: string[]; mergedEps: string[]
  watchMergedIds: string[]; watchMergedEps: string[]; watchLastEvidenceAtMs: number
  boundaryTitles: Array<string | null | undefined>
  boundaryEntities: Array<{ entityKind?: string | null; entityId?: string | null }>
  boundaryQueries: Array<string | null | undefined>
  firstEvidenceAtMs: number; lastEvidenceAtMs: number; expiresAtMs: number; qualified: boolean
  item: { basis: ChatDreamBasis; shouldTrackPublicWatch: boolean; watchPlan?: ResolvedChatWatchPlan }
}

/** Executes Dream watch upserts/merges with P1-B write-time ownership revalidation and live post-eviction recomputation. */
export function applyDreamWatchWritesInTx(
  db: DatabaseSync,
  params: {
    entries: readonly DreamWatchWriteEntry[]
    grantId: string; grantGeneration: number; forgetRevision: number; now: number
    maxNewInferredWatches?: number; dispositionByOpId: ReadonlyMap<string, MemoryWriteDisposition>
    resolutionBoundaryByWatchId: ReadonlyMap<string, ResolutionBoundaryInfo>
    msgCreatedAtById: Map<string, number>
    msgMetaById: ReadonlyMap<string, { createdAtMs: number; episodeKey: string }>
    sessionEpisodeCache: Map<string, Map<string, { episodeKey: string; date: string }>>
    semanticTimeZone?: string
    txBuffer: AttemptTelemetryBuffer
  },
): {
  watchesCreated: number; watchesMerged: number; inferredWatchesCreated: number
  statusByCandidateId: Map<string, ChatInterestCandidateRecord['status']>
  persistedCandMeta: Map<string, {
    mergedIds: string[]; mergedEps: string[]; firstEvidenceAtMs: number; lastEvidenceAtMs: number; expiresAtMs: number
  }>
} {
  const inferredBudget = Math.max(0, Math.min(chatMaxNewWatchesPerDream, params.maxNewInferredWatches ?? chatMaxNewWatchesPerDream))
  let watchesCreated = 0
  let watchesMerged = 0
  let inferredWatchesCreated = 0
  const statusRank = (s: ChatInterestCandidateRecord['status']): number => (
    s === 'promoted_watch' ? 2 : s === 'promoted_memory' ? 1 : 0
  )
  const statusByCandidateId = new Map<string, ChatInterestCandidateRecord['status']>()
  const persistedCandMeta = new Map<string, {
    mergedIds: string[]; mergedEps: string[]; firstEvidenceAtMs: number; lastEvidenceAtMs: number; expiresAtMs: number
  }>()
  const replacedWatchIds = new Set<string>()
  const batchEvictedWatchIds = new Set<string>()
  const liveWatchIdsByCandId = new Map<string, string[]>()
  const selectMsgTsStmt = db.prepare('SELECT created_at_ms FROM messages WHERE id = ?')

  const resolveTsBounds = (ids: readonly string[]) => {
    let minTs = Infinity
    let maxTs = 0
    for (const id of ids) {
      let ts = params.msgCreatedAtById.get(id)
      if (ts === undefined) {
        const r = selectMsgTsStmt.get(id) as { created_at_ms?: number } | undefined
        if (r?.created_at_ms !== undefined) { ts = Number(r.created_at_ms); params.msgCreatedAtById.set(id, ts) }
      }
      if (ts !== undefined) {
        if (ts < minTs) minTs = ts
        if (ts > maxTs) maxTs = ts
      }
    }
    return { firstAt: minTs === Infinity ? 0 : minTs, lastAt: maxTs }
  }

  for (const entry of params.entries) {
    const { item, opId, candidateId } = entry
    const prevBatchStatus = statusByCandidateId.get(candidateId)
    let nextStatus = prevBatchStatus && statusRank(prevBatchStatus) > statusRank(entry.nextStatus)
      ? prevBatchStatus : entry.nextStatus

    let effectiveQualified = entry.qualified
    let useIds = entry.watchMergedIds
    let useLastAt = entry.watchLastEvidenceAtMs
    let ownershipLost = false
    let livePlan = item.watchPlan

    if (entry.ownedActiveWatchId) {
      const stillOwns = item.watchPlan
        ? (findMatchingActiveChatWatch(
            db, params.grantId, params.grantGeneration, item.watchPlan, params.forgetRevision, params.now,
          ) === entry.ownedActiveWatchId && isActiveChatWatchTarget(
            db, entry.ownedActiveWatchId, params.grantId, params.grantGeneration, params.forgetRevision, params.now,
          ))
        : isActiveChatWatchTarget(db, entry.ownedActiveWatchId, params.grantId, params.grantGeneration, params.forgetRevision, params.now)
      if (!stillOwns) ownershipLost = true
    }

    const hasLiveCandWatchState = liveWatchIdsByCandId.has(candidateId)
    if (ownershipLost || batchEvictedWatchIds.size > 0 || hasLiveCandWatchState) {
      const liveBoundary = resolveTopicLifecycleBoundary(db, {
        grantId: params.grantId, grantGeneration: params.grantGeneration, now: params.now,
        titles: entry.boundaryTitles, entities: entry.boundaryEntities,
        publicSearchQueries: entry.boundaryQueries, mergeIntoWatchId: entry.originalMergeWatchId,
        resolutionBoundaryByWatchId: params.resolutionBoundaryByWatchId,
      })
      const priorIdsForWatch = liveWatchIdsByCandId.get(candidateId) ?? entry.priorWatchIds
      const baseWatchIds = ownershipLost ? entry.validIds : [...new Set([...priorIdsForWatch, ...entry.validIds])]
      const postEvictionIds = filterPostLifecycleWatchIds(db, baseWatchIds, params.msgCreatedAtById, item.basis, liveBoundary)
      const freshPostIds = filterPostLifecycleWatchIds(db, entry.validIds, params.msgCreatedAtById, item.basis, liveBoundary)
      const postEpMap = resolveEvidenceEpisodeMap(
        db, postEvictionIds, params.msgMetaById, [], params.sessionEpisodeCache, params.semanticTimeZone,
      )
      const postEvictionEps = [...new Set([...postEpMap.values()])]
      const { firstAt, lastAt } = resolveTsBounds(postEvictionIds)
      const liveMergeWatchId = entry.originalMergeWatchId && isActiveChatWatchTarget(
        db, entry.originalMergeWatchId, params.grantId, params.grantGeneration, params.forgetRevision, params.now,
      ) ? entry.originalMergeWatchId : undefined
      if (livePlan && liveMergeWatchId !== livePlan.mergeIntoWatchId) {
        livePlan = { ...livePlan, mergeIntoWatchId: liveMergeWatchId }
      }
      effectiveQualified = freshPostIds.length > 0 && passesChatPromotionBasis({
        basis: item.basis, evidenceIds: postEvictionIds.slice(-chatMaxEvidencePerCandidate),
        episodeKeys: postEvictionEps, episodeByMessageId: postEpMap,
        lastEvidenceAtMs: lastAt, now: params.now, mergeIntoWatchId: liveMergeWatchId,
      })
      useIds = postEvictionIds
      useLastAt = lastAt
      entry.watchMergedIds = postEvictionIds
      entry.watchMergedEps = postEvictionEps
      if (postEvictionIds.length > 0) {
        entry.firstEvidenceAtMs = firstAt
        entry.lastEvidenceAtMs = lastAt
        entry.expiresAtMs = lastAt + chatCandidateTtlMs
      }
      if (ownershipLost) nextStatus = 'active'
    }

    if (effectiveQualified && item.shouldTrackPublicWatch && livePlan) {
      const watchOrigin = item.basis === 'explicit_tracking_request' ? 'explicit' : 'chat_dream'
      const allowNewWatch = entry.ownedActiveWatchId && !ownershipLost
        ? false
        : watchOrigin === 'explicit'
          || (item.basis !== 'existing_watch_reinforcement' && inferredWatchesCreated < inferredBudget)

      if (
        item.basis === 'existing_watch_reinforcement'
        && !isActiveChatWatchTarget(
          db, livePlan.mergeIntoWatchId, params.grantId, params.grantGeneration, params.forgetRevision, params.now,
        )
      ) {
        recordTelemetryDrop(params.txBuffer, 'watch_basis_unqualified')
      } else {
        const watchOutcome = upsertOrMergeChatWatch(db, {
          grantId: params.grantId, grantGeneration: params.grantGeneration, origin: watchOrigin,
          plan: livePlan, evidenceMessageIds: useIds, lastEvidenceAtMs: useLastAt,
          forgetRevision: params.forgetRevision, now: params.now, allowNewWatch, candidateId,
          telemetry: params.txBuffer, replacedWatchIds, evictedWatchIds: batchEvictedWatchIds,
        })
        if (watchOutcome) {
          if (watchOutcome.created) {
            watchesCreated++
            if (watchOrigin !== 'explicit') inferredWatchesCreated++
          } else {
            watchesMerged++
          }
          nextStatus = 'promoted_watch'
          recordPromotedCandidate(params.txBuffer, candidateId)
        }
      }
    } else {
      if (item.shouldTrackPublicWatch && livePlan && !effectiveQualified) {
        recordTelemetryDrop(params.txBuffer, 'watch_basis_unqualified')
      }
      if (nextStatus === 'active' && !item.shouldTrackPublicWatch) {
        const disp = params.dispositionByOpId.get(opId)
        if (disp && (disp.status === 'applied' || disp.status === 'reinforced')) {
          nextStatus = 'promoted_memory'
        }
      }
    }
    statusByCandidateId.set(candidateId, nextStatus)
    liveWatchIdsByCandId.set(candidateId, entry.watchMergedIds)
    persistedCandMeta.set(candidateId, {
      mergedIds: entry.watchMergedIds, mergedEps: entry.watchMergedEps,
      firstEvidenceAtMs: entry.firstEvidenceAtMs, lastEvidenceAtMs: entry.lastEvidenceAtMs, expiresAtMs: entry.expiresAtMs,
    })
  }
  return { watchesCreated, watchesMerged, inferredWatchesCreated, statusByCandidateId, persistedCandMeta }
}
