import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { normalizeChatSuppressionFingerprint } from './ambient-watch-chat.ts'
import { getAmbientGrant, readChatRadarDecisionRevision } from './ambient.ts'
import {
  computeSessionEpisodeKeys,
  hasForgetSuppression,
  parseStringArray,
} from './chat-dream-corpus.ts'
import type { ChatDreamCorpusGroup, ChatInterestCandidateRecord } from './chat-dream-corpus.ts'
import { readChatForgetSweepPrivacyRevision } from './chat-dream-forget.ts'
import { passesChatPromotionBasis } from './chat-dream-promotion.ts'
import type { ChatDreamBasis } from './chat-dream-promotion.ts'
import {
  applyChatWatchResolutions,
  chatCandidateTtlMs,
  chatMaxEvidencePerCandidate,
  chatMaxNewWatchesPerDream,
  upsertOrMergeChatWatch,
} from './chat-dream-watch-write.ts'
import type { ChatWatchResolution, ResolvedChatWatchPlan } from './chat-dream-watch-write.ts'
import { reconcileChatFastRadarJobsThroughSeq } from './chat-fast-radar-jobs.ts'
import { transaction } from './database.ts'
import {
  createAttemptTelemetryBuffer,
  dropHandler,
  mergeAttemptTelemetryBuffer,
  recordPromotedCandidate,
  recordTelemetryDrop,
} from '../memory-pipeline-telemetry.ts'
import type { AttemptTelemetryBuffer } from '../memory-pipeline-telemetry.ts'
import { latestForgetRevision } from './memory-forget-chain.ts'
import { applyMemoryEdits } from './memory-write.ts'
import type { MemoryEdit } from './memory-write.ts'
import { CHAT_AMBIENT_GRANT_ID } from './migration-chat-dream-radar.ts'
import { chatFastRadarSchemaAvailable } from './migration-chat-fast-radar.ts'
import { readState, saveState } from './runtime-state.ts'

export {
  chatDismissalLookbackMs,
  chatDreamCorpusLimit,
  chatDreamHumanClipBytes,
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
  readChatForgetSweepPrivacyRevision,
  readLastChatForgetSweepRevision,
  readLockedForgetRevision,
  readPendingChatForgetSweep,
  recordExchangeForgetSuppression,
} from './chat-dream-forget.ts'
export type { PendingChatForgetSweep } from './chat-dream-forget.ts'
export { chatImplicitRecencyMs, passesChatPromotionBasis } from './chat-dream-promotion.ts'
export type { ChatDreamBasis } from './chat-dream-promotion.ts'
export {
  chatCandidateTtlMs,
  chatMaxEvidencePerCandidate,
  chatMaxNewWatchesPerDream,
  chatWatchCheckIntervalMs,
  chatWatchLifetimeMs,
} from './chat-dream-watch-write.ts'
export type { ChatWatchResolution, ResolvedChatWatchPlan } from './chat-dream-watch-write.ts'

const chatRadarDreamLastRunKey = 'chat_radar_dream_last_run_at_ms'
const memoryDreamLeaseKey = 'memory_dream_lease_token'
const memoryDreamLeaseExpiresKey = 'memory_dream_lease_until_ms'
const chatDreamStaleAbort = 'chat_dream_stale_abort'

