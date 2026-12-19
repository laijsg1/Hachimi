import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { MemoryCategory } from '@hachimi/protocol'
import { patrolPrivacyRevisionsMatch, type CapturedAmbientPrivacy } from './ambient-patrol-context.ts'
import { isCandidateTopicKeySuppressed, normalizeChatTopicKey } from './ambient-watch-chat.ts'
import { getAmbientGrant, readChatRadarDecisionRevision } from './ambient.ts'
import { hasForgetSuppression, parseStringArray } from './chat-dream-corpus.ts'
import type { ChatDreamCorpusGroup, ChatInterestCandidateRecord } from './chat-dream-corpus.ts'
import { readChatForgetSweepPrivacyRevision } from './chat-dream-forget.ts'
import { passesChatPromotionBasis } from './chat-dream-promotion.ts'
import type { ChatDreamBasis } from './chat-dream-promotion.ts'
import { hashChatTopicKey, mergeTopicHashesFromRawKeys } from './chat-dream-topic-hash.ts'
import {
  applyChatWatchResolutionsWithMeta,
  filterPostLifecycleWatchIds,
  findOwnedActiveWatchForPromotedCandidate,
  isActiveChatWatchTarget,
  isCandidateForgetOrSuppressBlocked,
  resolveFastWatchCandidateUpdate,
  resolveTopicLifecycleBoundary,
} from './chat-dream-lifecycle-helpers.ts'
import {
  buildTrustedBatchSourcesByCandIdInTx,
  collectSucceededPromotionBuckets,
  coordinateRadarObservationsInTx,
  findPostForgetSuppressedCandidatesInTx,
  persistDreamCandidateRowsInTx,
  type TrustedCandidateSources,
} from './chat-dream-obs-coord.ts'
import {
  applyDreamWatchWritesInTx,
  chatCandidateTtlMs,
  chatMaxEvidencePerCandidate,
  chatMaxNewWatchesPerDream,
  chatWatchStaleAbort,
  hasContaminatedRadarEvidence,
  hasForgottenWatchId,
  isExistingCandidateTainted,
  listChatWatchCasTargets,
  resolveDreamCandidatePrior,
  resolveEvidenceEpisodeMap,
  resolveRadarEditEligibility,
  resolveRadarLinkedObservationInTx,
  upsertOrMergeChatWatch,
  verifyRadarPromotionsBeforeNonForgetEdits,
} from './chat-dream-watch-write.ts'
import type {
  BatchCandidateState,
  CandidateDbRow,
  ChatWatchCasTarget,
  ChatWatchResolution,
  ExpectedLinkedObservationSnapshot,
  ResolvedChatWatchPlan,
} from './chat-dream-watch-write.ts'
import { reconcileChatFastRadarJobsThroughSeq } from './chat-fast-radar-jobs.ts'
import { transaction } from './database.ts'
import {
  createAttemptTelemetryBuffer,
  dropHandler,
  mergeAttemptTelemetryBuffer,
  recordPromotedCandidate,
  recordRadarReconciledOps,
  recordTelemetryDrop,
} from '../memory-pipeline-telemetry.ts'
import type { AttemptTelemetryBuffer } from '../memory-pipeline-telemetry.ts'
import { latestForgetRevision } from './memory-forget-chain.ts'
import {
  evictExcessMemoryObservations,
  expireStaleMemoryObservations,
} from './memory-observations.ts'
import type { PendingRadarObservationInput } from './memory-observations.ts'
import { applyMemoryEdits } from './memory-write.ts'
import type { MemoryEdit, MemoryWriteDisposition } from './memory-write.ts'
import { chatDreamIdentitySchemaAvailable } from './migration-chat-dream-identity.ts'
import { CHAT_AMBIENT_GRANT_ID } from './migration-chat-dream-radar.ts'
import { chatFastRadarSchemaAvailable } from './migration-chat-fast-radar.ts'
import { memoryObservationsSchemaAvailable } from './migration-memory-observations.ts'
import { readState, saveState } from './runtime-state.ts'

export {
  isCandidateTopicKeySuppressed,
  normalizeChatTopicKey,
} from './ambient-watch-chat.ts'
export {
  chatDismissalLookbackMs,
  chatDreamCorpusLimit,
  chatDreamHumanClipBytes,
  chatEpisodeGapMs,
  chatMaxVisibleCandidatesForDream,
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
  listLinkedChatCandidateObservationMap,
  listRecentChatDismissals,
  listVisibleChatCandidatesForDream,
  readAssistantDisambiguationContext,
  readChatRadarResumedAtMs,
} from './chat-dream-corpus.ts'
export type {
  ChatDismissalRecord,
  ChatDreamCorpusGroup,
  ChatDreamCorpusMessage,
  ChatInterestCandidateRecord,
  ChatVisibleCandidateRecord,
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
  hasContaminatedRadarEvidence,
  hasForgottenWatchId,
  hasSuppressedCandidateById,
  listChatWatchCasTargets,
} from './chat-dream-watch-write.ts'
export type { ChatWatchCasTarget, ChatWatchResolution, ResolvedChatWatchPlan } from './chat-dream-watch-write.ts'

const chatRadarDreamLastRunKey = 'chat_radar_dream_last_run_at_ms'
const memoryDreamLeaseKey = 'memory_dream_lease_token'
const memoryDreamLeaseExpiresKey = 'memory_dream_lease_until_ms'
const chatDreamStaleAbort = 'chat_dream_stale_abort'

