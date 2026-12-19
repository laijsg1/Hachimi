import type { z } from 'zod'
import { defaultBackgroundNeonTimeoutMs } from '../acp/model-tier-channel.ts'
import { cleanWatchTitle } from '../db/ambient-watch.ts'
import {
  captureAmbientPrivacy,
  isAmbientPrivacyCurrent,
  patrolPrivacyRevisionsMatch,
  type CapturedAmbientPrivacy,
} from '../db/ambient-patrol-context.ts'
import { getAmbientGrant, readChatRadarDecisionRevision } from '../db/ambient.ts'
import {
  chatMaxEvidencePerCandidate,
  chatMaxNewWatchesPerDream,
  commitChatFastWatches,
  hasContaminatedRadarEvidence,
  hasForgetSuppression,
  hasForgottenWatchId,
  isCandidateTopicKeySuppressed,
  listChatWatchCasTargets,
  listExistingWatchesForChatDream,
  listFastWindowContext,
  listRecentChatDismissals,
  normalizeChatTopicKey,
  readChatForgetSweepPrivacyRevision,
  readChatRadarResumedAtMs,
} from '../db/chat-dream-radar.ts'
import type { ChatWatchResolution, ResolvedChatWatchPlan } from '../db/chat-dream-radar.ts'
import {
  chatFastRadarRetryBackoffMs,
  claimChatFastRadarJob,
  completeChatFastRadarJob,
  failOrRetryChatFastRadarJob,
  loadChatFastRadarJobWindow,
  releaseChatFastRadarJob,
} from '../db/chat-fast-radar-jobs.ts'
import type { ChatFastRadarJob } from '../db/chat-fast-radar-jobs.ts'
import { anyForgottenSessionMessageIds } from '../db/context-suppression.ts'
import { limitBytes } from '../db/context-text.ts'
import { watchAnchorMaxBytes } from '../db/watch-anchor-merge.ts'
import type { openDatabase } from '../db/database.ts'
import { latestForgetRevision } from '../db/memory-forget-chain.ts'
import type { Review } from '../db/memory-review.ts'
import { CHAT_AMBIENT_GRANT_ID, chatDreamRadarSchemaAvailable } from '../db/migration-chat-dream-radar.ts'
import {
  compactDrops,
  createAttemptTelemetryBuffer,
  createEmitOnce,
  recordTelemetryDrop,
} from '../memory-pipeline-telemetry.ts'
import type { MemoryPipelineStopReason } from '../memory-pipeline-telemetry.ts'
import { formatSemanticCalendarDate } from '../observability-types.ts'
import { projectAmbientText } from './ambient-public-data.ts'
import { filterWatchPlansAgainstForgetGuards, stopReasonForGuardFailure } from './chat-dream-forget-sweep.ts'
import type { ChatDreamDeps } from './chat-dream-forget-sweep.ts'
import {
  clipRedactedHumanText,
  confirmDismissedReasks,
  isVaultLockedError,
  resolveValidResolutions,
} from './chat-dream-helpers.ts'
import {
  findMatchingDismissal,
  validatePublicWatchPlanWithReason,
  watchHitsForgetSuppression,
} from './chat-dream-plan-validation.ts'
import {
  chatFastExtractPrompt,
  chatFastExtractSchema,
  chatFastGatePrompt,
  chatFastGateSchema,
} from './chat-dream-prompts.ts'
import {
  InvalidMemoryReply,
  MemoryModelUnavailable,
  MemoryPreempted,
  memoryInference,
  redacted,
} from './memory-reviewer.ts'

export type FastRadarJobResult = {
  status: 'committed' | 'skipped' | 'deferred' | 'stale' | 'lost' | 'retry' | 'failed'
  count: number
  watchesCreated: number
  inferredWatchesCreated: number
  stopReason: MemoryPipelineStopReason
  reason?: string
}

