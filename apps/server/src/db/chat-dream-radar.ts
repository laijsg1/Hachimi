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
import { getAmbientGrant, readChatRadarDecisionRevision } from './ambient.ts'
import { computeSessionEpisodeKeys, parseAnchorText, parseStringArray } from './chat-dream-corpus.ts'
import type { ChatDreamCorpusGroup, ChatInterestCandidateRecord } from './chat-dream-corpus.ts'
import { chatImplicitRecencyMs, passesChatPromotionBasis } from './chat-dream-promotion.ts'
import type { ChatDreamBasis } from './chat-dream-promotion.ts'
import { limitBytes } from './context-text.ts'
import { transaction } from './database.ts'
import {
  createAttemptTelemetryBuffer,
  dropHandler,
  mergeAttemptTelemetryBuffer,
  recordCapacityBlocked,
  recordPromotedCandidate,
  recordTelemetryDrop,
} from '../memory-pipeline-telemetry.ts'
import type { AttemptTelemetryBuffer, WatchCapacityBlockReason } from '../memory-pipeline-telemetry.ts'
import { latestForgetRevision } from './memory-forget-chain.ts'
import { applyMemoryEdits } from './memory-write.ts'
import type { MemoryEdit } from './memory-write.ts'
import { ambientV5SchemaAvailable } from './migration-ambient-v5.ts'
import { CHAT_AMBIENT_GRANT_ID, chatDreamRadarSchemaAvailable } from './migration-chat-dream-radar.ts'
import { readState, saveState } from './runtime-state.ts'

export {
  chatDismissalLookbackMs,
  chatDreamCorpusLimit,
  chatEpisodeGapMs,
  chatRadarDreamDue,
  collectChatDreamCorpus,
  computeEpisodeKey,
  computeSessionEpisodeKeys,
  expireStaleChatCandidates,
  hasChatRadarPendingCorpus,
  hasForgetSuppression,
  listActiveChatCandidates,
  listActiveMemoryItemsForChatRadar,
  listExistingWatchesForChatDream,
  listFastWindowContext,
  listRecentChatDismissals,
  readAssistantDisambiguationContext,
  readChatRadarResumedAtMs,
} from './chat-dream-corpus.ts'
export type {
  ChatDismissalRecord,
  ChatDreamCorpusGroup,
  ChatDreamCorpusMessage,
  ChatInterestCandidateRecord,
  ExistingChatDreamWatch,
} from './chat-dream-corpus.ts'
export {
  cascadeForgetChatRadarSync,
  collectForgetChainItemIds,
  collectSourceMessageIdsForItems,
  commitChatForgetSweep,
  exactGuardIdentityMatches,
  hasPendingChatForgetSweep,
  listActiveGuardsForChatSweep,
  readLastChatForgetSweepRevision,
  readLockedForgetRevision,
  readPendingChatForgetSweep,
  recordExchangeForgetSuppression,
} from './chat-dream-forget.ts'
export type { PendingChatForgetSweep } from './chat-dream-forget.ts'
export { chatImplicitRecencyMs, passesChatPromotionBasis } from './chat-dream-promotion.ts'
export type { ChatDreamBasis } from './chat-dream-promotion.ts'

export const chatCandidateTtlMs = 45 * 86_400_000
export const chatWatchLifetimeMs = 30 * 86_400_000
export const chatWatchCheckIntervalMs = 1_800_000
export const chatMaxEvidencePerCandidate = 8
export const chatMaxNewWatchesPerDream = 2

const chatRadarDreamLastRunKey = 'chat_radar_dream_last_run_at_ms'
const memoryDreamLeaseKey = 'memory_dream_lease_token'
const memoryDreamLeaseExpiresKey = 'memory_dream_lease_until_ms'
const nonBlankWTitleSql = "trim(replace(w.title, char(12288), ' ')) <> ''"
const chatDreamStaleAbort = 'chat_dream_stale_abort'

export type ChatRadarSnapshot = {
  chatGrantGeneration: number
  forgetRevision: number
  decisionRevision: number
  memoryRevision: number
  dreamLeaseToken?: number
  groups: ChatDreamCorpusGroup[]
}

export type ResolvedChatWatchPlan = Pick<
  WatchItem,
  'kind' | 'title' | 'entityKind' | 'entityId' | 'queryTemplate' | 'resolvedPublicQuery' | 'publicSearchQuery'