export type ChatVisibleCandidateSnapshotEntry = {
  updatedAtMs: number
  topicKey: string
  status: string
}

export type ChatRadarSnapshot = {
  chatGrantGeneration: number
  forgetRevision: number
  decisionRevision: number
  memoryRevision: number
  privacyRevision?: number
  patrolPrivacy?: CapturedAmbientPrivacy
  dreamLeaseToken?: number
  groups: ChatDreamCorpusGroup[]
  visibleCandidateSnapshot?: ReadonlyMap<string, ChatVisibleCandidateSnapshotEntry>
}

export type ChatCandidateCommitItem = {
  opId?: string
  topicKey: string
  mergeIntoCandidateId?: string
  expectedUpdatedAtMs?: number
  title: string
  anchor: string
  entityKind: string | null
  entityId: string | null
  publicSearchQuery: string | null
  basis: ChatDreamBasis
  evidenceMessageIds: string[]
  rawEvidenceMessageIds?: string[]
  shouldSaveInterestMemory: boolean
  shouldTrackPublicWatch: boolean
  hasValidOrDismissedWatchIntent?: boolean
  watchPlan?: ResolvedChatWatchPlan
  memoryEdit?: MemoryEdit
  pendingObservation?: PendingRadarObservationInput
  expectedLinkedObservation?: ExpectedLinkedObservationSnapshot | null
}

const staleRadarCommitResult = {
  status: 'stale' as const,
  watchesCreated: 0, watchesMerged: 0, watchesResolved: 0, inferredWatchesCreated: 0,
  memoriesApplied: 0, memoriesReinforced: 0, radarReconciledOps: 0, candidatesUpserted: 0,
  observationsProposed: 0, observationsCorroborated: 0, observationsPromoted: 0,
}