export type FastRadarDrainResult = {
  processed: number
  watchesCreated: number
  inferredWatchesCreated: number
  stopReason: MemoryPipelineStopReason
}

export type ChatRadarFenceReason = 'vault_locked' | 'stale'

/**
 * Builds a dispatch-time `beforePrompt` fence wrapper around `deps.channel` that re-checks
 * privacy/forget/sweep revisions, chat grant generation, and vault lock state immediately
 * before ACP dispatches any prompt (handling ACP swallowing throws into `undefined`).
 */
export function createChatRadarDispatchFence(
  db: ReturnType<typeof openDatabase>,
  deps: ChatDreamDeps,
  captured: { patrolPrivacy: CapturedAmbientPrivacy; privacyRevision: number; grantGeneration: number },
): { deps: ChatDreamDeps; assertReady: () => void; reason: () => ChatRadarFenceReason | undefined } {
  let tripped: ChatRadarFenceReason | undefined
  const check = (): ChatRadarFenceReason | undefined => {
    if (deps.vault.status().status === 'locked') return 'vault_locked'
    if (!isAmbientPrivacyCurrent(db, captured.patrolPrivacy)) return 'stale'
    if (readChatForgetSweepPrivacyRevision(db) !== captured.privacyRevision) return 'stale'
    const liveGrant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)
    if (!liveGrant?.enabled || liveGrant.grantGeneration !== captured.grantGeneration) return 'stale'
    return undefined
  }
  const beforePrompt = () => {
    const r = check()
    if (r) {
      tripped = r
      throw new Error('chat_radar_privacy_stale')
    }
  }
  const fencedDeps: ChatDreamDeps = {
    ...deps,
    ...(deps.failureObserver && {
      failureObserver: (diag) => {
        if (!tripped) deps.failureObserver?.(diag)
      },
    }),
    channel: {
      ...(deps.channel.available && { available: deps.channel.available.bind(deps.channel) }),
      infer(tier, prompt, signal, usage, lane, options) {
        return deps.channel.infer(tier, prompt, signal, usage, lane, { ...options, beforePrompt })
      },
      ...(deps.channel.inferResult && {
        inferResult(tier, prompt, signal, usage, lane, options) {
          return deps.channel.inferResult!(tier, prompt, signal, usage, lane, { ...options, beforePrompt })
        },
      }),
    },
  }
  return { deps: fencedDeps, assertReady: beforePrompt, reason: () => tripped }
}

