import type { z } from 'zod'
import { defaultBackgroundNeonTimeoutMs } from '../acp/model-tier-channel.ts'
import { cleanWatchTitle } from '../db/ambient-watch.ts'
import { captureAmbientPrivacy } from '../db/ambient-patrol-context.ts'
import { getAmbientGrant, readChatRadarDecisionRevision } from '../db/ambient.ts'
import {
  chatMaxEvidencePerCandidate,
  chatMaxVisibleCandidatesForDream,
  collectChatDreamCorpus,
  commitChatRadarDream,
  expireStaleChatCandidates,
  hasChatRadarPendingCorpus,
  hasContaminatedRadarEvidence,
  hasForgetSuppression,
  hasForgottenWatchId,
  hasSuppressedCandidateById,
  isCandidateTopicKeySuppressed,
  listChatWatchCasTargets,
  listExistingWatchesForChatDream,
  listLinkedChatCandidateObservationMap,
  listRecentChatDismissals,
  listVisibleChatCandidatesForDream,
  normalizeChatTopicKey,
  passesChatPromotionBasis,
  readChatForgetSweepPrivacyRevision,
} from '../db/chat-dream-radar.ts'
import type { ActiveMemoryItem } from '../memory-format.ts'
import type {
  ChatCandidateCommitItem,
  ChatRadarSnapshot,
  ChatVisibleCandidateRecord,
  ResolvedChatWatchPlan,
} from '../db/chat-dream-radar.ts'
import type { openDatabase } from '../db/database.ts'
import { latestForgetRevision } from '../db/memory-forget-chain.ts'
import { readMemory, readTieredMemory } from '../db/memory-items.ts'
import {
  listVisibleMemoryObservations,
  maxActiveMemoryObservations,
  maxVisibleObservationsForNeon,
} from '../db/memory-observations.ts'
import type { PendingRadarObservationInput } from '../db/memory-observations.ts'
import type { MemoryEdit } from '../db/memory-write.ts'
import { CHAT_AMBIENT_GRANT_ID, chatDreamRadarSchemaAvailable } from '../db/migration-chat-dream-radar.ts'
import { readState } from '../db/runtime-state.ts'
import {
  compactDrops,
  createAttemptTelemetryBuffer,
  createEmitOnce,
  observeMemoryPipeline,
  recordTelemetryDrop,
} from '../memory-pipeline-telemetry.ts'
import type {
  AttemptTelemetryBuffer,
  MemoryPipelineStopReason,
} from '../memory-pipeline-telemetry.ts'
import { formatSemanticCalendarDate } from '../observability-types.ts'
import { projectAmbientText } from './ambient-public-data.ts'
import {
  filterWatchPlansAgainstForgetGuards,
  stopReasonForGuardFailure,
  sweepForgottenChatRadar,
  sweepForgottenChatRadarDetailed,
} from './chat-dream-forget-sweep.ts'
import type { ChatDreamDeps, ChatForgetSweepResult, ChatGuardTarget } from './chat-dream-forget-sweep.ts'
import {
  buildChatRadarDreamPayload,
  confirmDismissedReasks,
  isVaultLockedError,
  mapObservationGuardFailure,
  resolveCandidateEpisodeMap,
  resolveRadarMemoryAction,
  resolveValidResolutions,
} from './chat-dream-helpers.ts'
import {
  findMatchingDismissal,
  sanitizeWatchAnchorLines,
  validatePublicWatchPlanWithReason,
  watchHitsForgetSuppression,
} from './chat-dream-plan-validation.ts'
import {
  chatDreamPrompt,
  chatRadarDreamReplySchema,
} from './chat-dream-prompts.ts'
import { verifyPendingRadarObservations } from './memory-observations.ts'
import {
  createChatRadarDispatchFence,
  drainChatFastRadarJobs,
  executeChatFastRadar,
  runChatFastRadarJob,
  runChatFastReview,
} from './chat-fast-radar.ts'
import type { ChatRadarFenceReason, FastRadarDrainResult, FastRadarJobResult } from './chat-fast-radar.ts'
import {
  InvalidMemoryReply,
  MemoryModelUnavailable,
  MemoryPreempted,
  memoryInference,
  redacted,
} from './memory-reviewer.ts'

export {
  drainChatFastRadarJobs,
  executeChatFastRadar,
  runChatFastRadarJob,
  runChatFastReview,
  sweepForgottenChatRadar,
  sweepForgottenChatRadarDetailed,
}
export type {
  ChatDreamDeps,
  ChatForgetSweepResult,
  FastRadarDrainResult,
  FastRadarJobResult,
}