export type ChatRadarSnapshot = {
  chatGrantGeneration: number
  forgetRevision: number
  decisionRevision: number
  memoryRevision: number
  dreamLeaseToken?: number
  groups: ChatDreamCorpusGroup[]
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

function isCandidateForgetOrSuppressBlocked(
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
    maxNewInferredWatches?: number
  },
  telemetry?: AttemptTelemetryBuffer,
): {
  status: 'stale' | 'committed'
  watchesCreated: number
  watchesMerged: number
  watchesResolved: number
  inferredWatchesCreated: number
  memoriesApplied: number
} {
  try {
    return transaction(db, () => {
      if (!verifyCasSnapshot(db, snapshot, params.now)) {
        return {
          status: 'stale',
          watchesCreated: 0,
          watchesMerged: 0,
          watchesResolved: 0,
          inferredWatchesCreated: 0,
          memoriesApplied: 0,
        }
      }
      const txBuffer = createAttemptTelemetryBuffer()

      const msgMetaById = new Map<string, { createdAtMs: number; episodeKey: string }>()
      for (const g of snapshot.groups) {
        for (const m of g.messages) {
          msgMetaById.set(m.id, { createdAtMs: m.createdAtMs, episodeKey: m.episodeKey })
        }
      }

      db.prepare(`
        UPDATE chat_interest_candidates
        SET status = 'expired', updated_at_ms = ?
        WHERE status = 'active' AND expires_at_ms <= ?
      `).run(params.now, params.now)

      type ExistingCandidateRow = {
        id: string
        status: string
        evidence_message_ids_json: string
        episode_keys_json: string
        first_evidence_at_ms: number
        last_evidence_at_ms: number
        expires_at_ms: number
      }
      const selectExistingStmt = db.prepare('SELECT * FROM chat_interest_candidates WHERE topic_key = ?')
      const eligibleCandidates: Array<{
        item: ChatCandidateCommitItem
        normTopicKey: string
        validIds: string[]
      }> = []

      for (const item of params.candidates) {
        const validIds = [...new Set(item.evidenceMessageIds.filter((id) => msgMetaById.has(id)))]
        if (validIds.length === 0) continue

        const normTopicKey = normalizeChatSuppressionFingerprint(item.topicKey).slice(0, 180)
        if (!normTopicKey) continue

        const existing = selectExistingStmt.get(normTopicKey) as ExistingCandidateRow | undefined
        if (isCandidateForgetOrSuppressBlocked(db, {
          existingStatus: existing?.status,
          title: item.watchPlan?.title ?? item.title,
          entityKind: item.watchPlan?.entityKind ?? item.entityKind,
          entityId: item.watchPlan?.entityId ?? item.entityId,
          publicSearchQuery: item.watchPlan?.publicSearchQuery ?? item.publicSearchQuery,
        })) {
          recordTelemetryDrop(txBuffer, 'candidate_forget_suppressed')
          continue
        }
        eligibleCandidates.push({ item, normTopicKey, validIds })
      }

      const candidateEdits = eligibleCandidates.flatMap((c) => (c.item.memoryEdit ? [c.item.memoryEdit] : []))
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

      const inferredBudget = Math.max(
        0,
        Math.min(chatMaxNewWatchesPerDream, params.maxNewInferredWatches ?? chatMaxNewWatchesPerDream),
      )
      let watchesCreated = 0
      let watchesMerged = 0
      let inferredWatchesCreated = 0
      const sessionEpisodeCache = new Map<string, Map<string, { episodeKey: string; date: string }>>()

      for (const { item, normTopicKey, validIds } of eligibleCandidates) {
        // Re-query current row so duplicate topicKeys in the same batch merge/update instead of colliding on INSERT.
        const existing = selectExistingStmt.get(normTopicKey) as ExistingCandidateRow | undefined
        if (existing?.status === 'suppressed') continue
        const isCarryover = existing && (
          existing.status === 'active'
          || (existing.status === 'promoted_watch' && Number(existing.expires_at_ms) > params.now)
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
            allowNewWatch: watchOrigin === 'explicit' || inferredWatchesCreated < inferredBudget,
            candidateId,
            telemetry: txBuffer,
          })
          if (watchOutcome) {
            if (watchOutcome.created) {
              watchesCreated++
              if (watchOrigin !== 'explicit') inferredWatchesCreated++
            } else {
              watchesMerged++
            }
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
        reconcileChatFastRadarJobsThroughSeq(db, group.sessionId, group.toSeq, params.now)
      }
      txBuffer.watermarksAdvanced = advanced
      txBuffer.inferredWatchesCreated = inferredWatchesCreated
      saveState(db, chatRadarDreamLastRunKey, String(params.now))

      if (telemetry) mergeAttemptTelemetryBuffer(telemetry, txBuffer)
      return {
        status: 'committed',
        watchesCreated,
        watchesMerged,
        watchesResolved,
        inferredWatchesCreated,
        memoriesApplied,
      }
    })
  } catch (error) {
    if (error instanceof Error && error.message === chatDreamStaleAbort) {
      return {
        status: 'stale',
        watchesCreated: 0,
        watchesMerged: 0,
        watchesResolved: 0,
        inferredWatchesCreated: 0,
        memoriesApplied: 0,
      }
    }
    throw error
  }
}