const staleFastCommitResult = {
  status: 'stale' as const, watchesCreated: 0, watchesMerged: 0, watchesResolved: 0, inferredWatchesCreated: 0,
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
  if (snapshot.privacyRevision !== undefined && readChatForgetSweepPrivacyRevision(db) !== snapshot.privacyRevision) return false
  if (snapshot.patrolPrivacy !== undefined && !patrolPrivacyRevisionsMatch(db, snapshot.patrolPrivacy)) return false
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
    semanticTimeZone?: string
  },
  telemetry?: AttemptTelemetryBuffer,
): {
  status: 'stale' | 'committed'
  watchesCreated: number
  watchesMerged: number
  watchesResolved: number
  inferredWatchesCreated: number
  memoriesApplied: number
  memoriesReinforced: number
  radarReconciledOps: number
  candidatesUpserted: number
  observationsProposed: number
  observationsCorroborated: number
  observationsPromoted: number
} {
  try {
    return transaction(db, () => {
      if (!verifyCasSnapshot(db, snapshot, params.now)) {
        return { ...staleRadarCommitResult }
      }
      const txBuffer = createAttemptTelemetryBuffer()
      const hasIdentity = chatDreamIdentitySchemaAvailable(db)
      const hasObsSchema = memoryObservationsSchemaAvailable(db)

      const msgMetaById = new Map<string, { createdAtMs: number; episodeKey: string }>()
      const msgCreatedAtById = new Map<string, number>()
      for (const g of snapshot.groups) {
        for (const m of g.messages) {
          msgMetaById.set(m.id, { createdAtMs: m.createdAtMs, episodeKey: m.episodeKey })
          msgCreatedAtById.set(m.id, m.createdAtMs)
        }
      }

      db.prepare(`
        UPDATE chat_interest_candidates
        SET status = 'expired', updated_at_ms = ?
        WHERE status IN ('active', 'promoted_memory') AND expires_at_ms <= ?
      `).run(params.now, params.now)
      expireStaleMemoryObservations(db, params.now)
      const resMeta = applyChatWatchResolutionsWithMeta(db, CHAT_AMBIENT_GRANT_ID, params.resolutions, params.now)
      const watchesResolved = resMeta.resolvedCount

      const selectByTopicStmt = db.prepare('SELECT * FROM chat_interest_candidates WHERE topic_key = ?')
      const selectByIdStmt = db.prepare('SELECT * FROM chat_interest_candidates WHERE id = ?')
      const selectMsgTsStmt = db.prepare('SELECT created_at_ms FROM messages WHERE id = ?')
      const activeMemByRef = new Map<string, { category: MemoryCategory }>()
      for (const mRow of db.prepare("SELECT id, handle, category FROM memory_items WHERE status = 'active'").all() as Array<{
        id: string; handle: string | null; category: MemoryCategory
      }>) {
        activeMemByRef.set(mRow.id, { category: mRow.category })
        if (mRow.handle) activeMemByRef.set(mRow.handle, { category: mRow.category })
      }

      const inBatchById = new Map<string, BatchCandidateState>()
      const memBatchById = new Map<string, { evidenceIds: string[]; episodeKeys: string[] }>()
      const dbPriorMemByCandId = new Map<string, { ids: string[]; eps: string[] }>()
      const inBatchIdByTopicKey = new Map<string, string>()
      const sessionEpisodeCache = new Map<string, Map<string, { episodeKey: string; date: string }>>()

      const maxCreatedAt = (ids: readonly string[]): number => {
        let maxTs = 0
        for (const id of ids) {
          let ts = msgCreatedAtById.get(id)
          if (ts === undefined) {
            const r = selectMsgTsStmt.get(id) as { created_at_ms?: number } | undefined
            if (r?.created_at_ms !== undefined) { ts = Number(r.created_at_ms); msgCreatedAtById.set(id, ts) }
          }
          if (ts !== undefined && ts > maxTs) maxTs = ts
        }
        return maxTs
      }
      const eligibleCandidates: Array<{
        item: ChatCandidateCommitItem
        opId: string
        candidateId: string
        targetTopicKey: string
        originalMergeWatchId?: string
        validIds: string[]
        ownValidIds: string[]
        ownRawEvidenceIds: string[]
        ownEps: string[]
        priorWatchIds: string[]
        priorMemIds: string[]
        priorMemEps: string[]
        rawEvidenceIds: string[]
        fullBatchIds: string[]
        effectiveMemoryEdit?: MemoryEdit
        priorGuardRev?: number
        priorLinkedObservationId: string | null
        expectedLinkedObservation?: ExpectedLinkedObservationSnapshot | null
        ownedActiveWatchId?: string
        nextStatus: ChatInterestCandidateRecord['status']
        mergedIds: string[]
        mergedEps: string[]
        watchMergedIds: string[]
        watchMergedEps: string[]
        watchLastEvidenceAtMs: number
        boundaryTitles: Array<string | null | undefined>
        boundaryEntities: Array<{ entityKind?: string | null; entityId?: string | null }>
        boundaryQueries: Array<string | null | undefined>
        mergedTopicHashes: string[]
        firstEvidenceAtMs: number
        lastEvidenceAtMs: number
        expiresAtMs: number
        qualified: boolean
      }> = []

      for (const item of params.candidates) {
        const rawEvidenceIds = [...new Set([
          ...(item.rawEvidenceMessageIds ?? []),
          ...item.evidenceMessageIds,
        ].map((id) => id.trim()).filter(Boolean))]
        const validIds = [...new Set(item.evidenceMessageIds.filter((id) => msgMetaById.has(id)))]
        if (validIds.length === 0) continue

        const normTopicKey = normalizeChatTopicKey(item.topicKey)
        if (!normTopicKey) continue

        if (
          hasContaminatedRadarEvidence(db, rawEvidenceIds)
          || isCandidateTopicKeySuppressed(db, normTopicKey)
          || hasForgetSuppression(db, item.topicKey)
          || hasForgottenWatchId(db, [item.watchPlan?.mergeIntoWatchId, item.watchPlan?.linkToWatchId])
        ) {
          recordTelemetryDrop(txBuffer, 'candidate_forget_suppressed')
          continue
        }

        const priorRes = resolveDreamCandidatePrior(db, {
          normTopicKey,
          mergeIntoCandidateId: item.mergeIntoCandidateId,
          expectedUpdatedAtMs: item.expectedUpdatedAtMs,
          visibleCandidateSnapshot: snapshot.visibleCandidateSnapshot,
          expiredInThisBatch: resMeta.expiredInThisBatch,
          forgetRevision: snapshot.forgetRevision,
          now: params.now,
          hasIdentity,
          inBatchById,
          inBatchIdByTopicKey,
          selectByIdStmt,
          selectByTopicStmt,
          txBuffer,
        })
        if (!priorRes.ok) continue
        const priorState = priorRes.priorState

        if (
          isCandidateForgetOrSuppressBlocked(db, {
            existingStatus: priorState?.status,
            title: item.title,
            anchor: item.anchor,
            entityKind: item.entityKind,
            entityId: item.entityId,
            publicSearchQuery: item.publicSearchQuery,
            extraTexts: [item.topicKey, normTopicKey],
          })
          || (item.watchPlan && isCandidateForgetOrSuppressBlocked(db, {
            existingStatus: priorState?.status,
            title: item.watchPlan.title,
            anchor: item.watchPlan.userContextAnchor,
            entityKind: item.watchPlan.entityKind,
            entityId: item.watchPlan.entityId,
            publicSearchQuery: item.watchPlan.publicSearchQuery,
            extraTexts: [item.watchPlan.resolvedPublicQuery, item.watchPlan.linkReason],
          }))
        ) {
          recordTelemetryDrop(txBuffer, 'candidate_forget_suppressed')
          continue
        }

        const originalMergeWatchId = item.watchPlan?.mergeIntoWatchId
        const verifiedMergeWatchId = originalMergeWatchId && isActiveChatWatchTarget(
          db, originalMergeWatchId, CHAT_AMBIENT_GRANT_ID, snapshot.chatGrantGeneration, snapshot.forgetRevision, params.now,
        ) ? originalMergeWatchId : undefined
        const effectiveWatchPlan = item.watchPlan
          ? (verifiedMergeWatchId === item.watchPlan.mergeIntoWatchId ? item.watchPlan : { ...item.watchPlan, mergeIntoWatchId: undefined })
          : undefined
        const effectiveItem = effectiveWatchPlan === item.watchPlan ? item : { ...item, watchPlan: effectiveWatchPlan }

        const priorActiveCarryover = Boolean(priorState && (
          priorState.status === 'active'
          || (priorState.status === 'promoted_memory' && priorState.expiresAtMs > params.now)
        ))
        const ownedActiveWatchId = priorState?.status === 'promoted_watch' && priorState.expiresAtMs > params.now
          ? findOwnedActiveWatchForPromotedCandidate(db, {
              grantId: CHAT_AMBIENT_GRANT_ID,
              grantGeneration: snapshot.chatGrantGeneration,
              priorEvidenceIds: priorState.evidenceIds,
              effectiveWatchPlan,
              forgetRevision: snapshot.forgetRevision,
              now: params.now,
            })
          : undefined
        const candCarryover = priorActiveCarryover || ownedActiveWatchId !== undefined
        const priorWatchIds = candCarryover ? priorState!.evidenceIds : []
        const memBatchPrior = priorState ? memBatchById.get(priorState.id) : undefined
        const priorMemIds = candCarryover ? (memBatchPrior?.evidenceIds ?? priorState!.evidenceIds) : []
        const priorMemEps = candCarryover ? (memBatchPrior?.episodeKeys ?? priorState!.episodeKeys) : []
        const newTimestamps = validIds.map((id) => msgMetaById.get(id)!.createdAtMs)
        const newEpKeys = validIds.map((id) => msgMetaById.get(id)!.episodeKey)

        const watchInputIds = [...new Set([...priorWatchIds, ...validIds])]
        const memMergedIds = [...new Set([...priorMemIds, ...validIds])]
        const promoEvidenceIds = memMergedIds.slice(-chatMaxEvidencePerCandidate)
        const memMergedEps = [...new Set([...priorMemEps, ...newEpKeys])]
        const firstEvidenceAtMs = candCarryover ? Math.min(priorState!.firstEvidenceAtMs, ...newTimestamps) : Math.min(...newTimestamps)
        const lastEvidenceAtMs = candCarryover ? Math.max(priorState!.lastEvidenceAtMs, ...newTimestamps) : Math.max(...newTimestamps)
        const expiresAtMs = lastEvidenceAtMs + chatCandidateTtlMs

        const boundaryTitles = [item.title, effectiveWatchPlan?.title, priorState?.title]
        const boundaryEntities = [
          { entityKind: item.entityKind, entityId: item.entityId },
          { entityKind: effectiveWatchPlan?.entityKind, entityId: effectiveWatchPlan?.entityId },
          { entityKind: priorState?.entityKind, entityId: priorState?.entityId },
        ]
        const boundaryQueries = [item.publicSearchQuery, effectiveWatchPlan?.publicSearchQuery, priorState?.publicSearchQuery]
        const boundary = resolveTopicLifecycleBoundary(db, {
          grantId: CHAT_AMBIENT_GRANT_ID,
          grantGeneration: snapshot.chatGrantGeneration,
          now: params.now,
          titles: boundaryTitles,
          entities: boundaryEntities,
          publicSearchQueries: boundaryQueries,
          mergeIntoWatchId: originalMergeWatchId,
          resolutionBoundaryByWatchId: resMeta.resolutionBoundaryByWatchId,
        })
        const watchMergedIds = filterPostLifecycleWatchIds(db, watchInputIds, msgCreatedAtById, item.basis, boundary)
        const freshWatchIds = filterPostLifecycleWatchIds(db, validIds, msgCreatedAtById, item.basis, boundary)
        const watchPromoIds = watchMergedIds.slice(-chatMaxEvidencePerCandidate)
        const watchEpByMsgId = resolveEvidenceEpisodeMap(db, watchMergedIds, msgMetaById, [], sessionEpisodeCache, params.semanticTimeZone)
        const watchMergedEps = [...new Set([...watchEpByMsgId.values()])]
        const watchLastEvidenceAtMs = maxCreatedAt(watchMergedIds)

        const qualified = freshWatchIds.length > 0 && passesChatPromotionBasis({
          basis: item.basis, evidenceIds: watchPromoIds, episodeKeys: watchMergedEps,
          episodeByMessageId: watchEpByMsgId, lastEvidenceAtMs: watchLastEvidenceAtMs,
          now: params.now, mergeIntoWatchId: verifiedMergeWatchId,
        })
        const memoryEpByMsgId = resolveEvidenceEpisodeMap(
          db, promoEvidenceIds, msgMetaById, priorMemEps, sessionEpisodeCache, params.semanticTimeZone,
        )
        const memoryQualified = passesChatPromotionBasis({
          basis: item.basis, evidenceIds: promoEvidenceIds, episodeKeys: memMergedEps,
          episodeByMessageId: memoryEpByMsgId, lastEvidenceAtMs, now: params.now, mergeIntoWatchId: verifiedMergeWatchId,
        })

        const opId = item.opId ?? `cand:${eligibleCandidates.length}`
        let effectiveMemoryEdit: MemoryEdit | undefined
        if (item.memoryEdit) {
          if (!resolveRadarEditEligibility(effectiveItem, item.memoryEdit, memoryQualified, activeMemByRef)) {
            recordTelemetryDrop(txBuffer, 'memory_ineligible_unqualified_watch')
          } else {
            if (item.memoryEdit.op === 'add' || item.memoryEdit.op === 'replace' || item.memoryEdit.op === 'reinforce') {
              const combinedRawSources = [...new Set([
                ...rawEvidenceIds,
                ...(item.memoryEdit.rawSourceMessageIds ?? []),
              ])]
              effectiveMemoryEdit = { ...item.memoryEdit, operationId: opId, rawSourceMessageIds: combinedRawSources }
            } else {
              effectiveMemoryEdit = { ...item.memoryEdit, operationId: opId }
            }
          }
        }

        const candidateId = priorState?.id ?? randomUUID()
        const targetTopicKey = priorState?.topicKey ?? normTopicKey
        const baseTopicHashes = candCarryover ? (priorState?.mergedTopicHashes ?? []) : []
        const mergedTopicHashes = item.mergeIntoCandidateId !== undefined && priorState
          && hashChatTopicKey(normTopicKey) !== hashChatTopicKey(targetTopicKey)
          ? mergeTopicHashesFromRawKeys(JSON.stringify(baseTopicHashes), normTopicKey)
          : baseTopicHashes
        const nextStatus: ChatInterestCandidateRecord['status'] = priorState?.status === 'promoted_watch' && ownedActiveWatchId !== undefined
          ? 'promoted_watch'
          : priorState?.status === 'promoted_memory' && priorState.expiresAtMs > params.now
            ? 'promoted_memory'
            : 'active'

        inBatchById.set(candidateId, {
          id: candidateId, topicKey: targetTopicKey, status: nextStatus,
          title: item.title, entityKind: item.entityKind, entityId: item.entityId, publicSearchQuery: item.publicSearchQuery,
          evidenceIds: watchMergedIds, episodeKeys: watchMergedEps, mergedTopicHashes,
          firstEvidenceAtMs, lastEvidenceAtMs, expiresAtMs,
          guardCheckedForgetRevision: priorState?.guardCheckedForgetRevision ?? snapshot.forgetRevision,
          linkedObservationId: priorState?.linkedObservationId ?? null,
        })
        let dbPriorMem = dbPriorMemByCandId.get(candidateId)
        if (!dbPriorMem) {
          dbPriorMem = { ids: candCarryover ? priorState!.evidenceIds : [], eps: candCarryover ? priorState!.episodeKeys : [] }
          dbPriorMemByCandId.set(candidateId, dbPriorMem)
        }
        memBatchById.set(candidateId, { evidenceIds: memMergedIds, episodeKeys: memMergedEps })
        inBatchIdByTopicKey.set(targetTopicKey, candidateId)

        eligibleCandidates.push({
          item: effectiveItem, opId, candidateId, targetTopicKey, originalMergeWatchId, validIds,
          ownValidIds: validIds, ownRawEvidenceIds: rawEvidenceIds, ownEps: [...new Set(newEpKeys)],
          priorWatchIds, priorMemIds: dbPriorMem.ids, priorMemEps: dbPriorMem.eps,
          priorGuardRev: priorState?.guardCheckedForgetRevision,
          priorLinkedObservationId: priorState?.linkedObservationId ?? null,
          expectedLinkedObservation: effectiveItem.expectedLinkedObservation, ownedActiveWatchId,
          rawEvidenceIds, fullBatchIds: memMergedIds, nextStatus,
          mergedIds: watchMergedIds, mergedEps: watchMergedEps, watchMergedIds, watchMergedEps, watchLastEvidenceAtMs,
          boundaryTitles, boundaryEntities, boundaryQueries, mergedTopicHashes,
          firstEvidenceAtMs, lastEvidenceAtMs, expiresAtMs, qualified, effectiveMemoryEdit,
        })
      }

      const candidateEdits = eligibleCandidates.flatMap((c) => (c.effectiveMemoryEdit ? [c.effectiveMemoryEdit] : []))
      const extraEdits = params.memoryEdits.map((edit, idx) => ({
        ...edit,
        operationId: edit.operationId ?? `param:${idx}`,
      }))
      const allMemoryEdits = [...candidateEdits, ...extraEdits]
      let memoriesApplied = 0
      let memoriesReinforced = 0
      const dispositionByOpId = new Map<string, MemoryWriteDisposition>()
      const failedPromotionOpIds = new Set<string>()
      const verifiedSourcesByOpId = new Map<string, { sourceMessageIds: string[]; rawSourceMessageIds: string[] }>()
      let trustedBatchSourcesByCandId: Map<string, TrustedCandidateSources> | undefined
      const postForgetDroppedCandidateIds = new Set<string>()
      let sameBatchForgottenMsgs = new Set<string>()
      let sameBatchForgetDigests = new Set<string>()
      let sameBatchGuardTexts: string[] = []

      if (allMemoryEdits.length > 0) {
        const eligibleByOpId = new Map(
          eligibleCandidates.filter((c) => c.effectiveMemoryEdit).map((c) => [c.opId, c]),
        )
        const memResult = applyMemoryEdits(db, allMemoryEdits, {
          snapshotRevision: snapshot.memoryRevision,
          guardForgetRevision: snapshot.forgetRevision,
          author: { kind: 'dream' },
          now: params.now,
          redact: params.redact,
          onDrop: dropHandler(txBuffer),
          telemetry: txBuffer,
          beforeNonForgetEdits: (ctx) => {
            sameBatchForgottenMsgs = new Set(ctx.sameBatchForgottenMessageIds)
            sameBatchForgetDigests = new Set(ctx.sameBatchForgetDigests)
            sameBatchGuardTexts = [...ctx.sameBatchGuardTexts]

            const postForget = findPostForgetSuppressedCandidatesInTx(db, {
              entries: eligibleCandidates,
              sameBatchForgottenMessageIds: ctx.sameBatchForgottenMessageIds,
              sameBatchForgetDigests: ctx.sameBatchForgetDigests,
              sameBatchGuardTexts: ctx.sameBatchGuardTexts,
              redact: params.redact,
            })
            for (const candId of postForget.suppressedCandidateIds) postForgetDroppedCandidateIds.add(candId)
            const cancelledOperationIds = new Set<string>()
            const cancelledReasons = new Map<string, {
              status: 'stale_target' | 'guard_blocked' | 'invalid_evidence'
              dropReason: import('../memory-pipeline-telemetry.ts').MemoryPipelineDropReason
            }>()
            for (const opId of postForget.suppressedOpIds) {
              cancelledOperationIds.add(opId)
              cancelledReasons.set(opId, { status: 'guard_blocked', dropReason: 'memory_write_guard_blocked' })
              failedPromotionOpIds.add(opId)
            }

            trustedBatchSourcesByCandId = buildTrustedBatchSourcesByCandIdInTx(db, {
              entries: eligibleCandidates.filter((e) => !postForget.suppressedCandidateIds.has(e.candidateId)),
              selectCandByIdStmt: selectByIdStmt,
              forgetFence: ctx.forgetFence,
              now: params.now,
            })

            let updatedEdits = new Map<string, MemoryEdit>()
            if (hasObsSchema) {
              const remainingNonForget = ctx.nonForgetEdits.filter((e) => !cancelledOperationIds.has(e.operationId))
              const cas = verifyRadarPromotionsBeforeNonForgetEdits(db, {
                nonForgetEdits: remainingNonForget,
                eligibleByOpId,
                trustedBatchSourcesByCandId,
                selectCandByIdStmt: selectByIdStmt,
                forgetFence: ctx.forgetFence,
                sameBatchForgetDigests: ctx.sameBatchForgetDigests,
                sameBatchForgottenMessageIds: ctx.sameBatchForgottenMessageIds,
                sameBatchGuardTexts: ctx.sameBatchGuardTexts,
                now: params.now,
                redact: params.redact,
              })
              for (const opId of cas.cancelledOperationIds) {
                cancelledOperationIds.add(opId)
                failedPromotionOpIds.add(opId)
              }
              for (const [opId, reason] of cas.cancelledReasons) cancelledReasons.set(opId, reason)
              updatedEdits = cas.updatedEdits
            }

            for (const { edit, operationId } of ctx.nonForgetEdits) {
              if (cancelledOperationIds.has(operationId)) continue
              const effective = updatedEdits.get(operationId) ?? edit
              if (effective.op === 'add' || effective.op === 'replace' || effective.op === 'reinforce') {
                verifiedSourcesByOpId.set(operationId, {
                  sourceMessageIds: [...(effective.sourceMessageIds ?? [])],
                  rawSourceMessageIds: [...(effective.rawSourceMessageIds ?? [])],
                })
              }
            }
            return { applied: 0, cancelledOperationIds, cancelledReasons, updatedEdits }
          },
        })
        if (memResult.status === 'forgotten') {
          throw new Error(chatDreamStaleAbort)
        }
        memoriesApplied = memResult.applied
        memoriesReinforced = memResult.reinforced
        for (const d of memResult.dispositions) {
          dispositionByOpId.set(d.operationId, d)
          if ((d.op === 'replace' || d.op === 'reinforce') && (d.status === 'applied' || d.status === 'reinforced')) {
            recordRadarReconciledOps(txBuffer, 1)
          }
        }
      }

      if (sameBatchForgottenMsgs.size > 0 || sameBatchForgetDigests.size > 0 || sameBatchGuardTexts.length > 0) {
        const recheck = findPostForgetSuppressedCandidatesInTx(db, {
          entries: eligibleCandidates,
          sameBatchForgottenMessageIds: sameBatchForgottenMsgs,
          sameBatchForgetDigests,
          sameBatchGuardTexts,
          redact: params.redact,
        })
        for (const candId of recheck.suppressedCandidateIds) postForgetDroppedCandidateIds.add(candId)
      }
      const postForgetCandidates = eligibleCandidates.filter((entry) => {
        if (postForgetDroppedCandidateIds.has(entry.candidateId)) return false
        const dbRow = selectByIdStmt.get(entry.candidateId) as { status?: string } | undefined
        if (dbRow?.status === 'suppressed' || hasContaminatedRadarEvidence(db, entry.rawEvidenceIds)) return false
        return true
      })
      if (postForgetCandidates.length < eligibleCandidates.length) {
        recordTelemetryDrop(txBuffer, 'candidate_forget_suppressed', eligibleCandidates.length - postForgetCandidates.length)
      }

      const linkedObsByCandidateId = new Map<string, string | null>()
      const inBatchObsIds = new Set<string>()
      const succeededPromoBucketsByCandId = collectSucceededPromotionBuckets(
        db, postForgetCandidates, dispositionByOpId, failedPromotionOpIds, sameBatchForgottenMsgs,
        verifiedSourcesByOpId, trustedBatchSourcesByCandId,
      )

      const {
        watchesCreated,
        watchesMerged,
        inferredWatchesCreated,
        statusByCandidateId,
        persistedCandMeta,
      } = applyDreamWatchWritesInTx(db, {
        entries: postForgetCandidates,
        grantId: CHAT_AMBIENT_GRANT_ID,
        grantGeneration: snapshot.chatGrantGeneration,
        forgetRevision: snapshot.forgetRevision,
        now: params.now,
        maxNewInferredWatches: params.maxNewInferredWatches,
        dispositionByOpId,
        resolutionBoundaryByWatchId: resMeta.resolutionBoundaryByWatchId,
        msgCreatedAtById,
        msgMetaById,
        sessionEpisodeCache,
        semanticTimeZone: params.semanticTimeZone,
        txBuffer,
      })

      const { rejectedPendingOpIds } = coordinateRadarObservationsInTx(db, {
        postForgetCandidates,
        extraEdits,
        dispositionByOpId,
        failedPromotionOpIds,
        verifiedSourcesByOpId,
        trustedBatchSourcesByCandId,
        succeededPromoBucketsByCandId,
        resolveLinkedObservation: resolveRadarLinkedObservationInTx,
        forgetRevision: snapshot.forgetRevision,
        now: params.now,
        redact: params.redact,
        semanticTimeZone: params.semanticTimeZone,
        sameBatchForgottenMessageIds: sameBatchForgottenMsgs,
        sameBatchForgetDigests,
        sameBatchGuardTexts,
        inBatchObsIds,
        linkedObsByCandidateId,
        telemetry: txBuffer,
      })

      persistDreamCandidateRowsInTx(db, {
        entries: postForgetCandidates, statusByCandidateId, linkedObsByCandidateId, persistedCandMeta,
        rejectedPendingOpIds, msgMetaById, sessionEpisodeCache, semanticTimeZone: params.semanticTimeZone,
        selectByIdStmt, hasIdentity, hasObsSchema, forgetRevision: snapshot.forgetRevision, now: params.now,
      })

      if (hasObsSchema) {
        evictExcessMemoryObservations(db, 'chat_radar', params.now, snapshot.forgetRevision, inBatchObsIds)
      }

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
        memoriesReinforced,
        radarReconciledOps: txBuffer.radarReconciledOps ?? 0,
        candidatesUpserted: postForgetCandidates.length,
        observationsProposed: txBuffer.observationsProposed ?? 0,
        observationsCorroborated: txBuffer.observationsCorroborated ?? 0,
        observationsPromoted: txBuffer.observationsPromoted ?? 0,
      }
    })
  } catch (error) {
    if (error instanceof Error && (error.message === chatDreamStaleAbort || error.message === chatWatchStaleAbort)) {
      return { ...staleRadarCommitResult }
    }
    throw error
  }
}

