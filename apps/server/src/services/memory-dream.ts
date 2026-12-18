import { defaultBackgroundNeonTimeoutMs } from '../acp/model-tier-channel.ts'
import { limitBytesHeadTail } from '../db/context-text.ts'
import type { openDatabase } from '../db/database.ts'
import { claimDream, commitDream, maxDreamHumanBytes, memoryPressureRatio, releaseDream } from '../db/memory-dream.ts'
import { tieredMemorySnapshot } from '../memory-format.ts'
import {
  compactDrops,
  createAttemptTelemetryBuffer,
  createEmitOnce,
  recordClippedHumanMessages,
  recordTelemetryDrop,
} from '../memory-pipeline-telemetry.ts'
import { formatSemanticCalendarDate } from '../observability-types.ts'
import {
  formatObservationsForNeon,
  observationEditFormat,
  resolveObservationOps,
} from './memory-observations.ts'
import {
  dreamReply,
  editFormat,
  guardMemoryAndObservationOps,
  memoryInference,
  observationTelemetryFields,
  redacted,
  resolveWindowEdits,
  stopReasonForGuardCause,
} from './memory-reviewer.ts'
import type { MemoryInference } from './memory-reviewer.ts'
import {
  InvalidMemoryReply,
  MemoryGuardVerificationUnavailable,
  MemoryModelUnavailable,
  MemoryPreempted,
} from './memory-unlearn-guard.ts'

const prompt = [
  'Orient: inspect both memory buckets, sessions, pressureBuckets and the absolute date. Default to {"operations":[]}.',
  'Gather Cross-Session Signal: add an implicit workflow habit to user ONLY when the same recurring habit or pattern is independently supported by human messages across at least 2 distinct sessionIds in sessions. Unrelated topics in different sessions do not count. Single-session review already ran—never re-extract single-session facts, quotations, drafts, hypotheticals, routine specs, or one-off tasks/errands.',
  'Consolidate: merge genuine duplicate active facts atomically. When new human evidence confirms an existing active fact unchanged, use reinforce with its single target handle and sourceMessageIds rather than duplicating it. Resolve updates from newer dated human evidence (message date records when the statement was made) conservatively: (1) on a clear durable contradiction, replace with the clean current fact; (2) on an explicit new constraint limiting applicability (such as a stated health, mobility, schedule, or circumstance limit on an earlier routine or habit), replace to preserve the underlying fact or preference while clearly qualifying its current applicability using only stated evidence—never fabricate unstated details; (3) on circumstantial, temporary, or ambiguous remarks, preserve existing memories verbatim untouched. Only convert relative dates to absolute dates when a durable milestone, dated event, or deadline actually needs anchoring—never stamp today’s date onto timeless profiles, preferences, or transient events.',
  `Prune: preserve all existing active memories verbatim by default. Retire an item ONLY if it has an explicit past expiry/end date strictly before date. When a bucket is listed in pressureBuckets (>=${Math.round(memoryPressureRatio * 100)}% full), shorten verbose items OR—when pressureBuckets includes "memory"—demote lower-urgency historical ongoing_fact items to archival via {"op":"replace","bucket":"memory","targets":["mN"],"content":"...","tier":"archival"} (NEVER demote user-bucket items, preferences, response style, explicit user saves, or active blockers/obligations/private waiting). If new human evidence revives an item shown under [archival ...], promote it back to Core via {"op":"replace","bucket":"memory","targets":["mN"],"content":"...","tier":"core"}. Never forget. Never restore a fact the user asked to forget.`,
  editFormat,
  observationEditFormat,
  'In Dream, forget is forbidden; you may propose, corroborate, or promote provisionalObservations across sessions.',
].join(' ')

export type RunDreamOptions = {
  onCommitted?: (stats: { applied: number; watermarksAdvanced: number }) => void
}