export function commitChatFastWatches(
  db: DatabaseSync,
  snapshot: Pick<ChatRadarSnapshot, 'chatGrantGeneration' | 'forgetRevision' | 'decisionRevision'> & {
    privacyRevision?: number
  },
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
    maxNewInferredWatches?: number
    fastJobLease?: { id: string; leaseToken: string }
  },
  telemetry?: AttemptTelemetryBuffer,
): {
  status: 'stale' | 'committed'
  watchesCreated: number
  watchesMerged: number
  watchesResolved: number
  inferredWatchesCreated: number
} {
  try {
    return transaction(db, () => {
      if (params.fastJobLease) {
        if (!chatFastRadarSchemaAvailable(db)) {
          return { status: 'stale', watchesCreated: 0, watchesMerged: 0, watchesResolved: 0, inferredWatchesCreated: 0 }
        }
        const activeLease = db.prepare(`
          SELECT 1 FROM chat_fast_radar_jobs
          WHERE id = ? AND status = 'running' AND lease_token = ? AND lease_until_ms > ?
        `).get(params.fastJobLease.id, params.fastJobLease.leaseToken, params.now)
        if (!activeLease) {
          return { status: 'stale', watchesCreated: 0, watchesMerged: 0, watchesResolved: 0, inferredWatchesCreated: 0 }
        }
      }

      const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)
      if (
        !grant?.enabled
        || grant.grantGeneration !== snapshot.chatGrantGeneration
        || latestForgetRevision(db) !== snapshot.forgetRevision
        || (snapshot.privacyRevision !== undefined && readChatForgetSweepPrivacyRevision(db) !== snapshot.privacyRevision)
        || readChatRadarDecisionRevision(db) !== snapshot.decisionRevision
      ) {
        return { status: 'stale', watchesCreated: 0, watchesMerged: 0, watchesResolved: 0, inferredWatchesCreated: 0 }
      }
      const txBuffer = createAttemptTelemetryBuffer()
      const inferredBudget = Math.max(0, params.maxNewInferredWatches ?? chatMaxNewWatchesPerDream)

      let watchesCreated = 0
      let watchesMerged = 0
      let inferredWatchesCreated = 0

      for (const entry of params.watches) {
        if (entry.evidenceMessageIds.length === 0) continue
        const normTopicKey = normalizeChatSuppressionFingerprint(entry.topicKey).slice(0, 180)
        const existing = normTopicKey
          ? (db.prepare(`
              SELECT id, status, evidence_message_ids_json, episode_keys_json, first_evidence_at_ms, last_evidence_at_ms
              FROM chat_interest_candidates WHERE topic_key = ?
            `).get(normTopicKey) as {
              id: string; status: string; evidence_message_ids_json: string; episode_keys_json: string
              first_evidence_at_ms: number; last_evidence_at_ms: number
            } | undefined)
          : undefined

        if (isCandidateForgetOrSuppressBlocked(db, {
          existingStatus: existing?.status,
          title: entry.plan.title,
          entityKind: entry.plan.entityKind,
          entityId: entry.plan.entityId,
          publicSearchQuery: entry.plan.publicSearchQuery,
        })) {
          recordTelemetryDrop(txBuffer, 'candidate_forget_suppressed')
          continue
        }

        const candidateId = existing?.id ?? randomUUID()
        const watchOrigin = entry.basis === 'explicit_tracking_request' ? 'explicit' : 'chat_fast'
        const outcome = upsertOrMergeChatWatch(db, {
          grantId: CHAT_AMBIENT_GRANT_ID,
          grantGeneration: snapshot.chatGrantGeneration,
          origin: watchOrigin,
          plan: entry.plan,
          evidenceMessageIds: entry.evidenceMessageIds,
          lastEvidenceAtMs: entry.lastEvidenceAtMs,
          forgetRevision: snapshot.forgetRevision,
          now: params.now,
          allowNewWatch: watchOrigin === 'explicit' || inferredWatchesCreated < inferredBudget,
          candidateId,
          telemetry: txBuffer,
        })
        if (!outcome) continue
        if (outcome.created) {
          watchesCreated++
          if (watchOrigin !== 'explicit') inferredWatchesCreated++
        } else {
          watchesMerged++
        }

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
          } else {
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
      if (params.fastJobLease) {
        const completed = db.prepare(`
          UPDATE chat_fast_radar_jobs
          SET status = 'completed', lease_token = NULL, lease_until_ms = NULL, updated_at_ms = ?
          WHERE id = ? AND status = 'running' AND lease_token = ? AND lease_until_ms > ?
        `).run(params.now, params.fastJobLease.id, params.fastJobLease.leaseToken, params.now)
        if (Number(completed.changes ?? 0) !== 1) {
          throw new Error(chatDreamStaleAbort)
        }
      }

      txBuffer.inferredWatchesCreated = inferredWatchesCreated
      if (telemetry) mergeAttemptTelemetryBuffer(telemetry, txBuffer)
      return { status: 'committed', watchesCreated, watchesMerged, watchesResolved, inferredWatchesCreated }
    })
  } catch (error) {
    if (error instanceof Error && error.message === chatDreamStaleAbort) {
      return { status: 'stale', watchesCreated: 0, watchesMerged: 0, watchesResolved: 0, inferredWatchesCreated: 0 }
    }
    throw error
  }
}