export function commitChatFastWatches(
  db: DatabaseSync,
  snapshot: Pick<ChatRadarSnapshot, 'chatGrantGeneration' | 'forgetRevision' | 'decisionRevision'> & {
    privacyRevision?: number
    patrolPrivacy?: CapturedAmbientPrivacy
  },
  params: {
    watches: readonly {
      topicKey: string
      basis?: 'explicit_tracking_request' | 'fast_unresolved_issue'
      plan: ResolvedChatWatchPlan
      evidenceMessageIds: readonly string[]
      rawEvidenceMessageIds?: readonly string[]
      lastEvidenceAtMs: number
      episodeKeys: readonly string[]
    }[]
    resolutions: readonly ChatWatchResolution[]
    now: number
    maxNewInferredWatches?: number
    fastJobLease?: { id: string; leaseToken: string }
    semanticTimeZone?: string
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
        if (!chatFastRadarSchemaAvailable(db)) return { ...staleFastCommitResult }
        const activeLease = db.prepare(`
          SELECT 1 FROM chat_fast_radar_jobs
          WHERE id = ? AND status = 'running' AND lease_token = ? AND lease_until_ms > ?
        `).get(params.fastJobLease.id, params.fastJobLease.leaseToken, params.now)
        if (!activeLease) return { ...staleFastCommitResult }
      }

      const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)
      if (
        !grant?.enabled
        || grant.grantGeneration !== snapshot.chatGrantGeneration
        || latestForgetRevision(db) !== snapshot.forgetRevision
        || (snapshot.privacyRevision !== undefined && readChatForgetSweepPrivacyRevision(db) !== snapshot.privacyRevision)
        || (snapshot.patrolPrivacy !== undefined && !patrolPrivacyRevisionsMatch(db, snapshot.patrolPrivacy))
        || readChatRadarDecisionRevision(db) !== snapshot.decisionRevision
      ) {
        return { ...staleFastCommitResult }
      }
      const txBuffer = createAttemptTelemetryBuffer()
      const inferredBudget = Math.max(0, params.maxNewInferredWatches ?? chatMaxNewWatchesPerDream)
      const replacedWatchIds = new Set<string>()
      const resMeta = applyChatWatchResolutionsWithMeta(db, CHAT_AMBIENT_GRANT_ID, params.resolutions, params.now)
      const watchesResolved = resMeta.resolvedCount

      let watchesCreated = 0
      let watchesMerged = 0
      let inferredWatchesCreated = 0

      const hasIdentity = chatDreamIdentitySchemaAvailable(db)
      const sessionEpCache = new Map<string, Map<string, { episodeKey: string; date: string }>>()
      for (const entry of params.watches) {
        if (entry.evidenceMessageIds.length === 0) continue
        const rawEvidenceIds = [...new Set([
          ...(entry.rawEvidenceMessageIds ?? []),
          ...entry.evidenceMessageIds,
        ].map((id) => id.trim()).filter(Boolean))]
        if (
          hasContaminatedRadarEvidence(db, rawEvidenceIds)
          || hasForgottenWatchId(db, [entry.plan.mergeIntoWatchId, entry.plan.linkToWatchId])
        ) {
          recordTelemetryDrop(txBuffer, 'watch_forget_or_dismiss_suppressed')
          continue
        }
        const normTopicKey = normalizeChatTopicKey(entry.topicKey)
        if (
          (normTopicKey && isCandidateTopicKeySuppressed(db, normTopicKey))
          || (entry.topicKey && hasForgetSuppression(db, entry.topicKey))
        ) {
          recordTelemetryDrop(txBuffer, 'candidate_forget_suppressed')
          continue
        }
        const existing = normTopicKey
          ? (db.prepare('SELECT * FROM chat_interest_candidates WHERE topic_key = ?').get(normTopicKey) as CandidateDbRow | undefined)
          : undefined

        if (
          (existing && isExistingCandidateTainted(db, existing, snapshot.forgetRevision, hasIdentity))
          || isCandidateForgetOrSuppressBlocked(db, {
            existingStatus: existing?.status,
            title: entry.plan.title,
            entityKind: entry.plan.entityKind,
            entityId: entry.plan.entityId,
            publicSearchQuery: entry.plan.publicSearchQuery,
          })
        ) {
          recordTelemetryDrop(txBuffer, 'candidate_forget_suppressed')
          continue
        }

        const entryBasis: ChatDreamBasis = entry.basis ?? 'fast_unresolved_issue'
        const preWriteOwnedWatchId = existing?.status === 'promoted_watch'
          ? findOwnedActiveWatchForPromotedCandidate(db, {
              grantId: CHAT_AMBIENT_GRANT_ID,
              grantGeneration: snapshot.chatGrantGeneration,
              priorEvidenceIds: parseStringArray(existing.evidence_message_ids_json),
              effectiveWatchPlan: entry.plan,
              forgetRevision: snapshot.forgetRevision,
              now: params.now,
            })
          : undefined

        const boundary = resolveTopicLifecycleBoundary(db, {
          grantId: CHAT_AMBIENT_GRANT_ID,
          grantGeneration: snapshot.chatGrantGeneration,
          now: params.now,
          titles: [entry.plan.title, existing?.title],
          entities: [
            { entityKind: entry.plan.entityKind, entityId: entry.plan.entityId },
            { entityKind: existing?.entity_kind, entityId: existing?.entity_id },
          ],
          publicSearchQueries: [entry.plan.publicSearchQuery, existing?.public_search_query],
          mergeIntoWatchId: entry.plan.mergeIntoWatchId,
          resolutionBoundaryByWatchId: resMeta.resolutionBoundaryByWatchId,
        })
        const fastMsgTsRows = db.prepare('SELECT id, created_at_ms FROM messages WHERE id IN (SELECT value FROM json_each(?))')
          .all(JSON.stringify(entry.evidenceMessageIds)) as Array<{ id: string; created_at_ms: number }>
        const fastCreatedAtById = new Map<string, number>()
        for (const r of fastMsgTsRows) fastCreatedAtById.set(String(r.id), Number(r.created_at_ms))
        if (fastCreatedAtById.size === 0) {
          for (const id of entry.evidenceMessageIds) fastCreatedAtById.set(id, entry.lastEvidenceAtMs)
        }
        const freshWatchIds = filterPostLifecycleWatchIds(db, entry.evidenceMessageIds, fastCreatedAtById, entryBasis, boundary)
        if (freshWatchIds.length === 0) {
          recordTelemetryDrop(txBuffer, 'watch_basis_unqualified')
          continue
        }

        let freshFirstAtMs = entry.lastEvidenceAtMs
        let freshLastAtMs = entry.lastEvidenceAtMs
        let freshEpisodeKeys = [...entry.episodeKeys]
        if (freshWatchIds.length < entry.evidenceMessageIds.length) {
          const tsRows = db.prepare('SELECT created_at_ms FROM messages WHERE id IN (SELECT value FROM json_each(?))')
            .all(JSON.stringify(freshWatchIds)) as Array<{ created_at_ms: number }>
          if (tsRows.length > 0) {
            freshFirstAtMs = Math.min(...tsRows.map((r) => Number(r.created_at_ms)))
            freshLastAtMs = Math.max(...tsRows.map((r) => Number(r.created_at_ms)))
          }
          const epMap = resolveEvidenceEpisodeMap(db, freshWatchIds, new Map(), [], sessionEpCache, params.semanticTimeZone)
          if (epMap.size > 0) freshEpisodeKeys = [...new Set([...epMap.values()])]
        }

        const candidateId = existing?.id ?? randomUUID()
        const watchOrigin = entry.basis === 'explicit_tracking_request' ? 'explicit' : 'chat_fast'
        const outcome = upsertOrMergeChatWatch(db, {
          grantId: CHAT_AMBIENT_GRANT_ID,
          grantGeneration: snapshot.chatGrantGeneration,
          origin: watchOrigin,
          plan: entry.plan,
          evidenceMessageIds: freshWatchIds,
          lastEvidenceAtMs: freshLastAtMs,
          forgetRevision: snapshot.forgetRevision,
          now: params.now,
          allowNewWatch: watchOrigin === 'explicit' || inferredWatchesCreated < inferredBudget,
          candidateId,
          telemetry: txBuffer,
          replacedWatchIds,
        })
        if (!outcome) continue
        if (outcome.created) {
          watchesCreated++
          if (watchOrigin !== 'explicit') inferredWatchesCreated++
        } else {
          watchesMerged++
        }

        if (normTopicKey) {
          const candRes = resolveFastWatchCandidateUpdate(db, {
            existing,
            normTopicKey,
            candidateId,
            plan: entry.plan,
            freshWatchIds,
            freshEpisodeKeys,
            freshFirstAtMs,
            freshLastAtMs,
            outcome,
            preWriteOwnedWatchId,
            boundary,
            basis: entryBasis,
            forgetRevision: snapshot.forgetRevision,
            now: params.now,
            chatCandidateTtlMs,
            semanticTimeZone: params.semanticTimeZone,
          })
          recordPromotedCandidate(txBuffer, candRes.updatedCandidateId)
        }
      }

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
    if (error instanceof Error && (error.message === chatDreamStaleAbort || error.message === chatWatchStaleAbort)) {
      return { ...staleFastCommitResult }
    }
    throw error
  }
}