type WatchPlanDropCause =
  | 'watch_plan_invalid'
  | 'watch_forget_suppressed'
  | 'watch_dismiss_suppressed'

export type RunChatRadarDreamResult = {
  watchesCreated: number
  watchesMerged: number
  watchesResolved: number
  inferredWatchesCreated: number
  memoriesApplied: number
  memoriesReinforced?: number
  radarReconciledOps?: number
  candidatesUpserted?: number
  observationsProposed?: number
  observationsCorroborated?: number
  observationsPromoted?: number
  watermarksAdvanced: number
  stopReason: MemoryPipelineStopReason
}

export type RunChatRadarDreamOptions = {
  maxNewInferredWatches?: number
  onResult?: (stats: RunChatRadarDreamResult) => void
}

function readHeldDreamLeaseToken(db: ReturnType<typeof openDatabase>, now: number): number | undefined {
  const token = Number(readState(db, 'memory_dream_lease_token') ?? 0)
  const until = Number(readState(db, 'memory_dream_lease_until_ms') ?? 0)
  return token > 0 && until > now ? token : undefined
}

function emptyDreamResult(stopReason: MemoryPipelineStopReason): RunChatRadarDreamResult {
  return {
    watchesCreated: 0,
    watchesMerged: 0,
    watchesResolved: 0,
    inferredWatchesCreated: 0,
    memoriesApplied: 0,
    watermarksAdvanced: 0,
    stopReason,
  }
}