export async function runDream(
  db: ReturnType<typeof openDatabase>,
  deps: MemoryInference,
  options?: RunDreamOptions,
) {
  const emitOnce = createEmitOnce(deps.memoryPipelineObserver)
  const snapshot = claimDream(db, deps.now(), deps.semanticTimeZone)
  if (!snapshot) {
    emitOnce({
      stage: 'memory_dream',
      outcome: 'deferred',
      reason: 'claim_deferred',
      timestampMs: deps.now(),
    })
    return 'deferred' as const
  }
  const buffer = createAttemptTelemetryBuffer()
  let resolvedOps = 0
  try {
    const activeGroups = snapshot.groups.filter(g => g.messages.length > 0)
    const pressureBuckets = (['user', 'memory'] as const).filter(bucket => {
      const budget = snapshot.memory.budgets?.[bucket]
      return Boolean(budget && budget.usedBytes >= budget.limitBytes * memoryPressureRatio)
    })
    const semanticDate = formatSemanticCalendarDate((deps.semanticNow ?? deps.now)(), deps.semanticTimeZone)
    let clippedCount = 0
    const input = redacted(deps, (redact) => {
      clippedCount = 0
      const neonObs = formatObservationsForNeon(snapshot.provisionalObservations ?? [], redact, deps.semanticTimeZone)
      return {
        date: semanticDate,
        sessionCount: activeGroups.length,
        pressureBuckets,
        snapshot: redact(tieredMemorySnapshot(
          snapshot.memory.items,
          snapshot.memory.budgets,
          { showEmptyArchival: pressureBuckets.includes('memory') },
        )),
        sessions: activeGroups.map(g => ({
          sessionId: g.session,
          kind: g.title === null ? 'primary' : 'thread',
          title: redact(g.title ?? ''),
          cwd: redact(g.cwd ?? ''),
          messages: g.messages.map((m) => {
            const redactedHuman = redact(m.human)
            const clippedHuman = limitBytesHeadTail(redactedHuman, maxDreamHumanBytes, 0.5)
            if (clippedHuman !== redactedHuman) clippedCount++
            return { id: m.id, date: m.date, human: clippedHuman }
          }),
        })),
        ...(neonObs.length > 0 && { provisionalObservations: neonObs }),
      }
    })
    if (clippedCount > 0) recordClippedHumanMessages(buffer, clippedCount)
    const { operations, observations } = await memoryInference(
      deps,
      'neon',
      prompt,
      input,
      dreamReply,
      undefined,
      'memory_dream',
      { timeoutMs: defaultBackgroundNeonTimeoutMs },
    )
    const validIds = new Set(activeGroups.flatMap(g => g.messages.map(m => m.id)))
    const messageSessionById = new Map<string, string>()
    for (const g of activeGroups) {
      for (const m of g.messages) messageSessionById.set(m.id, g.session)
    }
    const visibleObservations = snapshot.provisionalObservations ?? []
    const resolved = resolveWindowEdits(operations, snapshot.memory.items, validIds, buffer, {
      preserveRawSources: true,
      allowArchivalDemotion: pressureBuckets.includes('memory'),
    })
    const resolvedObs = redacted(deps, redact => resolveObservationOps(observations, {
      origin: 'dream',
      visibleObservations,
      activeItems: snapshot.memory.items,
      validMessageIds: validIds,
      messageSessionById,
      redact,
      telemetry: buffer,
    }))
    resolvedOps = resolved.length + resolvedObs.promoteMemoryEdits.length + resolvedObs.observationOps.length
    const { guardedEdits, guardedObsOps } = await guardMemoryAndObservationOps(db, {
      edits: resolved,
      observationOps: resolvedObs.observationOps,
      promoteMemoryEdits: resolvedObs.promoteMemoryEdits,
      visibleObservations,
      snapshotForgetRevision: snapshot.forgetRevision,
      deps,
      telemetry: buffer,
    })
    const result = redacted(deps, redact => commitDream(db, snapshot, guardedEdits, deps.now(), redact, buffer, {
      observationOps: guardedObsOps,
      promoteSnapshots: resolvedObs.promoteSnapshots,
      semanticTimeZone: deps.semanticTimeZone,
    }))
    if (typeof result === 'number') {
      options?.onCommitted?.({ applied: result, watermarksAdvanced: buffer.watermarksAdvanced })
      emitOnce({
        stage: 'memory_dream',
        outcome: 'committed',
        appliedCount: result,
        ...(typeof buffer.memoriesReinforced === 'number' && buffer.memoriesReinforced > 0
          ? { memoriesReinforced: buffer.memoriesReinforced }
          : {}),
        ...observationTelemetryFields(buffer),
        watermarksAdvanced: buffer.watermarksAdvanced,
        ...(typeof buffer.clippedHumanMessages === 'number' && buffer.clippedHumanMessages > 0
          ? { clippedHumanMessages: buffer.clippedHumanMessages }
          : {}),
        drops: compactDrops(buffer.drops),
        timestampMs: deps.now(),
      })
    } else {
      emitOnce({
        stage: 'memory_dream',
        outcome: result,
        timestampMs: deps.now(),
      })
    }
    return result
  } catch (error) {
    if (error instanceof MemoryGuardVerificationUnavailable) {
      recordTelemetryDrop(buffer, 'guard_verification_unavailable', Math.max(1, resolvedOps))
      emitOnce({
        stage: 'memory_dream',
        outcome: 'deferred',
        reason: 'verification_deferred',
        stopReason: stopReasonForGuardCause(error.causeKind),
        drops: compactDrops(buffer.drops),
        timestampMs: deps.now(),
      })
      throw error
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
    emitOnce({
      stage: 'memory_dream',
      outcome,
      reason,
      timestampMs: deps.now(),
    })
    throw error
  } finally {
    releaseDream(db, snapshot.token)
  }
}
