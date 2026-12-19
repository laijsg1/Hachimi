export type MemoryPipelineDropReason =
  | 'review_invalid_source_ids'
  | 'review_invalid_target'
  | 'memory_write_invalid_or_stale_target'
  | 'memory_write_invalid_content_or_category'
  | 'memory_write_exact_duplicate'
  | 'memory_write_budget_or_shrink_blocked'
  | 'memory_write_guard_blocked'
  | 'candidate_invalid_or_empty'
  | 'candidate_forget_suppressed'
  | 'watch_plan_invalid'
  | 'watch_forget_or_dismiss_suppressed'
  | 'watch_basis_unqualified'
  | 'memory_ineligible_unqualified_watch'
  | 'memory_ineligible_invalid_watch_plan'
  | 'memory_fact_empty_or_redacted'
  | 'watch_dream_per_run_cap'
  | 'watch_inferred_cap'
  | 'watch_grant_cap'
  | 'watch_total_cap'
  | 'watch_inferred_evicted'
  | 'guard_blocked_exact'
  | 'guard_blocked_semantic'
  | 'guard_verification_unavailable'
  | 'guard_forget_revision_stale'

export type WatchCapacityBlockReason =
  | 'watch_dream_per_run_cap'
  | 'watch_inferred_cap'
  | 'watch_grant_cap'
  | 'watch_total_cap'

export type DropReasonCounts = Partial<Record<MemoryPipelineDropReason, number>>

export type MemoryPipelineStage =
  | 'memory_review'
  | 'memory_dream'
  | 'chat_radar_dream'
  | 'chat_fast_radar'
  | 'chat_forget_sweep'

export type MemoryPipelineOutcome =
  | 'committed'
  | 'skipped'
  | 'deferred'
  | 'stale'
  | 'retry'
  | 'lost'
  | 'error'

export type MemoryPipelineStopReason =
  | 'done'
  | 'preempted'
  | 'unavailable'
  | 'deferred'
  | 'shutdown'

export type MemoryPipelineEvent = {
  stage: MemoryPipelineStage
  outcome: MemoryPipelineOutcome
  timestampMs: number
  sessionId?: string
  reason?: string
  stopReason?: MemoryPipelineStopReason
  appliedCount?: number
  watchesCreated?: number
  watchesMerged?: number
  watchesResolved?: number
  inferredWatchesCreated?: number
  memoriesApplied?: number
  memoriesReinforced?: number
  radarReconciledOps?: number
  candidatesUpserted?: number
  observationsProposed?: number
  observationsCorroborated?: number
  observationsPromoted?: number
  watermarksAdvanced?: number
  clippedHumanMessages?: number
  drops?: DropReasonCounts
  capacityBlockedCandidates?: Array<{ candidateId: string; reason: WatchCapacityBlockReason }>
  promotedCandidateIds?: string[]
}

export type MemoryPipelineObserver = (event: MemoryPipelineEvent) => void

export type AttemptTelemetryBuffer = {
  drops: DropReasonCounts
  capacityBlockedCandidates: { candidateId: string; reason: WatchCapacityBlockReason }[]
  promotedCandidateIds: string[]
  watermarksAdvanced: number
  clippedHumanMessages?: number
  inferredWatchesCreated?: number
  memoriesReinforced?: number
  radarReconciledOps?: number
  observationsProposed?: number
  observationsCorroborated?: number
  observationsPromoted?: number
}

export function createAttemptTelemetryBuffer(): AttemptTelemetryBuffer {
  return {
    drops: {},
    capacityBlockedCandidates: [],
    promotedCandidateIds: [],
    watermarksAdvanced: 0,
    clippedHumanMessages: 0,
  }
}

export function recordDropToCounts(
  counts: DropReasonCounts,
  reason: MemoryPipelineDropReason,
  count = 1,
): void {
  if (!Number.isFinite(count) || count <= 0) return
  counts[reason] = (counts[reason] ?? 0) + count
}

export function recordTelemetryDrop(
  buffer: AttemptTelemetryBuffer | undefined,
  reason: MemoryPipelineDropReason,
  count = 1,
): void {
  if (!buffer) return
  recordDropToCounts(buffer.drops, reason, count)
}

export function mergeDropCounts(
  target: DropReasonCounts,
  source: Readonly<DropReasonCounts>,
): void {
  for (const [reason, count] of Object.entries(source)) {
    if (typeof count === 'number' && count > 0) {
      recordDropToCounts(target, reason as MemoryPipelineDropReason, count)
    }
  }
}