> & {
  userContextAnchor: string
  mergeIntoWatchId?: string
  linkToWatchId?: string
  linkReason?: string
}

export type ChatCandidateCommitItem = {
  topicKey: string
  title: string
  anchor: string
  entityKind: string | null
  entityId: string | null
  publicSearchQuery: string | null
  basis: ChatDreamBasis
  evidenceMessageIds: string[]
  shouldSaveInterestMemory: boolean
  shouldTrackPublicWatch: boolean
  watchPlan?: ResolvedChatWatchPlan
  memoryEdit?: MemoryEdit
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

function upsertOrMergeChatWatch(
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

function applyChatWatchResolutions(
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

function resolveEvidenceEpisodeMap(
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

function normalizeMemoryMatchKey(category: string | undefined, content: string): string {
  return `${category ?? ''}\0${content.normalize('NFKC').trim()}`
}

function verifyCasSnapshot(db: DatabaseSync, snapshot: ChatRadarSnapshot, now: number): boolean {
  if (snapshot.dreamLeaseToken !== undefined) {
    const lease = Number(readState(db, memoryDreamLeaseKey) ?? 0)
    const expires = Number(readState(db, memoryDreamLeaseExpiresKey) ?? 0)
    if (lease !== snapshot.dreamLeaseToken || expires <= now) return false
  }
  const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)
  if (!grant?.enabled || grant.grantGeneration !== snapshot.chatGrantGeneration) return false
  if (latestForgetRevision(db) !== snapshot.forgetRevision) return false
  if (readChatRadarDecisionRevision(db) !== snapshot.decisionRevision) return false
  return true
}

export function commitChatRadarDream(
  db: DatabaseSync,
  snapshot: ChatRadarSnapshot,
  params: {
    candidates: readonly ChatCandidateCommitItem[]
    memoryEdits: readonly MemoryEdit[]
    resolutions: readonly ChatWatchResolution[]
    now: number
    redact: (text: string) => string
  },
  telemetry?: AttemptTelemetryBuffer,
): {
  status: 'stale' | 'committed'
  watchesCreated: number
  watchesMerged: number
  watchesResolved: number
  memoriesApplied: number
} {
  try {
    return transaction(db, () => {
      if (!verifyCasSnapshot(db, snapshot, params.now)) {
        return { status: 'stale', watchesCreated: 0, watchesMerged: 0, watchesResolved: 0, memoriesApplied: 0 }
      }
      const txBuffer = createAttemptTelemetryBuffer()

      const msgMetaById = new Map<string, { createdAtMs: number; episodeKey: string }>()
      for (const g of snapshot.groups) {
        for (const m of g.messages) {
          msgMetaById.set(m.id, { createdAtMs: m.createdAtMs, episodeKey: m.episodeKey })
        }
      }

      const candidateEdits = params.candidates.flatMap((c) => (c.memoryEdit ? [c.memoryEdit] : []))
      const allMemoryEdits = [...candidateEdits, ...params.memoryEdits]
      let memoriesApplied = 0
      const writtenMemoryKeys = new Set<string>()
      if (allMemoryEdits.length > 0) {
        const memRevBefore = Number(readState(db, 'memory_revision') ?? 1)
        const memResult = applyMemoryEdits(db, allMemoryEdits, {
          snapshotRevision: snapshot.memoryRevision,
          guardForgetRevision: snapshot.forgetRevision,
          author: { kind: 'dream' },
          now: params.now,
          redact: params.redact,
          onDrop: dropHandler(txBuffer),
        })
        if (memResult.status === 'forgotten') {
          throw new Error(chatDreamStaleAbort)
        }
        memoriesApplied = memResult.applied
        if (memoriesApplied > 0) {
          const createdRows = db.prepare(`
            SELECT category, content FROM memory_items
            WHERE status = 'active' AND created_revision = ?
          `).all(memRevBefore + 1) as Array<{ category: string; content: string }>
          for (const r of createdRows) {
            writtenMemoryKeys.add(normalizeMemoryMatchKey(r.category, r.content))
          }
        }
      }

      db.prepare(`
        UPDATE chat_interest_candidates
        SET status = 'expired', updated_at_ms = ?
        WHERE status = 'active' AND expires_at_ms <= ?
      `).run(params.now, params.now)

      let watchesCreated = 0
      let watchesMerged = 0
      const sessionEpisodeCache = new Map<string, Map<string, { episodeKey: string; date: string }>>()

      for (const item of params.candidates) {
        const validIds = [...new Set(item.evidenceMessageIds.filter((id) => msgMetaById.has(id)))]
        if (validIds.length === 0) continue

        const normTopicKey = normalizeChatSuppressionFingerprint(item.topicKey).slice(0, 180)
        if (!normTopicKey) continue

        const existing = db.prepare('SELECT * FROM chat_interest_candidates WHERE topic_key = ?').get(normTopicKey) as {
          id: string
          status: string
          evidence_message_ids_json: string
          episode_keys_json: string
          first_evidence_at_ms: number
          last_evidence_at_ms: number
          expires_at_ms: number
        } | undefined

        if (existing?.status === 'suppressed') continue

        const isCarryover = existing && (
          existing.status === 'active'
          || (existing.status === 'promoted_memory' && Number(existing.expires_at_ms) > params.now)
        )
        const priorIds = isCarryover ? parseStringArray(existing.evidence_message_ids_json) : []
        const priorEps = isCarryover ? parseStringArray(existing.episode_keys_json) : []
        const newTimestamps = validIds.map((id) => msgMetaById.get(id)!.createdAtMs)
        const newEpKeys = validIds.map((id) => msgMetaById.get(id)!.episodeKey)

        const mergedIds = [...new Set([...priorIds, ...validIds])].slice(-chatMaxEvidencePerCandidate)
        const mergedEps = [...new Set([...priorEps, ...newEpKeys])]
        const firstEvidenceAtMs = isCarryover
          ? Math.min(Number(existing.first_evidence_at_ms), ...newTimestamps)
          : Math.min(...newTimestamps)
        const lastEvidenceAtMs = isCarryover
          ? Math.max(Number(existing.last_evidence_at_ms), ...newTimestamps)
          : Math.max(...newTimestamps)
        const expiresAtMs = lastEvidenceAtMs + chatCandidateTtlMs

        const episodeByMessageId = resolveEvidenceEpisodeMap(db, mergedIds, msgMetaById, priorEps, sessionEpisodeCache)
        const qualified = passesChatPromotionBasis({
          basis: item.basis,
          evidenceIds: mergedIds,
          episodeKeys: mergedEps,
          episodeByMessageId,
          lastEvidenceAtMs,
          now: params.now,
          mergeIntoWatchId: item.watchPlan?.mergeIntoWatchId,
        })

        const candidateId = existing?.id ?? randomUUID()
        let nextStatus: ChatInterestCandidateRecord['status'] = existing?.status === 'promoted_watch'
          ? 'promoted_watch'
          : existing?.status === 'promoted_memory'
            ? 'promoted_memory'
            : 'active'

        if (qualified && item.shouldTrackPublicWatch && item.watchPlan) {
          const watchOrigin = item.basis === 'explicit_tracking_request' ? 'explicit' : 'chat_dream'
          const watchOutcome = upsertOrMergeChatWatch(db, {
            grantId: CHAT_AMBIENT_GRANT_ID,
            grantGeneration: snapshot.chatGrantGeneration,
            origin: watchOrigin,
            plan: item.watchPlan,
            evidenceMessageIds: mergedIds,
            lastEvidenceAtMs,
            forgetRevision: snapshot.forgetRevision,
            now: params.now,
            allowNewWatch: watchOrigin === 'explicit' || watchesCreated < chatMaxNewWatchesPerDream,
            candidateId,
            telemetry: txBuffer,
          })
          if (watchOutcome) {
            if (watchOutcome.created) watchesCreated++
            else watchesMerged++
            nextStatus = 'promoted_watch'
            recordPromotedCandidate(txBuffer, candidateId)
          }
        } else {
          if (item.shouldTrackPublicWatch && item.watchPlan && !qualified) {
            recordTelemetryDrop(txBuffer, 'watch_basis_unqualified')
          }
          if (nextStatus === 'active' && !item.shouldTrackPublicWatch && item.memoryEdit && 'content' in item.memoryEdit) {
            const memCat = item.memoryEdit.category ?? (item.memoryEdit.bucket === 'user' ? 'preference' : 'ongoing_fact')
            const memKey = normalizeMemoryMatchKey(memCat, params.redact(item.memoryEdit.content))
            if (writtenMemoryKeys.has(memKey)) {
              nextStatus = 'promoted_memory'
            }
          }
        }

        if (existing) {
          db.prepare(`
            UPDATE chat_interest_candidates
            SET title = ?, anchor = ?, entity_kind = ?, entity_id = ?, public_search_query = ?,
                evidence_message_ids_json = ?, episode_keys_json = ?,
                first_evidence_at_ms = ?, last_evidence_at_ms = ?, expires_at_ms = ?,
                guard_checked_forget_revision = ?, status = ?, updated_at_ms = ?
            WHERE id = ?
          `).run(
            item.title,
            item.anchor,
            item.entityKind,
            item.entityId,
            item.publicSearchQuery,
            JSON.stringify(mergedIds),
            JSON.stringify(mergedEps),
            firstEvidenceAtMs,
            lastEvidenceAtMs,
            expiresAtMs,
            snapshot.forgetRevision,
            nextStatus,
            params.now,
            existing.id,
          )
        } else {
          db.prepare(`
            INSERT INTO chat_interest_candidates (
              id, topic_key, title, anchor, entity_kind, entity_id, public_search_query,
              evidence_message_ids_json, episode_keys_json, first_evidence_at_ms, last_evidence_at_ms,
              expires_at_ms, guard_checked_forget_revision, status, updated_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            candidateId,
            normTopicKey,
            item.title,
            item.anchor,
            item.entityKind,
            item.entityId,
            item.publicSearchQuery,
            JSON.stringify(mergedIds),
            JSON.stringify(mergedEps),
            firstEvidenceAtMs,
            lastEvidenceAtMs,
            expiresAtMs,
            snapshot.forgetRevision,
            nextStatus,
            params.now,
          )
        }
      }

      const watchesResolved = applyChatWatchResolutions(db, CHAT_AMBIENT_GRANT_ID, params.resolutions, params.now)

      const advanceStmt = db.prepare(`
        UPDATE memory_review_watermarks
        SET radar_dreamed_through_seq = ?, last_radar_dreamed_at_ms = ?
        WHERE session_id = ? AND radar_dreamed_through_seq = ? AND reviewed_through_seq >= ?
      `)
      let advanced = 0
      for (const group of snapshot.groups) {
        const updated = advanceStmt.run(group.toSeq, params.now, group.sessionId, group.fromSeq, group.toSeq)
        if (!updated.changes) throw new Error(chatDreamStaleAbort)
        if (Number(updated.changes) > 0) advanced++
      }
      txBuffer.watermarksAdvanced = advanced
      saveState(db, chatRadarDreamLastRunKey, String(params.now))

      if (telemetry) mergeAttemptTelemetryBuffer(telemetry, txBuffer)
      return { status: 'committed', watchesCreated, watchesMerged, watchesResolved, memoriesApplied }
    })
  } catch (error) {
    if (error instanceof Error && error.message === chatDreamStaleAbort) {
      return { status: 'stale', watchesCreated: 0, watchesMerged: 0, watchesResolved: 0, memoriesApplied: 0 }
    }
    throw error
  }
}

export function commitChatFastWatches(
  db: DatabaseSync,
  snapshot: Pick<ChatRadarSnapshot, 'chatGrantGeneration' | 'forgetRevision' | 'decisionRevision'>,
  params: {
    watches: readonly {
      topicKey: string
      basis?: 'explicit_tracking_request' | 'fast_unresolved_issue'
      plan: ResolvedChatWatchPlan
      evidenceMessageIds: readonly string[]
      lastEvidenceAtMs: number
      episodeKeys: readonly string[]
    }[]
    resolutions: readonly ChatWatchResolution[]
    now: number
  },
  telemetry?: AttemptTelemetryBuffer,
): { status: 'stale' | 'committed'; watchesCreated: number; watchesMerged: number; watchesResolved: number } {
  return transaction(db, () => {
    const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)
    if (
      !grant?.enabled
      || grant.grantGeneration !== snapshot.chatGrantGeneration
      || latestForgetRevision(db) !== snapshot.forgetRevision
      || readChatRadarDecisionRevision(db) !== snapshot.decisionRevision
    ) {
      return { status: 'stale', watchesCreated: 0, watchesMerged: 0, watchesResolved: 0 }
    }
    const txBuffer = createAttemptTelemetryBuffer()

    let watchesCreated = 0
    let watchesMerged = 0

    for (const entry of params.watches) {
      if (entry.evidenceMessageIds.length === 0) continue
      const normTopicKey = normalizeChatSuppressionFingerprint(entry.topicKey).slice(0, 180)
      const existing = normTopicKey
        ? (db.prepare('SELECT id, status, evidence_message_ids_json, episode_keys_json, first_evidence_at_ms, last_evidence_at_ms FROM chat_interest_candidates WHERE topic_key = ?')
            .get(normTopicKey) as {
              id: string; status: string; evidence_message_ids_json: string; episode_keys_json: string
              first_evidence_at_ms: number; last_evidence_at_ms: number
            } | undefined)
        : undefined
      const candidateId = existing?.id ?? randomUUID()
      const outcome = upsertOrMergeChatWatch(db, {
        grantId: CHAT_AMBIENT_GRANT_ID,
        grantGeneration: snapshot.chatGrantGeneration,
        origin: entry.basis === 'explicit_tracking_request' ? 'explicit' : 'chat_fast',
        plan: entry.plan,
        evidenceMessageIds: entry.evidenceMessageIds,
        lastEvidenceAtMs: entry.lastEvidenceAtMs,
        forgetRevision: snapshot.forgetRevision,
        now: params.now,
        allowNewWatch: true,
        candidateId,
        telemetry: txBuffer,
      })
      if (!outcome) continue
      if (outcome.created) watchesCreated++
      else watchesMerged++

      if (normTopicKey) {
        if (!existing) {
          db.prepare(`
            INSERT INTO chat_interest_candidates (
              id, topic_key, title, anchor, entity_kind, entity_id, public_search_query,
              evidence_message_ids_json, episode_keys_json, first_evidence_at_ms, last_evidence_at_ms,
              expires_at_ms, guard_checked_forget_revision, status, updated_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'promoted_watch', ?)
          `).run(
            candidateId,
            normTopicKey,
            entry.plan.title,
            entry.plan.userContextAnchor,
            entry.plan.entityKind,
            entry.plan.entityId,
            entry.plan.publicSearchQuery ?? null,
            JSON.stringify(entry.evidenceMessageIds.slice(-chatMaxEvidencePerCandidate)),
            JSON.stringify([...new Set(entry.episodeKeys)]),
            entry.lastEvidenceAtMs,
            entry.lastEvidenceAtMs,
            entry.lastEvidenceAtMs + chatCandidateTtlMs,
            snapshot.forgetRevision,
            params.now,
          )
          recordPromotedCandidate(txBuffer, candidateId)
        } else if (existing.status !== 'suppressed') {
          const mergedIds = [...new Set([...parseStringArray(existing.evidence_message_ids_json), ...entry.evidenceMessageIds])]
            .slice(-chatMaxEvidencePerCandidate)
          const mergedEps = [...new Set([...parseStringArray(existing.episode_keys_json), ...entry.episodeKeys])]
          const firstAt = Math.min(Number(existing.first_evidence_at_ms), entry.lastEvidenceAtMs)
          const lastAt = Math.max(Number(existing.last_evidence_at_ms), entry.lastEvidenceAtMs)
          db.prepare(`
            UPDATE chat_interest_candidates
            SET title = ?, anchor = ?, entity_kind = ?, entity_id = ?, public_search_query = ?,
                evidence_message_ids_json = ?, episode_keys_json = ?,
                first_evidence_at_ms = ?, last_evidence_at_ms = ?, expires_at_ms = ?,
                guard_checked_forget_revision = ?, status = 'promoted_watch', updated_at_ms = ?
            WHERE id = ?
          `).run(
            entry.plan.title,
            entry.plan.userContextAnchor,
            entry.plan.entityKind,
            entry.plan.entityId,
            entry.plan.publicSearchQuery ?? null,
            JSON.stringify(mergedIds),
            JSON.stringify(mergedEps),
            firstAt,
            lastAt,
            lastAt + chatCandidateTtlMs,
            snapshot.forgetRevision,
            params.now,
            existing.id,
          )
          recordPromotedCandidate(txBuffer, existing.id)
        }
      }
    }

    const watchesResolved = applyChatWatchResolutions(db, CHAT_AMBIENT_GRANT_ID, params.resolutions, params.now)
    if (telemetry) mergeAttemptTelemetryBuffer(telemetry, txBuffer)
    return { status: 'committed', watchesCreated, watchesMerged, watchesResolved }
  })
}