export async function executeChatFastRadar(
  db: ReturnType<typeof openDatabase>,
  params: {
    sessionId: string
    messages: readonly { id: string; seq: number; createdAtMs: number; text: string; reply?: string }[]
    fastJobLease?: { id: string; leaseToken: string }
    maxNewInferredWatches?: number
  },
  deps: ChatDreamDeps,
): Promise<FastRadarJobResult> {
  const { sessionId } = params
  const emitOnce = createEmitOnce(deps.memoryPipelineObserver)
  const buffer = createAttemptTelemetryBuffer()
  try {
    if (!chatDreamRadarSchemaAvailable(db) || params.messages.length === 0) {
      const reason = !chatDreamRadarSchemaAvailable(db) ? 'schema_unavailable' : 'empty_window'
      emitOnce({
        stage: 'chat_fast_radar',
        outcome: 'skipped',
        reason,
        stopReason: 'done',
        sessionId,
        timestampMs: deps.now(),
      })
      return { status: 'skipped', count: 0, watchesCreated: 0, inferredWatchesCreated: 0, stopReason: 'done', reason }
    }
    const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)
    if (!grant?.enabled) {
      emitOnce({
        stage: 'chat_fast_radar',
        outcome: 'skipped',
        reason: 'grant_disabled',
        stopReason: 'done',
        sessionId,
        timestampMs: deps.now(),
      })
      return { status: 'skipped', count: 0, watchesCreated: 0, inferredWatchesCreated: 0, stopReason: 'done', reason: 'grant_disabled' }
    }

    const wmRow = db.prepare('SELECT radar_dreamed_through_seq FROM memory_review_watermarks WHERE session_id = ?')
      .get(sessionId) as { radar_dreamed_through_seq?: number } | undefined
    const radarDreamedThroughSeq = Number(wmRow?.radar_dreamed_through_seq ?? 0)
    const resumedAtMs = readChatRadarResumedAtMs(db)
    const strictForgottenIds = anyForgottenSessionMessageIds(db, sessionId)
    const eligibleMessages = params.messages.filter(
      (m) => m.seq > radarDreamedThroughSeq
        && (resumedAtMs <= 0 || m.createdAtMs >= resumedAtMs)
        && !strictForgottenIds.has(m.id),
    )
    if (eligibleMessages.length === 0) {
      emitOnce({
        stage: 'chat_fast_radar',
        outcome: 'skipped',
        reason: 'no_pending_work',
        stopReason: 'done',
        sessionId,
        timestampMs: deps.now(),
      })
      return { status: 'skipped', count: 0, watchesCreated: 0, inferredWatchesCreated: 0, stopReason: 'done', reason: 'no_pending_work' }
    }

    if (deps.vault.status().status === 'locked') {
      emitOnce({
        stage: 'chat_fast_radar',
        outcome: 'deferred',
        reason: 'vault_locked',
        stopReason: 'deferred',
        sessionId,
        timestampMs: deps.now(),
      })
      return { status: 'deferred', count: 0, watchesCreated: 0, inferredWatchesCreated: 0, stopReason: 'deferred', reason: 'vault_locked' }
    }

    const now = deps.now()
    const patrolPrivacy = captureAmbientPrivacy(db)
    const snapshot = {
      chatGrantGeneration: grant.grantGeneration,
      forgetRevision: latestForgetRevision(db),
      decisionRevision: readChatRadarDecisionRevision(db),
      privacyRevision: readChatForgetSweepPrivacyRevision(db),
      patrolPrivacy,
    }

    const fastCtx = listFastWindowContext(db, sessionId, eligibleMessages, deps.semanticTimeZone)
    const existingWatches = listExistingWatchesForChatDream(db, now)
    const casTargetsByWatchId = listChatWatchCasTargets(
      db,
      existingWatches.filter((w) => w.connectorKind === 'chat').map((w) => w.id),
    )
    const recentDismissals = listRecentChatDismissals(db, now)

    const gateAndExtractInput = redacted(deps, (redact) => ({
      messages: eligibleMessages.map((m) => {
        const ctx = fastCtx.get(m.id)
        const replyText = ctx?.replyAssistant || m.reply || ''
        return {
          id: m.id,
          date: ctx?.date ?? formatSemanticCalendarDate(m.createdAtMs, deps.semanticTimeZone),
          episodeKey: ctx?.episodeKey ?? sessionId,
          human: clipRedactedHumanText(redact(m.text), buffer),
          ...(ctx?.precedingAssistant && { precedingAssistant: limitBytes(redact(ctx.precedingAssistant), 800) }),
          ...(replyText && { reply: limitBytes(redact(replyText), 400) }),
        }
      }),
      existingWatches: existingWatches.map((w) => ({
        id: w.id,
        connectorKind: w.connectorKind,
        origin: w.origin,
        title: redact(w.title),
        entityKind: w.entityKind,
        entityId: redact(w.entityId),
        ...(w.publicSearchQuery && { publicSearchQuery: redact(w.publicSearchQuery) }),
        anchor: limitBytes(redact(w.anchor), watchAnchorMaxBytes),
      })),
      recentDismissals: recentDismissals.map((d) => ({
        title: redact(d.titleHint || d.fingerprint),
        dismissedAtDate: formatSemanticCalendarDate(d.createdAtMs, deps.semanticTimeZone),
      })),
    }))
    const previewByWatchId = new Map(gateAndExtractInput.existingWatches.map((w) => [w.id, w.anchor]))
    const fence = createChatRadarDispatchFence(db, deps, {
      patrolPrivacy,
      privacyRevision: snapshot.privacyRevision,
      grantGeneration: snapshot.chatGrantGeneration,
    })
    const finishFenceTrip = (reason: ChatRadarFenceReason): FastRadarJobResult => {
      if (reason === 'vault_locked') {
        emitOnce({
          stage: 'chat_fast_radar',
          outcome: 'deferred',
          reason: 'vault_locked',
          stopReason: 'deferred',
          sessionId,
          timestampMs: deps.now(),
        })
        return { status: 'deferred', count: 0, watchesCreated: 0, inferredWatchesCreated: 0, stopReason: 'deferred', reason: 'vault_locked' }
      }
      emitOnce({
        stage: 'chat_fast_radar',
        outcome: 'stale',
        stopReason: 'done',
        sessionId,
        timestampMs: deps.now(),
      })
      return { status: 'stale', count: 0, watchesCreated: 0, inferredWatchesCreated: 0, stopReason: 'done', reason: 'stale' }
    }

    let gateRes: z.infer<typeof chatFastGateSchema>
    try {
      fence.assertReady()
      gateRes = await memoryInference(
        fence.deps,
        'hydrogen',
        chatFastGatePrompt,
        gateAndExtractInput,
        chatFastGateSchema,
        sessionId,
        'memory_review',
      )
    } catch (error) {
      const tripped = fence.reason()
      if (tripped) return finishFenceTrip(tripped)
      throw error
    }
    if (fence.reason()) return finishFenceTrip(fence.reason()!)

    if (gateRes.decision === 'skip') {
      if (deps.vault.status().status === 'locked') {
        emitOnce({
          stage: 'chat_fast_radar',
          outcome: 'deferred',
          reason: 'vault_locked',
          stopReason: 'deferred',
          sessionId,
          timestampMs: deps.now(),
        })
        return { status: 'deferred', count: 0, watchesCreated: 0, inferredWatchesCreated: 0, stopReason: 'deferred', reason: 'vault_locked' }
      }
      emitOnce({
        stage: 'chat_fast_radar',
        outcome: 'skipped',
        reason: 'gate_skip',
        stopReason: 'done',
        sessionId,
        ...(buffer.clippedHumanMessages ? { clippedHumanMessages: buffer.clippedHumanMessages } : {}),
        timestampMs: deps.now(),
      })
      return { status: 'skipped', count: 0, watchesCreated: 0, inferredWatchesCreated: 0, stopReason: 'done', reason: 'gate_skip' }
    }

    let extractRes: z.infer<typeof chatFastExtractSchema>
    try {
      fence.assertReady()
      extractRes = await memoryInference(
        fence.deps,
        'neon',
        chatFastExtractPrompt,
        gateAndExtractInput,
        chatFastExtractSchema,
        sessionId,
        'memory_review',
        { timeoutMs: defaultBackgroundNeonTimeoutMs },
      )
    } catch (error) {
      const tripped = fence.reason()
      if (tripped) return finishFenceTrip(tripped)
      throw error
    }
    if (fence.reason()) return finishFenceTrip(fence.reason()!)

    const msgById = new Map(eligibleMessages.map((m) => [m.id, m]))
    const validMsgIds = new Set(msgById.keys())

    type PreparedFastWatch = {
      opId: string
      topicKey: string
      basis: 'explicit_tracking_request' | 'fast_unresolved_issue'
      plan: ResolvedChatWatchPlan
      evidenceMessageIds: string[]
      rawEvidenceMessageIds: string[]
      lastEvidenceAtMs: number
      episodeKeys: string[]
      dismissCheck?: {
        opId: string
        topicKey: string
        title: string
        dismissedAtMs: number
        humanMessages: Array<{ id: string; text: string }>
      }
    }

    const prepared = redacted(deps, (redact): PreparedFastWatch[] => {
      const out: PreparedFastWatch[] = []
      for (const item of extractRes.watches) {
        if (item.mergeIntoCandidateIdInvalid) {
          recordTelemetryDrop(buffer, 'candidate_invalid_or_empty')
          continue
        }
        const rawEvidenceIds = [...new Set(item.evidenceMessageIds.map((id) => id.trim()).filter(Boolean))]
        const evidenceIds = [...new Set(rawEvidenceIds.filter((id) => validMsgIds.has(id)))]
          .slice(0, chatMaxEvidencePerCandidate)
        if (evidenceIds.length === 0) {
          recordTelemetryDrop(buffer, 'candidate_invalid_or_empty')
          continue
        }
        if (
          rawEvidenceIds.some((id) => strictForgottenIds.has(id))
          || hasContaminatedRadarEvidence(db, rawEvidenceIds)
        ) {
          recordTelemetryDrop(buffer, 'watch_forget_or_dismiss_suppressed')
          continue
        }
        const normKey = normalizeChatTopicKey(item.topicKey)
        if (!normKey) {
          recordTelemetryDrop(buffer, 'candidate_invalid_or_empty')
          continue
        }
        if (isCandidateTopicKeySuppressed(db, normKey) || hasForgetSuppression(db, item.topicKey)) {
          recordTelemetryDrop(buffer, 'candidate_forget_suppressed')
          continue
        }
        const rawTitle = cleanWatchTitle(projectAmbientText(item.title, redact))
        const rawEntityKey = `${item.entityKind}:${item.publicSearchQuery}`
        if (
          hasForgetSuppression(db, item.publicSearchQuery, rawEntityKey)
          || hasForgetSuppression(db, item.title, rawEntityKey)
          || (rawTitle && hasForgetSuppression(db, rawTitle, null))
          || hasForgottenWatchId(db, [item.mergeIntoWatchId, item.linkToWatchId])
        ) {
          recordTelemetryDrop(buffer, 'watch_forget_or_dismiss_suppressed')
          continue
        }
        const planRes = validatePublicWatchPlanWithReason(db, redact, item, existingWatches, {
          previewByWatchId,
          casTargetsByWatchId,
          privacy: patrolPrivacy,
        })
        if (!planRes.ok) {
          recordTelemetryDrop(buffer, planRes.reason)
          continue
        }
        const plan = planRes.plan
        if (watchHitsForgetSuppression(db, plan)) {
          recordTelemetryDrop(buffer, 'watch_forget_or_dismiss_suppressed')
          continue
        }

        const opId = `op:${out.length}`
        const matchedDismiss = findMatchingDismissal(plan, recentDismissals)
        let dismissCheck: PreparedFastWatch['dismissCheck']
        if (matchedDismiss) {
          const newer = evidenceIds
            .map((id) => msgById.get(id)!)
            .filter((m) => m.createdAtMs > matchedDismiss.createdAtMs)
            .map((m) => ({ id: m.id, text: m.text }))
          if (item.basis === 'explicit_tracking_request' && newer.length > 0) {
            dismissCheck = {
              opId,
              topicKey: normKey,
              title: plan.title,
              dismissedAtMs: matchedDismiss.createdAtMs,
              humanMessages: newer,
            }
          } else {
            recordTelemetryDrop(buffer, 'watch_forget_or_dismiss_suppressed')
            continue
          }
        }

        const lastEvidenceAtMs = Math.max(...evidenceIds.map((id) => msgById.get(id)!.createdAtMs))
        const episodeKeys = [...new Set(evidenceIds.map((id) => fastCtx.get(id)?.episodeKey ?? sessionId))]
        out.push({
          opId,
          topicKey: normKey,
          basis: item.basis,
          plan,
          evidenceMessageIds: evidenceIds,
          rawEvidenceMessageIds: rawEvidenceIds,
          lastEvidenceAtMs,
          episodeKeys,
          dismissCheck,
        })
      }
      return out
    })

    const dismissChecks = prepared.map((p) => p.dismissCheck).filter((c): c is NonNullable<typeof c> => Boolean(c))
    let reasked: Set<string>
    try {
      reasked = await confirmDismissedReasks(fence.deps, dismissChecks, sessionId)
    } catch (error) {
      const tripped = fence.reason()
      if (tripped) return finishFenceTrip(tripped)
      throw error
    }
    if (fence.reason()) return finishFenceTrip(fence.reason()!)
    const afterDismiss = prepared.filter((p) => {
      if (!p.dismissCheck || reasked.has(p.opId)) return true
      recordTelemetryDrop(buffer, 'watch_forget_or_dismiss_suppressed')
      return false
    })

    let guardFilter: Awaited<ReturnType<typeof filterWatchPlansAgainstForgetGuards>>
    try {
      guardFilter = await filterWatchPlansAgainstForgetGuards(
        db,
        fence.deps,
        afterDismiss.map((p) => ({
          key: p.opId,
          isWatch: true,
          title: p.plan.title,
          anchor: p.plan.userContextAnchor,
          entityKind: p.plan.entityKind,
          entityId: p.plan.entityId,
          publicSearchQuery: p.plan.publicSearchQuery,
        })),
        [],
        snapshot.forgetRevision,
        sessionId,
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
        stage: 'chat_fast_radar',
        outcome: 'deferred',
        reason: guardFilter.reason,
        stopReason,
        sessionId,
        drops: compactDrops(buffer.drops),
        timestampMs: deps.now(),
      })
      return { status: 'deferred', count: 0, watchesCreated: 0, inferredWatchesCreated: 0, stopReason, reason: guardFilter.reason }
    }

    // Recheck Fix #4: re-verify vault lock status immediately before commit.
    if (deps.vault.status().status === 'locked') {
      emitOnce({
        stage: 'chat_fast_radar',
        outcome: 'deferred',
        reason: 'vault_locked',
        stopReason: 'deferred',
        sessionId,
        drops: compactDrops(buffer.drops),
        timestampMs: deps.now(),
      })
      return { status: 'deferred', count: 0, watchesCreated: 0, inferredWatchesCreated: 0, stopReason: 'deferred', reason: 'vault_locked' }
    }

    if (
      !patrolPrivacyRevisionsMatch(db, patrolPrivacy)
      || readChatForgetSweepPrivacyRevision(db) !== snapshot.privacyRevision
    ) {
      emitOnce({
        stage: 'chat_fast_radar',
        outcome: 'stale',
        stopReason: 'done',
        sessionId,
        timestampMs: deps.now(),
      })
      return { status: 'stale', count: 0, watchesCreated: 0, inferredWatchesCreated: 0, stopReason: 'done', reason: 'stale' }
    }

    const finalWatches = afterDismiss.filter((p) => guardFilter.allowedKeys.has(p.opId))
    const resolutions = resolveValidResolutions(extractRes.resolutions, validMsgIds, existingWatches)
    if (finalWatches.length === 0 && resolutions.length === 0) {
      emitOnce({
        stage: 'chat_fast_radar',
        outcome: 'skipped',
        reason: 'no_valid_watches',
        stopReason: 'done',
        sessionId,
        ...(buffer.clippedHumanMessages ? { clippedHumanMessages: buffer.clippedHumanMessages } : {}),
        drops: compactDrops(buffer.drops),
        timestampMs: deps.now(),
      })
      return { status: 'skipped', count: 0, watchesCreated: 0, inferredWatchesCreated: 0, stopReason: 'done', reason: 'no_valid_watches' }
    }

    const commitRes = commitChatFastWatches(db, snapshot, {
      watches: finalWatches,
      resolutions,
      now: deps.now(),
      maxNewInferredWatches: params.maxNewInferredWatches,
      fastJobLease: params.fastJobLease,
      semanticTimeZone: deps.semanticTimeZone,
    }, buffer)
    if (commitRes.status !== 'committed') {
      emitOnce({
        stage: 'chat_fast_radar',
        outcome: 'stale',
        stopReason: 'done',
        sessionId,
        timestampMs: deps.now(),
      })
      return { status: 'stale', count: 0, watchesCreated: 0, inferredWatchesCreated: 0, stopReason: 'done', reason: 'stale' }
    }
    emitOnce({
      stage: 'chat_fast_radar',
      outcome: 'committed',
      stopReason: 'done',
      sessionId,
      watchesCreated: commitRes.watchesCreated,
      watchesMerged: commitRes.watchesMerged,
      watchesResolved: commitRes.watchesResolved,
      inferredWatchesCreated: commitRes.inferredWatchesCreated,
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
    const count = commitRes.watchesCreated + commitRes.watchesMerged + commitRes.watchesResolved
    if (count > 0) {
      deps.onAmbientChanged?.()
    }
    return {
      status: 'committed',
      count,
      watchesCreated: commitRes.watchesCreated,
      inferredWatchesCreated: commitRes.inferredWatchesCreated,
      stopReason: 'done',
    }
  } catch (error) {
    if (isVaultLockedError(error)) {
      emitOnce({
        stage: 'chat_fast_radar',
        outcome: 'deferred',
        reason: 'vault_locked',
        stopReason: 'deferred',
        sessionId,
        timestampMs: deps.now(),
      })
      return { status: 'deferred', count: 0, watchesCreated: 0, inferredWatchesCreated: 0, stopReason: 'deferred', reason: 'vault_locked' }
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
        : error instanceof InvalidMemoryReply
          ? 'deferred'
          : 'deferred'
    emitOnce({
      stage: 'chat_fast_radar',
      outcome,
      reason,
      stopReason,
      sessionId,
      timestampMs: deps.now(),
    })
    throw error
  }
}

export async function runChatFastReview(
  db: ReturnType<typeof openDatabase>,
  window: Review,
  deps: ChatDreamDeps,
  options?: { maxNewInferredWatches?: number; onResult?: (res: FastRadarJobResult) => void },
): Promise<number> {
  const res = await executeChatFastRadar(db, {
    sessionId: window.job.session_id,
    messages: window.messages,
    maxNewInferredWatches: options?.maxNewInferredWatches,
  }, deps)
  options?.onResult?.(res)
  return res.count
}

export async function runChatFastRadarJob(
  db: ReturnType<typeof openDatabase>,
  job: ChatFastRadarJob,
  deps: ChatDreamDeps,
  options?: { maxNewInferredWatches?: number },
): Promise<FastRadarJobResult> {
  const loaded = loadChatFastRadarJobWindow(db, job)
  if (!loaded.grantEnabled || loaded.messages.length === 0) {
    const completed = completeChatFastRadarJob(db, job, 'superseded', deps.now())
    return {
      status: completed ? 'skipped' : 'lost',
      count: 0,
      watchesCreated: 0,
      inferredWatchesCreated: 0,
      stopReason: 'done',
      reason: loaded.grantEnabled ? 'no_pending_work' : 'grant_disabled',
    }
  }

  try {
    const res = await executeChatFastRadar(db, {
      sessionId: job.sessionId,
      messages: loaded.messages,
      fastJobLease: { id: job.id, leaseToken: job.leaseToken },
      maxNewInferredWatches: options?.maxNewInferredWatches,
    }, deps)
    if (res.status === 'committed') {
      return res
    }
    if (res.status === 'skipped') {
      const completed = completeChatFastRadarJob(db, job, 'completed', deps.now())
      return completed ? res : { ...res, status: 'lost' }
    }
    if (res.status === 'stale') {
      const released = releaseChatFastRadarJob(db, job, deps.now(), deps.now() + chatFastRadarRetryBackoffMs)
      return released ? res : { ...res, status: 'lost' }
    }
    if (res.reason === 'vault_locked') {
      const released = releaseChatFastRadarJob(db, job, deps.now(), deps.now() + chatFastRadarRetryBackoffMs)
      return released ? res : { ...res, status: 'lost' }
    }
    if (res.reason === 'preempted') {
      const released = releaseChatFastRadarJob(db, job, deps.now())
      return released ? res : { ...res, status: 'lost' }
    }
    const transition = failOrRetryChatFastRadarJob(db, job, deps.now(), { backoffMs: chatFastRadarRetryBackoffMs })
    if (transition === 'lost') return { ...res, status: 'lost' }
    return { ...res, status: transition === 'failed' ? 'failed' : 'deferred' }
  } catch (error) {
    if (deps.shutdown.aborted) {
      releaseChatFastRadarJob(db, job, deps.now())
      return { status: 'deferred', count: 0, watchesCreated: 0, inferredWatchesCreated: 0, stopReason: 'shutdown', reason: 'shutdown' }
    }
    if (error instanceof MemoryPreempted) {
      const released = releaseChatFastRadarJob(db, job, deps.now())
      return {
        status: released ? 'deferred' : 'lost',
        count: 0,
        watchesCreated: 0,
        inferredWatchesCreated: 0,
        stopReason: 'preempted',
        reason: 'preempted',
      }
    }
    if (error instanceof MemoryModelUnavailable) {
      const transition = failOrRetryChatFastRadarJob(db, job, deps.now(), { backoffMs: chatFastRadarRetryBackoffMs })
      return {
        status: transition === 'failed' ? 'failed' : transition === 'lost' ? 'lost' : 'deferred',
        count: 0,
        watchesCreated: 0,
        inferredWatchesCreated: 0,
        stopReason: 'unavailable',
        reason: 'model_unavailable',
      }
    }
    if (error instanceof InvalidMemoryReply) {
      const transition = failOrRetryChatFastRadarJob(db, job, deps.now(), { backoffMs: chatFastRadarRetryBackoffMs })
      return {
        status: transition === 'failed' ? 'failed' : transition === 'lost' ? 'lost' : 'retry',
        count: 0,
        watchesCreated: 0,
        inferredWatchesCreated: 0,
        stopReason: 'deferred',
        reason: 'invalid_reply',
      }
    }
    failOrRetryChatFastRadarJob(db, job, deps.now(), { backoffMs: chatFastRadarRetryBackoffMs })
    throw error
  }
}

export async function drainChatFastRadarJobs(
  db: ReturnType<typeof openDatabase>,
  deps: ChatDreamDeps,
  options?: { maxNewInferredWatches?: number; maxJobs?: number },
): Promise<FastRadarDrainResult> {
  let processed = 0
  let watchesCreated = 0
  let inferredWatchesCreated = 0
  let remainingBudget = options?.maxNewInferredWatches ?? chatMaxNewWatchesPerDream
  const maxJobs = options?.maxJobs ?? 16

  for (let i = 0; i < maxJobs; i++) {
    if (deps.shutdown.aborted) {
      return { processed, watchesCreated, inferredWatchesCreated, stopReason: 'shutdown' }
    }
    const job = claimChatFastRadarJob(db, deps.now())
    if (!job) break
    const res = await runChatFastRadarJob(db, job, deps, { maxNewInferredWatches: remainingBudget })
    processed++
    watchesCreated += res.watchesCreated
    inferredWatchesCreated += res.inferredWatchesCreated
    remainingBudget = Math.max(0, remainingBudget - res.inferredWatchesCreated)
    if (res.stopReason === 'preempted' || res.stopReason === 'unavailable' || res.stopReason === 'shutdown') {
      return { processed, watchesCreated, inferredWatchesCreated, stopReason: res.stopReason }
    }
  }
  return { processed, watchesCreated, inferredWatchesCreated, stopReason: 'done' }
}