export function mergeAttemptTelemetryBuffer(
  target: AttemptTelemetryBuffer,
  source: AttemptTelemetryBuffer,
): void {
  mergeDropCounts(target.drops, source.drops)
  if (source.capacityBlockedCandidates.length > 0) {
    target.capacityBlockedCandidates.push(...source.capacityBlockedCandidates)
  }
  for (const candidateId of source.promotedCandidateIds) {
    if (!target.promotedCandidateIds.includes(candidateId)) {
      target.promotedCandidateIds.push(candidateId)
    }
  }
  target.watermarksAdvanced += source.watermarksAdvanced
  if (typeof source.clippedHumanMessages === 'number' && source.clippedHumanMessages > 0) {
    target.clippedHumanMessages = (target.clippedHumanMessages ?? 0) + source.clippedHumanMessages
  }
  if (typeof source.inferredWatchesCreated === 'number' && source.inferredWatchesCreated > 0) {
    target.inferredWatchesCreated = (target.inferredWatchesCreated ?? 0) + source.inferredWatchesCreated
  }
  if (typeof source.memoriesReinforced === 'number' && source.memoriesReinforced > 0) {
    target.memoriesReinforced = (target.memoriesReinforced ?? 0) + source.memoriesReinforced
  }
  if (typeof source.radarReconciledOps === 'number' && source.radarReconciledOps > 0) {
    target.radarReconciledOps = (target.radarReconciledOps ?? 0) + source.radarReconciledOps
  }
  if (typeof source.observationsProposed === 'number' && source.observationsProposed > 0) {
    target.observationsProposed = (target.observationsProposed ?? 0) + source.observationsProposed
  }
  if (typeof source.observationsCorroborated === 'number' && source.observationsCorroborated > 0) {
    target.observationsCorroborated = (target.observationsCorroborated ?? 0) + source.observationsCorroborated
  }
  if (typeof source.observationsPromoted === 'number' && source.observationsPromoted > 0) {
    target.observationsPromoted = (target.observationsPromoted ?? 0) + source.observationsPromoted
  }
}

export function recordMemoriesReinforced(
  buffer: AttemptTelemetryBuffer | undefined,
  count = 1,
): void {
  if (!buffer || !Number.isFinite(count) || count <= 0) return
  buffer.memoriesReinforced = (buffer.memoriesReinforced ?? 0) + count
}

export function recordRadarReconciledOps(
  buffer: AttemptTelemetryBuffer | undefined,
  count = 1,
): void {
  if (!buffer || !Number.isFinite(count) || count <= 0) return
  buffer.radarReconciledOps = (buffer.radarReconciledOps ?? 0) + count
}

export function recordObservationsProposed(
  buffer: AttemptTelemetryBuffer | undefined,
  count = 1,
): void {
  if (!buffer || !Number.isFinite(count) || count <= 0) return
  buffer.observationsProposed = (buffer.observationsProposed ?? 0) + count
}

export function recordObservationsCorroborated(
  buffer: AttemptTelemetryBuffer | undefined,
  count = 1,
): void {
  if (!buffer || !Number.isFinite(count) || count <= 0) return
  buffer.observationsCorroborated = (buffer.observationsCorroborated ?? 0) + count
}

export function recordObservationsPromoted(
  buffer: AttemptTelemetryBuffer | undefined,
  count = 1,
): void {
  if (!buffer || !Number.isFinite(count) || count <= 0) return
  buffer.observationsPromoted = (buffer.observationsPromoted ?? 0) + count
}

export function recordClippedHumanMessages(
  buffer: AttemptTelemetryBuffer | undefined,
  count = 1,
): void {
  if (!buffer || !Number.isFinite(count) || count <= 0) return
  buffer.clippedHumanMessages = (buffer.clippedHumanMessages ?? 0) + count
}

export function recordCapacityBlocked(
  buffer: AttemptTelemetryBuffer | undefined,
  candidateId: string,
  reason: WatchCapacityBlockReason,
): void {
  if (!buffer || !candidateId) return
  buffer.capacityBlockedCandidates.push({ candidateId, reason })
}

export function recordPromotedCandidate(
  buffer: AttemptTelemetryBuffer | undefined,
  candidateId: string,
): void {
  if (!buffer || !candidateId) return
  if (!buffer.promotedCandidateIds.includes(candidateId)) {
    buffer.promotedCandidateIds.push(candidateId)
  }
}

export function compactDrops(drops: Readonly<DropReasonCounts>): DropReasonCounts | undefined {
  const out: DropReasonCounts = {}
  let hasAny = false
  for (const [reason, count] of Object.entries(drops)) {
    if (typeof count === 'number' && count > 0) {
      out[reason as MemoryPipelineDropReason] = count
      hasAny = true
    }
  }
  return hasAny ? out : undefined
}

export function dropHandler(
  buffer: AttemptTelemetryBuffer | undefined,
): ((reason: MemoryPipelineDropReason, count?: number) => void) | undefined {
  if (!buffer) return undefined
  return (reason, count) => recordTelemetryDrop(buffer, reason, count)
}

export function observeMemoryPipeline(
  observer: MemoryPipelineObserver | undefined,
  event: MemoryPipelineEvent,
): void {
  try {
    observer?.(event)
  } catch {
    // Telemetry must never disrupt memory pipeline execution.
  }
}

export type MemoryGuardUnavailableCause =
  | 'vault_locked'
  | 'guard_unreadable'
  | 'guard_model_unavailable'
  | 'guard_preempted'
  | 'guard_invalid_reply'

export class MemoryGuardVerificationUnavailable extends Error {
  readonly causeKind: MemoryGuardUnavailableCause

  constructor(
    causeKind: MemoryGuardUnavailableCause,
    message = `memory_guard_verification_unavailable:${causeKind}`,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'MemoryGuardVerificationUnavailable'
    this.causeKind = causeKind
  }
}

export function isEffectiveRedactedGuardText(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  const meaningful = trimmed.replace(/\[已隐藏\]/gu, '').replace(/[\p{P}\p{S}\s]+/gu, '')
  return meaningful.length > 0
}

export function createEmitOnce(observer: MemoryPipelineObserver | undefined) {
  let emitted = false
  return (event: MemoryPipelineEvent): boolean => {
    if (emitted) return false
    emitted = true
    observeMemoryPipeline(observer, event)
    return true
  }
}
