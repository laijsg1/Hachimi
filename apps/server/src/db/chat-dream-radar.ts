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
  applyChatWatchResolutions,
  chatCandidateTtlMs,
  chatMaxEvidencePerCandidate,
  chatMaxNewWatchesPerDream,
  chatWatchStaleAbort,
  hasContaminatedRadarEvidence,
  hasForgottenWatchId,
  isActiveChatWatchTarget,
  isCandidateForgetOrSuppressBlocked,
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
import type { MemoryBucket } from '../memory-format.ts'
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
  hasContaminatedObservationSource,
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
      for (const g of snapshot.groups) {
        for (const m of g.messages) {
          msgMetaById.set(m.id, { createdAtMs: m.createdAtMs, episodeKey: m.episodeKey })
        }
      }

      db.prepare(`
        UPDATE chat_interest_candidates
        SET status = 'expired'${hasIdentity ? ", merged_topic_hashes_json = '[]'" : ''}, updated_at_ms = ?
        WHERE status IN ('active', 'promoted_memory') AND expires_at_ms <= ?
      `).run(params.now, params.now)
      expireStaleMemoryObservations(db, params.now)

      const selectByTopicStmt = db.prepare('SELECT * FROM chat_interest_candidates WHERE topic_key = ?')
      const selectByIdStmt = db.prepare('SELECT * FROM chat_interest_candidates WHERE id = ?')
      const activeMemByRef = new Map<string, { category: MemoryCategory }>()
      for (const mRow of db.prepare("SELECT id, handle, category FROM memory_items WHERE status = 'active'").all() as Array<{
        id: string; handle: string | null; category: MemoryCategory
      }>) {
        activeMemByRef.set(mRow.id, { category: mRow.category })
        if (mRow.handle) activeMemByRef.set(mRow.handle, { category: mRow.category })
      }

      const inBatchById = new Map<string, BatchCandidateState>()
      const inBatchIdByTopicKey = new Map<string, string>()
      const rawEvidenceByCandidateId = new Map<string, string[]>()
      const sessionEpisodeCache = new Map<string, Map<string, { episodeKey: string; date: string }>>()

      const eligibleCandidates: Array<{
        item: ChatCandidateCommitItem
        opId: string
        candidateId: string
        targetTopicKey: string
        priorGuardRev?: number
        priorLinkedObservationId: string | null
        expectedLinkedObservation?: ExpectedLinkedObservationSnapshot | null
        rawEvidenceIds: string[]
        fullBatchIds: string[]
        nextStatus: ChatInterestCandidateRecord['status']
        mergedIds: string[]
        mergedEps: string[]
        mergedTopicHashes: string[]
        firstEvidenceAtMs: number
        lastEvidenceAtMs: number
        expiresAtMs: number
        qualified: boolean
        effectiveMemoryEdit?: MemoryEdit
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

        if (isCandidateForgetOrSuppressBlocked(db, {
          existingStatus: priorState?.status,
          title: item.watchPlan?.title ?? item.title,
          entityKind: item.watchPlan?.entityKind ?? item.entityKind,
          entityId: item.watchPlan?.entityId ?? item.entityId,
          publicSearchQuery: item.watchPlan?.publicSearchQuery ?? item.publicSearchQuery,
        })) {
          recordTelemetryDrop(txBuffer, 'candidate_forget_suppressed')
          continue
        }

        const isCarryover = Boolean(priorState && (
          priorState.status === 'active'
          || (priorState.status === 'promoted_watch' && priorState.expiresAtMs > params.now)
          || (priorState.status === 'promoted_memory' && priorState.expiresAtMs > params.now)
        ))
        const priorIds = isCarryover ? priorState!.evidenceIds : []
        const priorEps = isCarryover ? priorState!.episodeKeys : []
        const newTimestamps = validIds.map((id) => msgMetaById.get(id)!.createdAtMs)
        const newEpKeys = validIds.map((id) => msgMetaById.get(id)!.episodeKey)

        const mergedIds = [...new Set([...priorIds, ...validIds])]
        const promoEvidenceIds = mergedIds.slice(-chatMaxEvidencePerCandidate)
        const mergedEps = [...new Set([...priorEps, ...newEpKeys])]
        const firstEvidenceAtMs = isCarryover
          ? Math.min(priorState!.firstEvidenceAtMs, ...newTimestamps)
          : Math.min(...newTimestamps)
        const lastEvidenceAtMs = isCarryover
          ? Math.max(priorState!.lastEvidenceAtMs, ...newTimestamps)
          : Math.max(...newTimestamps)
        const expiresAtMs = lastEvidenceAtMs + chatCandidateTtlMs

        const verifiedMergeWatchId = item.watchPlan?.mergeIntoWatchId && isActiveChatWatchTarget(
          db,
          item.watchPlan.mergeIntoWatchId,
          CHAT_AMBIENT_GRANT_ID,
          snapshot.chatGrantGeneration,
          snapshot.forgetRevision,
          params.now,
        )
          ? item.watchPlan.mergeIntoWatchId
          : undefined
        const effectiveWatchPlan = item.watchPlan
          ? (verifiedMergeWatchId === item.watchPlan.mergeIntoWatchId
              ? item.watchPlan
              : { ...item.watchPlan, mergeIntoWatchId: undefined })
          : undefined
        const effectiveItem = effectiveWatchPlan === item.watchPlan
          ? item
          : { ...item, watchPlan: effectiveWatchPlan }

        const episodeByMessageId = resolveEvidenceEpisodeMap(db, promoEvidenceIds, msgMetaById, priorEps, sessionEpisodeCache)
        const qualified = passesChatPromotionBasis({
          basis: item.basis,
          evidenceIds: promoEvidenceIds,
          episodeKeys: mergedEps,
          episodeByMessageId,
          lastEvidenceAtMs,
          now: params.now,
          mergeIntoWatchId: verifiedMergeWatchId,
        })

        const opId = item.opId ?? `cand:${eligibleCandidates.length}`
        let effectiveMemoryEdit: MemoryEdit | undefined
        if (item.memoryEdit) {
          if (!resolveRadarEditEligibility(effectiveItem, item.memoryEdit, qualified, activeMemByRef)) {
            recordTelemetryDrop(txBuffer, 'memory_ineligible_unqualified_watch')
          } else {
            if (item.memoryEdit.op === 'add' || item.memoryEdit.op === 'replace' || item.memoryEdit.op === 'reinforce') {
              const combinedRawSources = [...new Set([
                ...rawEvidenceIds,
                ...(item.memoryEdit.rawSourceMessageIds ?? []),
              ])]
              effectiveMemoryEdit = {
                ...item.memoryEdit,
                operationId: opId,
                rawSourceMessageIds: combinedRawSources,
              }
            } else {
              effectiveMemoryEdit = {
                ...item.memoryEdit,
                operationId: opId,
              }
            }
          }
        }

        const candidateId = priorState?.id ?? randomUUID()
        const targetTopicKey = priorState?.topicKey ?? normTopicKey
        const mergedTopicHashes = item.mergeIntoCandidateId !== undefined && priorState
          && hashChatTopicKey(normTopicKey) !== hashChatTopicKey(targetTopicKey)
          ? mergeTopicHashesFromRawKeys(JSON.stringify(priorState.mergedTopicHashes), normTopicKey)
          : (priorState?.mergedTopicHashes ?? [])
        const nextStatus: ChatInterestCandidateRecord['status'] = priorState?.status === 'promoted_watch'
          ? 'promoted_watch'
          : priorState?.status === 'promoted_memory'
            ? 'promoted_memory'
            : 'active'

        inBatchById.set(candidateId, {
          id: candidateId,
          topicKey: targetTopicKey,
          status: nextStatus,
          evidenceIds: mergedIds,
          episodeKeys: mergedEps,
          mergedTopicHashes,
          firstEvidenceAtMs,
          lastEvidenceAtMs,
          expiresAtMs,
          guardCheckedForgetRevision: priorState?.guardCheckedForgetRevision ?? snapshot.forgetRevision,
          linkedObservationId: priorState?.linkedObservationId ?? null,
        })
        inBatchIdByTopicKey.set(targetTopicKey, candidateId)

        const combinedBatchRawIds = [...new Set([...(rawEvidenceByCandidateId.get(candidateId) ?? []), ...rawEvidenceIds])]
        rawEvidenceByCandidateId.set(candidateId, combinedBatchRawIds)

        eligibleCandidates.push({
          item: effectiveItem,
          opId,
          candidateId,
          targetTopicKey,
          priorGuardRev: priorState?.guardCheckedForgetRevision,
          priorLinkedObservationId: priorState?.linkedObservationId ?? null,
          expectedLinkedObservation: effectiveItem.expectedLinkedObservation,
          rawEvidenceIds: combinedBatchRawIds,
          fullBatchIds: mergedIds,
          nextStatus,
          mergedIds,
          mergedEps,
          mergedTopicHashes,
          firstEvidenceAtMs,
          lastEvidenceAtMs,
          expiresAtMs,
          qualified,
          effectiveMemoryEdit,
        })
      }

      for (const entry of eligibleCandidates) {
        const finalCand = inBatchById.get(entry.candidateId)
        if (finalCand) {
          entry.fullBatchIds = finalCand.evidenceIds
          entry.mergedEps = finalCand.episodeKeys
        }
        const finalRaw = rawEvidenceByCandidateId.get(entry.candidateId)
        if (finalRaw) entry.rawEvidenceIds = finalRaw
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
          beforeNonForgetEdits: hasObsSchema
            ? (ctx) => {
                const cas = verifyRadarPromotionsBeforeNonForgetEdits(db, {
                  nonForgetEdits: ctx.nonForgetEdits,
                  eligibleByOpId,
                  selectCandByIdStmt: selectByIdStmt,
                  forgetFence: ctx.forgetFence,
                  sameBatchForgetDigests: ctx.sameBatchForgetDigests,
                  sameBatchForgottenMessageIds: ctx.sameBatchForgottenMessageIds,
                  now: params.now,
                  redact: params.redact,
                })
                for (const opId of cas.cancelledOperationIds) failedPromotionOpIds.add(opId)
                return { applied: 0, ...cas }
              }
            : undefined,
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

      const inferredBudget = Math.max(
        0,
        Math.min(chatMaxNewWatchesPerDream, params.maxNewInferredWatches ?? chatMaxNewWatchesPerDream),
      )
      let watchesCreated = 0
      let watchesMerged = 0
      let inferredWatchesCreated = 0

      const statusRank = (s: ChatInterestCandidateRecord['status']): number => (
        s === 'promoted_watch' ? 2 : s === 'promoted_memory' ? 1 : 0
      )
      const statusByCandidateId = new Map<string, ChatInterestCandidateRecord['status']>()
      const linkedObsByCandidateId = new Map<string, string | null>()
      const inBatchObsIds = new Set<string>()
      const replacedWatchIds = new Set<string>()
      const succeededPromoBucketsByCandId = new Map<string, Set<MemoryBucket>>()
      for (const entry of eligibleCandidates) {
        if (!entry.effectiveMemoryEdit || failedPromotionOpIds.has(entry.opId)) continue
        const disp = dispositionByOpId.get(entry.opId)
        const editBucket = entry.effectiveMemoryEdit.bucket
        let promoted = Boolean(disp && (disp.status === 'applied' || disp.status === 'reinforced'))
        if (
          !promoted
          && disp?.status === 'duplicate'
          && disp.duplicateKind === 'exact_content'
          && disp.resultingBucket === editBucket
          && disp.itemId
        ) {
          const activeItem = db.prepare("SELECT id FROM memory_items WHERE id = ? AND status = 'active'").get(disp.itemId)
          if (activeItem && !hasContaminatedObservationSource(db, entry.rawEvidenceIds) && !hasContaminatedObservationSource(db, entry.fullBatchIds)) {
            if (!entry.priorLinkedObservationId && entry.fullBatchIds.length > 0) {
              db.prepare(`INSERT OR IGNORE INTO memory_item_sources(item_id, message_id)
                SELECT ?, m.id FROM messages m WHERE m.role = 'user' AND m.id IN (SELECT value FROM json_each(?))`)
                .run(disp.itemId, JSON.stringify(entry.fullBatchIds))
            }
            promoted = true
          }
        }
        if (promoted) {
          let set = succeededPromoBucketsByCandId.get(entry.candidateId)
          if (!set) {
            set = new Set()
            succeededPromoBucketsByCandId.set(entry.candidateId, set)
          }
          set.add(editBucket)
        }
      }

      for (const entry of eligibleCandidates) {
        const { item, opId, candidateId, targetTopicKey } = entry
        const prevBatchStatus = statusByCandidateId.get(candidateId)
        let nextStatus = prevBatchStatus && statusRank(prevBatchStatus) > statusRank(entry.nextStatus)
          ? prevBatchStatus
          : entry.nextStatus

        const currentLinkedObsId = linkedObsByCandidateId.has(candidateId)
          ? linkedObsByCandidateId.get(candidateId)!
          : entry.priorLinkedObservationId

        if (entry.qualified && item.shouldTrackPublicWatch && item.watchPlan) {
          if (
            item.basis === 'existing_watch_reinforcement'
            && !isActiveChatWatchTarget(
              db,
              item.watchPlan.mergeIntoWatchId,
              CHAT_AMBIENT_GRANT_ID,
              snapshot.chatGrantGeneration,
              snapshot.forgetRevision,
              params.now,
            )
          ) {
            recordTelemetryDrop(txBuffer, 'watch_basis_unqualified')
          } else {
            const watchOrigin = item.basis === 'explicit_tracking_request' ? 'explicit' : 'chat_dream'
            const watchOutcome = upsertOrMergeChatWatch(db, {
              grantId: CHAT_AMBIENT_GRANT_ID,
              grantGeneration: snapshot.chatGrantGeneration,
              origin: watchOrigin,
              plan: item.watchPlan,
              evidenceMessageIds: entry.mergedIds,
              lastEvidenceAtMs: entry.lastEvidenceAtMs,
              forgetRevision: snapshot.forgetRevision,
              now: params.now,
              allowNewWatch: watchOrigin === 'explicit'
                || (item.basis !== 'existing_watch_reinforcement' && inferredWatchesCreated < inferredBudget),
              candidateId,
              telemetry: txBuffer,
              replacedWatchIds,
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
          }
        } else {
          if (item.shouldTrackPublicWatch && item.watchPlan && !entry.qualified) {
            recordTelemetryDrop(txBuffer, 'watch_basis_unqualified')
          }
          if (nextStatus === 'active' && !item.shouldTrackPublicWatch) {
            const disp = dispositionByOpId.get(opId)
            if (disp && (disp.status === 'applied' || disp.status === 'reinforced')) {
              nextStatus = 'promoted_memory'
            }
          }
        }
        statusByCandidateId.set(candidateId, nextStatus)

        const nextLinkedObsId = resolveRadarLinkedObservationInTx(db, {
          priorLinkedObservationId: currentLinkedObsId,
          hasMemoryEdit: Boolean(entry.effectiveMemoryEdit),
          memoryEditBucket: entry.effectiveMemoryEdit?.bucket,
          failedPromotionOp: failedPromotionOpIds.has(opId),
          skipPendingObservationUpsert: Boolean(
            item.pendingObservation && succeededPromoBucketsByCandId.get(candidateId)?.has(item.pendingObservation.bucket),
          ),
          disposition: entry.effectiveMemoryEdit ? dispositionByOpId.get(opId) : undefined,
          pendingObservation: item.pendingObservation,
          expectedLinkedObservation: item.expectedLinkedObservation,
          mergedIds: entry.effectiveMemoryEdit ? entry.fullBatchIds : entry.mergedIds,
          rawEvidenceIds: entry.rawEvidenceIds,
          mergedEps: entry.mergedEps,
          forgetRevision: snapshot.forgetRevision,
          now: params.now,
          redact: params.redact,
          inBatchObsIds,
          telemetry: txBuffer,
        })
        linkedObsByCandidateId.set(candidateId, nextLinkedObsId)

        const guardCheckedRev = entry.priorGuardRev !== undefined
          ? Math.min(entry.priorGuardRev, snapshot.forgetRevision)
          : snapshot.forgetRevision
        const existsInDb = Boolean(selectByIdStmt.get(candidateId))
        if (existsInDb) {
          db.prepare(`
            UPDATE chat_interest_candidates
            SET title = ?, anchor = ?, entity_kind = ?, entity_id = ?, public_search_query = ?,
                evidence_message_ids_json = ?, episode_keys_json = ?,
                ${hasIdentity ? 'merged_topic_hashes_json = ?,' : ''}
                ${hasObsSchema ? 'linked_observation_id = ?,' : ''}
                first_evidence_at_ms = ?, last_evidence_at_ms = ?, expires_at_ms = ?,
                guard_checked_forget_revision = ?, status = ?, updated_at_ms = ?
            WHERE id = ?
          `).run(
            item.title,
            item.anchor,
            item.entityKind,
            item.entityId,
            item.publicSearchQuery,
            JSON.stringify(entry.mergedIds),
            JSON.stringify(entry.mergedEps),
            ...(hasIdentity ? [JSON.stringify(entry.mergedTopicHashes)] : []),
            ...(hasObsSchema ? [nextLinkedObsId] : []),
            entry.firstEvidenceAtMs,
            entry.lastEvidenceAtMs,
            entry.expiresAtMs,
            guardCheckedRev,
            nextStatus,
            params.now,
            candidateId,
          )
        } else {
          db.prepare(`
            INSERT INTO chat_interest_candidates (
              id, topic_key, title, anchor, entity_kind, entity_id, public_search_query,
              evidence_message_ids_json, episode_keys_json,
              ${hasIdentity ? 'merged_topic_hashes_json,' : ''}
              ${hasObsSchema ? 'linked_observation_id,' : ''}
              first_evidence_at_ms, last_evidence_at_ms, expires_at_ms, guard_checked_forget_revision, status, updated_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${hasIdentity ? '?,' : ''} ${hasObsSchema ? '?,' : ''} ?, ?, ?, ?, ?, ?)
          `).run(
            candidateId,
            targetTopicKey,
            item.title,
            item.anchor,
            item.entityKind,
            item.entityId,
            item.publicSearchQuery,
            JSON.stringify(entry.mergedIds),
            JSON.stringify(entry.mergedEps),
            ...(hasIdentity ? [JSON.stringify(entry.mergedTopicHashes)] : []),
            ...(hasObsSchema ? [nextLinkedObsId] : []),
            entry.firstEvidenceAtMs,
            entry.lastEvidenceAtMs,
            entry.expiresAtMs,
            guardCheckedRev,
            nextStatus,
            params.now,
          )
        }
      }

      if (hasObsSchema) {
        evictExcessMemoryObservations(db, 'chat_radar', params.now, snapshot.forgetRevision, inBatchObsIds)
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
        memoriesReinforced,
        radarReconciledOps: txBuffer.radarReconciledOps ?? 0,
        candidatesUpserted: eligibleCandidates.length,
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

      let watchesCreated = 0
      let watchesMerged = 0
      let inferredWatchesCreated = 0

      const hasIdentity = chatDreamIdentitySchemaAvailable(db)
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
          ? (db.prepare(`
              SELECT * FROM chat_interest_candidates WHERE topic_key = ?
            `).get(normTopicKey) as CandidateDbRow | undefined)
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
              JSON.stringify([...new Set(entry.evidenceMessageIds)]),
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
            const mergedEps = [...new Set([...parseStringArray(existing.episode_keys_json), ...entry.episodeKeys])]
            const firstAt = Math.min(Number(existing.first_evidence_at_ms), entry.lastEvidenceAtMs)
            const lastAt = Math.max(Number(existing.last_evidence_at_ms), entry.lastEvidenceAtMs)
            const guardCheckedRev = Math.min(Number(existing.guard_checked_forget_revision), snapshot.forgetRevision)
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
              guardCheckedRev,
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
    if (error instanceof Error && (error.message === chatDreamStaleAbort || error.message === chatWatchStaleAbort)) {
      return { ...staleFastCommitResult }
    }
    throw error
  }
}