export async function runChatRadarDream(
  db: ReturnType<typeof openDatabase>,
  deps: ChatDreamDeps,
  options?: RunChatRadarDreamOptions,
): Promise<number | 'deferred'> {
  if (!chatDreamRadarSchemaAvailable(db)) {
    observeMemoryPipeline(deps.memoryPipelineObserver, {
      stage: 'chat_radar_dream',
      outcome: 'skipped',
      reason: 'schema_unavailable',
      stopReason: 'done',
      timestampMs: deps.now(),
    })
    options?.onResult?.(emptyDreamResult('done'))
    return 0
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const emitOnce = createEmitOnce(deps.memoryPipelineObserver)
    const buffer = createAttemptTelemetryBuffer()
    try {
      const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)
      if (!grant?.enabled) {
        emitOnce({
          stage: 'chat_radar_dream',
          outcome: 'skipped',
          reason: 'grant_disabled',
          stopReason: 'done',
          timestampMs: deps.now(),
        })
        options?.onResult?.(emptyDreamResult('done'))
        return 0
      }

      const now = deps.now()
      if (!hasChatRadarPendingCorpus(db)) {
        expireStaleChatCandidates(db, now)
        emitOnce({
          stage: 'chat_radar_dream',
          outcome: 'skipped',
          reason: 'no_pending_work',
          stopReason: 'done',
          timestampMs: now,
        })
        options?.onResult?.(emptyDreamResult('done'))
        return 0
      }

      const groups = collectChatDreamCorpus(db, now, deps.semanticTimeZone)
      if (groups.length === 0) {
        emitOnce({
          stage: 'chat_radar_dream',
          outcome: 'skipped',
          reason: 'empty_corpus',
          stopReason: 'done',
          timestampMs: now,
        })
        options?.onResult?.(emptyDreamResult('done'))
        return 0
      }

      const visibleCandidates = listVisibleChatCandidatesForDream(db, now, chatMaxVisibleCandidatesForDream)
      const visibleCandidateSnapshot = new Map(
        visibleCandidates.map((c) => [c.id, { updatedAtMs: c.updatedAtMs, topicKey: c.topicKey, status: c.status }]),
      )
      const patrolPrivacy = captureAmbientPrivacy(db)
      const snapshot: ChatRadarSnapshot = {
        chatGrantGeneration: grant.grantGeneration,
        forgetRevision: latestForgetRevision(db),
        decisionRevision: readChatRadarDecisionRevision(db),
        memoryRevision: readTieredMemory(db).revision,
        privacyRevision: readChatForgetSweepPrivacyRevision(db),
        patrolPrivacy,
        dreamLeaseToken: readHeldDreamLeaseToken(db, now),
        groups,
        visibleCandidateSnapshot,
      }

      const nonEmptyGroups = groups.filter((g) => g.messages.length > 0)
      if (nonEmptyGroups.length === 0) {
        const emptyCommit = commitChatRadarDream(db, snapshot, {
          candidates: [],
          memoryEdits: [],
          resolutions: [],
          now,
          redact: (t) => t,
          maxNewInferredWatches: options?.maxNewInferredWatches,
          semanticTimeZone: deps.semanticTimeZone,
        }, buffer)
        if (emptyCommit.status === 'stale') {
          emitOnce({
            stage: 'chat_radar_dream',
            outcome: 'stale',
            reason: 'stale_empty_corpus',
            stopReason: 'done',
            timestampMs: deps.now(),
          })
          const liveGrant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)
          if (attempt === 0 && liveGrant?.enabled && latestForgetRevision(db) === snapshot.forgetRevision) {
            continue
          }
          options?.onResult?.(emptyDreamResult('done'))
          return 0
        }
        if (emptyCommit.status === 'committed') {
          emitOnce({
            stage: 'chat_radar_dream',
            outcome: 'committed',
            reason: 'empty_corpus',
            stopReason: 'done',
            watchesCreated: emptyCommit.watchesCreated,
            watchesMerged: emptyCommit.watchesMerged,
            watchesResolved: emptyCommit.watchesResolved,
            inferredWatchesCreated: emptyCommit.inferredWatchesCreated,
            memoriesApplied: emptyCommit.memoriesApplied,
            watermarksAdvanced: buffer.watermarksAdvanced,
            timestampMs: deps.now(),
          })
          options?.onResult?.({
            watchesCreated: emptyCommit.watchesCreated,
            watchesMerged: emptyCommit.watchesMerged,
            watchesResolved: emptyCommit.watchesResolved,
            inferredWatchesCreated: emptyCommit.inferredWatchesCreated,
            memoriesApplied: emptyCommit.memoriesApplied,
            watermarksAdvanced: buffer.watermarksAdvanced,
            stopReason: 'done',
          })
        }
        return 0
      }

      if (deps.vault.status().status === 'locked') {
        emitOnce({
          stage: 'chat_radar_dream',
          outcome: 'deferred',
          reason: 'vault_locked',
          stopReason: 'deferred',
          timestampMs: deps.now(),
        })
        options?.onResult?.(emptyDreamResult('deferred'))
        return 'deferred'
      }

      const existingWatches = listExistingWatchesForChatDream(db, now)
      const casTargetsByWatchId = listChatWatchCasTargets(
        db,
        existingWatches.filter((w) => w.connectorKind === 'chat').map((w) => w.id),
      )
      const recentDismissals = listRecentChatDismissals(db, now)
      const activeMemory = readTieredMemory(db).items
      const allVisibleObservations = listVisibleMemoryObservations(db, now, { limit: maxActiveMemoryObservations })
      const visibleObservations = allVisibleObservations.slice(0, maxVisibleObservationsForNeon)
      const visibleObsById = new Map(allVisibleObservations.map((obs) => [obs.id, obs]))
      const linkedCandObsByTopicKey = listLinkedChatCandidateObservationMap(db)
      const semanticDate = formatSemanticCalendarDate((deps.semanticNow ?? deps.now)(), deps.semanticTimeZone)

      const payload = buildChatRadarDreamPayload({
        deps,
        semanticDate,
        nonEmptyGroups,
        visibleCandidates,
        existingWatches,
        activeMemory,
        recentDismissals,
        provisionalObservations: visibleObservations,
        buffer,
      })
      const previewByWatchId = new Map(payload.existingWatches.map((w) => [w.id, w.anchor]))
      const fence = createChatRadarDispatchFence(db, deps, {
        patrolPrivacy,
        privacyRevision: snapshot.privacyRevision!,
        grantGeneration: snapshot.chatGrantGeneration,
      })
      const finishFenceTrip = (reason: ChatRadarFenceReason): number | 'deferred' => {
        if (reason === 'vault_locked') {
          emitOnce({
            stage: 'chat_radar_dream',
            outcome: 'deferred',
            reason: 'vault_locked',
            stopReason: 'deferred',
            timestampMs: deps.now(),
          })
          options?.onResult?.(emptyDreamResult('deferred'))
          return 'deferred'
        }
        emitOnce({
          stage: 'chat_radar_dream',
          outcome: 'stale',
          stopReason: 'done',
          timestampMs: deps.now(),
        })
        options?.onResult?.(emptyDreamResult('done'))
        return 0
      }

      let rawReply: z.infer<typeof chatRadarDreamReplySchema>
      try {
        fence.assertReady()
        rawReply = await memoryInference(
          fence.deps,
          'neon',
          chatDreamPrompt,
          payload,
          chatRadarDreamReplySchema,
          undefined,
          'memory_dream',
          { timeoutMs: defaultBackgroundNeonTimeoutMs },
        )
      } catch (error) {
        const tripped = fence.reason()
        if (tripped) return finishFenceTrip(tripped)
        throw error
      }
      if (fence.reason()) return finishFenceTrip(fence.reason()!)

      const msgById = new Map(nonEmptyGroups.flatMap((g) => g.messages.map((m) => [m.id, m])))
      const validMsgIds = new Set(msgById.keys())
      const visibleCandById = new Map(visibleCandidates.map((c) => [c.id, c]))
      const visibleCandByKey = new Map(visibleCandidates.map((c) => [normalizeChatTopicKey(c.topicKey), c]))
      const activeMemByRef = new Map<string, ActiveMemoryItem>()
      for (const m of activeMemory) {
        activeMemByRef.set(m.id, m)
        if (m.handle) activeMemByRef.set(m.handle, m)
      }

      type PreparedCandidate = {
        opId: string
        item: ChatCandidateCommitItem
        memoryEdit?: MemoryEdit
        pendingObservation?: PendingRadarObservationInput
        verifiedLinkedObservation?: {
          id: string
          draftFact: string
          scopeNote: string | null
          updatedAtMs: number
        } | null
        dismissCheck?: {
          opId: string
          topicKey: string
          title: string
          dismissedAtMs: number
          humanMessages: Array<{ id: string; text: string }>
        }
      }

      const sessionEpisodeCache = new Map<string, Map<string, { episodeKey: string; date: string }>>()
      const prepared = redacted(deps, (redact): PreparedCandidate[] => {
        const results: PreparedCandidate[] = []
        for (const upsert of rawReply.candidateUpserts) {
          const rawEvidenceIds = [...new Set(upsert.evidenceMessageIds.map((id) => id.trim()).filter(Boolean))]
          const evidenceIds = [...new Set(rawEvidenceIds.filter((id) => validMsgIds.has(id)))]
            .slice(0, chatMaxEvidencePerCandidate)
          if (evidenceIds.length === 0) {
            recordTelemetryDrop(buffer, 'candidate_invalid_or_empty')
            continue
          }
          if (hasContaminatedRadarEvidence(db, rawEvidenceIds)) {
            recordTelemetryDrop(buffer, 'candidate_forget_suppressed')
            continue
          }

          if (upsert.mergeIntoCandidateIdInvalid) {
            recordTelemetryDrop(buffer, 'candidate_invalid_or_empty')
            continue
          }
          let prior: ChatVisibleCandidateRecord | undefined
          if (upsert.mergeIntoCandidateId !== undefined) {
            const snapEntry = visibleCandidateSnapshot.get(upsert.mergeIntoCandidateId)
            prior = visibleCandById.get(upsert.mergeIntoCandidateId)
            if (!snapEntry || !prior) {
              recordTelemetryDrop(
                buffer,
                hasSuppressedCandidateById(db, upsert.mergeIntoCandidateId)
                  ? 'candidate_forget_suppressed'
                  : 'candidate_invalid_or_empty',
              )
              continue
            }
          }

          const normKey = normalizeChatTopicKey(upsert.topicKey)
          if (!normKey) {
            recordTelemetryDrop(buffer, 'candidate_invalid_or_empty')
            continue
          }
          if (isCandidateTopicKeySuppressed(db, normKey) || hasForgetSuppression(db, upsert.topicKey)) {
            recordTelemetryDrop(buffer, 'candidate_forget_suppressed')
            continue
          }
          if (!prior && upsert.mergeIntoCandidateId === undefined) {
            prior = visibleCandByKey.get(normKey)
          }

          const mergedEvidenceIds = [...new Set([...(prior?.evidenceMessageIds ?? []), ...evidenceIds])]
            .slice(-chatMaxEvidencePerCandidate)
          const newEpisodeKeys = evidenceIds.map((id) => msgById.get(id)!.episodeKey)
          const mergedEpisodeKeys = [...new Set([...(prior?.episodeKeys ?? []), ...newEpisodeKeys])]
          const lastEvidenceAtMs = Math.max(
            prior?.lastEvidenceAtMs ?? 0,
            ...evidenceIds.map((id) => msgById.get(id)!.createdAtMs),
          )

          const cleanTitle = cleanWatchTitle(projectAmbientText(upsert.title, redact))
          const cleanAnchor = sanitizeWatchAnchorLines(upsert.anchor, redact)
          if (!cleanTitle || !cleanAnchor) {
            recordTelemetryDrop(buffer, 'candidate_invalid_or_empty')
            continue
          }

          const rawEntityKey = upsert.entityId ? `${upsert.entityKind ?? 'topic'}:${upsert.entityId}` : null
          if (
            hasForgetSuppression(db, cleanTitle, rawEntityKey)
            || (upsert.entityId && hasForgetSuppression(db, upsert.entityId, rawEntityKey))
          ) {
            recordTelemetryDrop(buffer, 'candidate_forget_suppressed')
            continue
          }
          // Recheck Fix #3: check raw publicSearchQuery against forget suppression BEFORE dropping invalid watchPlans.
          if (upsert.publicSearchQuery && hasForgetSuppression(db, upsert.publicSearchQuery, rawEntityKey)) {
            recordTelemetryDrop(buffer, upsert.shouldTrackPublicWatch ? 'watch_forget_or_dismiss_suppressed' : 'candidate_forget_suppressed')
            continue
          }
          if (hasForgottenWatchId(db, [upsert.mergeIntoWatchId, upsert.linkToWatchId])) {
            recordTelemetryDrop(buffer, upsert.shouldTrackPublicWatch ? 'watch_forget_or_dismiss_suppressed' : 'candidate_forget_suppressed')
            continue
          }

          let watchPlan: ResolvedChatWatchPlan | undefined
          let watchPlanDropCause: WatchPlanDropCause | undefined
          if (upsert.shouldTrackPublicWatch) {
            if (!upsert.publicSearchQuery) {
              watchPlanDropCause = 'watch_plan_invalid'
              recordTelemetryDrop(buffer, 'watch_plan_invalid')
            } else {
              const validated = validatePublicWatchPlanWithReason(db, redact, {
                entityKind: upsert.entityKind ?? 'topic',
                publicSearchQuery: upsert.publicSearchQuery,
                title: cleanTitle,
                anchor: cleanAnchor,
                watchKind: upsert.watchKind,
                checkFirstPoll: upsert.checkFirstPoll,
                mergeIntoWatchId: upsert.mergeIntoWatchId,
                linkToWatchId: upsert.linkToWatchId,
                linkReason: upsert.linkReason,
              }, existingWatches, { previewByWatchId, casTargetsByWatchId, privacy: patrolPrivacy })
              if (validated.ok) {
                watchPlan = validated.plan
              } else {
                watchPlanDropCause = validated.reason
                recordTelemetryDrop(buffer, validated.reason)
              }
            }
          }

          if (watchPlan && watchHitsForgetSuppression(db, watchPlan)) {
            watchPlanDropCause = 'watch_forget_suppressed'
            recordTelemetryDrop(buffer, 'watch_forget_or_dismiss_suppressed')
            continue
          }

          const opId = `op:${results.length}`
          let dismissCheck: PreparedCandidate['dismissCheck']
          if (watchPlan) {
            const matchedDismiss = findMatchingDismissal(watchPlan, recentDismissals)
            if (matchedDismiss) {
              const newerMessages = evidenceIds
                .map((id) => msgById.get(id)!)
                .filter((m) => m.createdAtMs > matchedDismiss.createdAtMs)
                .map((m) => ({ id: m.id, text: m.human }))
              if (upsert.basis === 'explicit_tracking_request' && newerMessages.length > 0) {
                dismissCheck = {
                  opId,
                  topicKey: normKey,
                  title: watchPlan.title,
                  dismissedAtMs: matchedDismiss.createdAtMs,
                  humanMessages: newerMessages,
                }
              } else {
                watchPlan = undefined
                watchPlanDropCause = 'watch_dismiss_suppressed'
                recordTelemetryDrop(buffer, 'watch_forget_or_dismiss_suppressed')
              }
            }
          }

          const episodeByMessageId = resolveCandidateEpisodeMap(
            db,
            mergedEvidenceIds,
            msgById,
            prior?.episodeKeys ?? [],
            sessionEpisodeCache,
            deps.semanticTimeZone,
          )
          const qualifies = passesChatPromotionBasis({
            basis: upsert.basis,
            evidenceIds: mergedEvidenceIds,
            episodeKeys: mergedEpisodeKeys,
            episodeByMessageId,
            lastEvidenceAtMs,
            now,
            mergeIntoWatchId: watchPlan?.mergeIntoWatchId,
          })

          const hasValidOrDismissedWatchIntent =
            Boolean(watchPlan) || watchPlanDropCause === 'watch_dismiss_suppressed'
          const offSnapLinked = !prior && upsert.mergeIntoCandidateId === undefined
            ? linkedCandObsByTopicKey.get(normKey)
            : undefined
          const resolvedLinkedObsId = prior?.linkedObservationId ?? offSnapLinked?.linkedObservationId ?? null
          const linkedObs = resolvedLinkedObsId ? visibleObsById.get(resolvedLinkedObsId) : undefined
          const priorCandEvidenceIds = prior?.evidenceMessageIds ?? offSnapLinked?.evidenceMessageIds ?? []
          const candidateAllEvidenceIds = [...new Set([...priorCandEvidenceIds, ...evidenceIds])]
          const candidateAllRawEvidenceIds = [...new Set([...priorCandEvidenceIds, ...rawEvidenceIds])]
          const memoryAction = upsert.shouldSaveInterestMemory
            ? resolveRadarMemoryAction({
                opId,
                upsert,
                activeMemByRef,
                mergedEvidenceIds: linkedObs ? candidateAllEvidenceIds : mergedEvidenceIds,
                rawEvidenceIds: linkedObs ? candidateAllRawEvidenceIds : rawEvidenceIds,
                qualifies,
                hasValidOrDismissedWatchIntent,
                linkedObservation: linkedObs ?? null,
                cleanAnchor,
                redact,
                buffer,
              })
            : {}

          results.push({
            opId,
            item: {
              opId,
              topicKey: normKey,
              ...(upsert.mergeIntoCandidateId !== undefined && {
                mergeIntoCandidateId: upsert.mergeIntoCandidateId,
                expectedUpdatedAtMs: prior!.updatedAtMs,
              }),
              title: cleanTitle.slice(0, 160),
              anchor: cleanAnchor.slice(0, 1200),
              entityKind: watchPlan?.entityKind ?? upsert.entityKind,
              entityId: watchPlan?.entityId ?? (upsert.entityId ? redact(upsert.entityId) : null),
              publicSearchQuery: watchPlan?.publicSearchQuery ?? null,
              basis: upsert.basis,
              evidenceMessageIds: evidenceIds,
              rawEvidenceMessageIds: rawEvidenceIds,
              shouldSaveInterestMemory: upsert.shouldSaveInterestMemory,
              shouldTrackPublicWatch: Boolean(watchPlan) && upsert.shouldTrackPublicWatch,
              hasValidOrDismissedWatchIntent,
              watchPlan,
            },
            memoryEdit: memoryAction.memoryEdit,
            pendingObservation: memoryAction.pendingObservation,
            verifiedLinkedObservation: memoryAction.pendingObservation
              ? (linkedObs && linkedObs.origin === 'chat_radar'
                  ? {
                      id: linkedObs.id,
                      draftFact: linkedObs.draftFact,
                      scopeNote: linkedObs.scopeNote,
                      updatedAtMs: linkedObs.updatedAtMs,
                    }
                  : null)
              : memoryAction.memoryEdit && linkedObs && linkedObs.bucket === memoryAction.memoryEdit.bucket
                ? {
                    id: linkedObs.id,
                    draftFact: linkedObs.draftFact,
                    scopeNote: linkedObs.scopeNote,
                    updatedAtMs: linkedObs.updatedAtMs,
                  }
                : undefined,
            dismissCheck,
          })
        }
        return results
      })

      const dismissChecks = prepared.map((p) => p.dismissCheck).filter((c): c is NonNullable<typeof c> => Boolean(c))
      let reasked: Set<string>
      try {
        reasked = await confirmDismissedReasks(fence.deps, dismissChecks)
      } catch (error) {
        const tripped = fence.reason()
        if (tripped) return finishFenceTrip(tripped)
        throw error
      }
      if (fence.reason()) return finishFenceTrip(fence.reason()!)
      for (const entry of prepared) {
        if (entry.dismissCheck && !reasked.has(entry.opId)) {
          entry.item.shouldTrackPublicWatch = false
          entry.item.watchPlan = undefined
          recordTelemetryDrop(buffer, 'watch_forget_or_dismiss_suppressed')
        }
      }

      const guardTargets: ChatGuardTarget[] = prepared.map((p) => {
        const watchPlan = p.item.shouldTrackPublicWatch ? p.item.watchPlan : undefined
        return {
          key: p.opId,
          isWatch: Boolean(watchPlan),
          title: watchPlan?.title ?? p.item.title,
          anchor: watchPlan?.userContextAnchor ?? p.item.anchor,
          entityKind: watchPlan?.entityKind ?? p.item.entityKind,
          entityId: watchPlan?.entityId ?? p.item.entityId,
          publicSearchQuery: watchPlan?.publicSearchQuery ?? p.item.publicSearchQuery,
        }
      })
      const keyMemoryEdits = prepared
        .filter((p): p is typeof p & { memoryEdit: MemoryEdit } => Boolean(p.memoryEdit))
        .map((p) => ({ key: p.opId, edit: p.memoryEdit }))

      let guardFilter: Awaited<ReturnType<typeof filterWatchPlansAgainstForgetGuards>>
      try {
        guardFilter = await filterWatchPlansAgainstForgetGuards(
          db,
          fence.deps,
          guardTargets,
          keyMemoryEdits,
          snapshot.forgetRevision,
          undefined,
          buffer,
        )
      } catch (error) {
        const tripped = fence.reason()
        if (tripped) return finishFenceTrip(tripped)
        throw error
      }
      if (fence.reason()) return finishFenceTrip(fence.reason()!)
      if (guardFilter.status === 'verification_unavailable') {
        const stopReason = stopReasonForGuardFailure(guardFilter.reason)
        emitOnce({
          stage: 'chat_radar_dream',
          outcome: 'deferred',
          reason: guardFilter.reason,
          stopReason,
          drops: compactDrops(buffer.drops),
          timestampMs: deps.now(),
        })
        options?.onResult?.(emptyDreamResult(stopReason))
        return 'deferred'
      }

      const pendingVerifyList = prepared
        .filter((p): p is typeof p & { pendingObservation: PendingRadarObservationInput } =>
          guardFilter.allowedKeys.has(p.opId) && Boolean(p.pendingObservation))
        .map((p) => ({
          key: p.opId,
          pending: p.pendingObservation,
          existingObservation: p.verifiedLinkedObservation
            ? { draftFact: p.verifiedLinkedObservation.draftFact, scopeNote: p.verifiedLinkedObservation.scopeNote }
            : null,
        }))

      let obsGuardFilter: Awaited<ReturnType<typeof verifyPendingRadarObservations>>
      try {
        obsGuardFilter = await verifyPendingRadarObservations(db, pendingVerifyList, fence.deps, {
          redact: (text) => redacted(deps, (r) => r(text)),
          snapshotForgetRevision: snapshot.forgetRevision,
          onDrop: (reason, count) => recordTelemetryDrop(buffer, reason, count),
        })
      } catch (error) {
        const tripped = fence.reason()
        if (tripped) return finishFenceTrip(tripped)
        throw error
      }
      if (fence.reason()) return finishFenceTrip(fence.reason()!)
      if (obsGuardFilter.status === 'verification_unavailable') {
        recordTelemetryDrop(
          buffer,
          obsGuardFilter.reason === 'guard_forget_revision_stale'
            ? 'guard_forget_revision_stale'
            : 'guard_verification_unavailable',
          pendingVerifyList.length,
        )
        const { emitReason, stopReason } = mapObservationGuardFailure(obsGuardFilter.reason)
        emitOnce({
          stage: 'chat_radar_dream',
          outcome: 'deferred',
          reason: emitReason,
          stopReason,
          drops: compactDrops(buffer.drops),
          timestampMs: deps.now(),
        })
        options?.onResult?.(emptyDreamResult(stopReason))
        return 'deferred'
      }

      const guardedEditByOpId = new Map(guardFilter.guardedMemoryEdits.map((m) => [m.key, m.edit]))
      const finalCandidates: ChatCandidateCommitItem[] = prepared
        .filter((p) => guardFilter.allowedKeys.has(p.opId))
        .map((p) => {
          const memoryEdit = guardedEditByOpId.get(p.opId)
          const pendingAllowed = Boolean(p.pendingObservation && obsGuardFilter.allowedKeys.has(p.opId))
          return {
            ...p.item,
            ...(memoryEdit && {
              memoryEdit,
              ...(p.verifiedLinkedObservation !== undefined && {
                expectedLinkedObservation: p.verifiedLinkedObservation,
              }),
            }),
            ...(pendingAllowed && {
              pendingObservation: p.pendingObservation,
              expectedLinkedObservation: p.verifiedLinkedObservation,
            }),
          }
        })

      const resolutions = resolveValidResolutions(rawReply.resolutions, validMsgIds, existingWatches)

      const commitRes = redacted(deps, (redact) => commitChatRadarDream(db, snapshot, {
        candidates: finalCandidates,
        memoryEdits: [],
        resolutions,
        now: deps.now(),
        redact,
        maxNewInferredWatches: options?.maxNewInferredWatches,
        semanticTimeZone: deps.semanticTimeZone,
      }, buffer))

      if (commitRes.status === 'stale') {
        emitOnce({
          stage: 'chat_radar_dream',
          outcome: 'stale',
          stopReason: 'done',
          timestampMs: deps.now(),
        })
        const liveGrant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)
        if (attempt === 0 && liveGrant?.enabled && latestForgetRevision(db) === snapshot.forgetRevision) {
          continue
        }
        options?.onResult?.(emptyDreamResult('done'))
        return 0
      }

      if (commitRes.status === 'committed') {
        emitOnce({
          stage: 'chat_radar_dream',
          outcome: 'committed',
          stopReason: 'done',
          watchesCreated: commitRes.watchesCreated,
          watchesMerged: commitRes.watchesMerged,
          watchesResolved: commitRes.watchesResolved,
          inferredWatchesCreated: commitRes.inferredWatchesCreated,
          memoriesApplied: commitRes.memoriesApplied,
          ...(commitRes.memoriesReinforced ? { memoriesReinforced: commitRes.memoriesReinforced } : {}),
          ...(commitRes.radarReconciledOps ? { radarReconciledOps: commitRes.radarReconciledOps } : {}),
          candidatesUpserted: commitRes.candidatesUpserted,
          ...(commitRes.observationsProposed ? { observationsProposed: commitRes.observationsProposed } : {}),
          ...(commitRes.observationsCorroborated ? { observationsCorroborated: commitRes.observationsCorroborated } : {}),
          ...(commitRes.observationsPromoted ? { observationsPromoted: commitRes.observationsPromoted } : {}),
          watermarksAdvanced: buffer.watermarksAdvanced,
          ...(buffer.clippedHumanMessages ? { clippedHumanMessages: buffer.clippedHumanMessages } : {}),
          drops: compactDrops(buffer.drops),
          ...(buffer.capacityBlockedCandidates.length > 0 && {
            capacityBlockedCandidates: buffer.capacityBlockedCandidates,
          }),
          ...(buffer.promotedCandidateIds.length > 0 && {
            promotedCandidateIds: buffer.promotedCandidateIds,
          }),
          timestampMs: deps.now(),
        })
      }

      if (commitRes.watchesCreated + commitRes.watchesMerged + commitRes.watchesResolved > 0) {
        deps.onAmbientChanged?.()
      }
      if (commitRes.memoriesApplied > 0) {
        deps.publishMemory?.(readMemory(db))
      }
      options?.onResult?.({
        watchesCreated: commitRes.watchesCreated,
        watchesMerged: commitRes.watchesMerged,
        watchesResolved: commitRes.watchesResolved,
        inferredWatchesCreated: commitRes.inferredWatchesCreated,
        memoriesApplied: commitRes.memoriesApplied,
        ...(commitRes.memoriesReinforced ? { memoriesReinforced: commitRes.memoriesReinforced } : {}),
        ...(commitRes.radarReconciledOps ? { radarReconciledOps: commitRes.radarReconciledOps } : {}),
        candidatesUpserted: commitRes.candidatesUpserted,
        ...(commitRes.observationsProposed ? { observationsProposed: commitRes.observationsProposed } : {}),
        ...(commitRes.observationsCorroborated ? { observationsCorroborated: commitRes.observationsCorroborated } : {}),
        ...(commitRes.observationsPromoted ? { observationsPromoted: commitRes.observationsPromoted } : {}),
        watermarksAdvanced: buffer.watermarksAdvanced,
        stopReason: 'done',
      })
      return commitRes.watchesCreated + commitRes.watchesMerged + commitRes.watchesResolved + commitRes.memoriesApplied
    } catch (error) {
      if (isVaultLockedError(error)) {
        emitOnce({
          stage: 'chat_radar_dream',
          outcome: 'deferred',
          reason: 'vault_locked',
          stopReason: 'deferred',
          timestampMs: deps.now(),
        })
        options?.onResult?.(emptyDreamResult('deferred'))
        return 'deferred'
      }
      const outcome = error instanceof MemoryPreempted || error instanceof MemoryModelUnavailable
        ? 'deferred'
        : error instanceof InvalidMemoryReply
          ? 'retry'
          : 'error'
      const reason = error instanceof MemoryPreempted
        ? 'preempted'
        : error instanceof MemoryModelUnavailable
          ? 'model_unavailable'
          : error instanceof InvalidMemoryReply
            ? 'invalid_reply'
            : 'error'
      const stopReason: MemoryPipelineStopReason = error instanceof MemoryPreempted
        ? 'preempted'
        : error instanceof MemoryModelUnavailable
          ? 'unavailable'
          : 'deferred'
      emitOnce({
        stage: 'chat_radar_dream',
        outcome,
        reason,
        stopReason,
        timestampMs: deps.now(),
      })
      throw error
    }
  }
  options?.onResult?.(emptyDreamResult('done'))
  return 0
}
