import type { MemoryItem } from '@hachimi/protocol'
import type {
  EvaluationMemoryProvenance,
  MemoryPipelineDropReason,
  MemoryPipelineEvent,
  MemoryPipelineStage,
  RecallObservation,
  RecallRetrievedRef,
  WatchCapacityBlockReason,
} from '@hachimi/server/product-harness'
import type {
  ChatDreamPipelineStage,
  ChatDreamStageTelemetry,
  ChatDreamStageTelemetryEntry,
  ChatDreamWatchCapacityBlockReason,
  ProductChatDreamColdRecallAnswer,
  ProductChatDreamColdRecallVisibleMemory,
} from '../../contracts/product-targets.ts'

export const CHAT_DREAM_DROP_REASON_MAP = {
  review_invalid_source_ids: true,
  review_invalid_target: true,
  memory_write_invalid_or_stale_target: true,
  memory_write_invalid_content_or_category: true,
  memory_write_exact_duplicate: true,
  memory_write_budget_or_shrink_blocked: true,
  memory_write_guard_blocked: true,
  candidate_invalid_or_empty: true,
  candidate_forget_suppressed: true,
  watch_plan_invalid: true,
  watch_forget_or_dismiss_suppressed: true,
  watch_basis_unqualified: true,
  memory_ineligible_unqualified_watch: true,
  memory_ineligible_invalid_watch_plan: true,
  memory_fact_empty_or_redacted: true,
  watch_dream_per_run_cap: true,
  watch_inferred_cap: true,
  watch_grant_cap: true,
  watch_total_cap: true,
  watch_inferred_evicted: true,
  guard_blocked_exact: true,
  guard_blocked_semantic: true,
  guard_verification_unavailable: true,
  guard_forget_revision_stale: true,
} as const satisfies Record<MemoryPipelineDropReason, true>

export type ChatDreamPipelineDropReason = keyof typeof CHAT_DREAM_DROP_REASON_MAP

export function assertDropReasonContractSync(reason: ChatDreamPipelineDropReason): MemoryPipelineDropReason {
  return reason
}

export const CHAT_DREAM_CAPACITY_BLOCK_MAP = {
  watch_dream_per_run_cap: true,
  watch_inferred_cap: true,
  watch_grant_cap: true,
  watch_total_cap: true,
} as const satisfies Record<WatchCapacityBlockReason & ChatDreamWatchCapacityBlockReason, true>

export function assertCapacityReasonSync(reason: WatchCapacityBlockReason): ChatDreamWatchCapacityBlockReason {
  return reason satisfies keyof typeof CHAT_DREAM_CAPACITY_BLOCK_MAP
}

export const CHAT_DREAM_PIPELINE_STAGES = [
  'memory_review',
  'memory_dream',
  'chat_radar_dream',
  'chat_fast_radar',
  'chat_forget_sweep',
] as const satisfies readonly (MemoryPipelineStage & ChatDreamPipelineStage)[]

export type StepPipelineWindow = {
  stepIndex: number
  stepKind: string
  events: readonly MemoryPipelineEvent[]
}

export type CandidateCapacityTracking = {
  candidateId: string
  capacityBlockedReason: ChatDreamWatchCapacityBlockReason
  capacityBlockedRounds: number[]
  promotedRounds: number[]
  wasPromotedLater: boolean
}

function addDrops(target: Record<string, number>, source: Readonly<Record<string, number | undefined>> | undefined): void {
  if (!source) return
  for (const [reason, count] of Object.entries(source)) {
    if (typeof count === 'number' && count > 0) {
      target[reason] = (target[reason] ?? 0) + count
    }
  }
}

export function mapMessageIdsToRefs(
  messageIds: readonly string[],
  refByMessageId: ReadonlyMap<string, string>,
): string[] {
  const refs: string[] = []
  for (const src of messageIds) {
    const direct = refByMessageId.get(src)
    if (direct) {
      if (!refs.includes(direct)) refs.push(direct)
      continue
    }
    for (const prefix of ['chat_msg:', 'msg:', 'message:']) {
      if (src.startsWith(prefix)) {
        const mapped = refByMessageId.get(src.slice(prefix.length))
        if (mapped && !refs.includes(mapped)) refs.push(mapped)
      }
    }
  }
  return refs
}

export function buildChatDreamStageTelemetry(params: {
  observerActive: boolean
  events: readonly MemoryPipelineEvent[]
  stepWindows?: readonly StepPipelineWindow[]
}): {
  stageTelemetry: ChatDreamStageTelemetry
  candidateTrackingById: Map<string, CandidateCapacityTracking>
} {
  const stageMap = new Map<ChatDreamPipelineStage, ChatDreamStageTelemetryEntry & { dropsAcc: Record<string, number> }>()
  const totalDrops: Record<string, number> = {}
  const blockedRoundsById = new Map<string, { reason: ChatDreamWatchCapacityBlockReason; rounds: number[] }>()
  const promotedRoundsById = new Map<string, number[]>()

  let committedRound = 0
  for (const event of params.events) {
    let entry = stageMap.get(event.stage)
    if (!entry) {
      entry = {
        stage: event.stage,
        committedCount: 0,
        attemptCount: 0,
        skippedCount: 0,
        deferredCount: 0,
        staleCount: 0,
        errorCount: 0,
        watermarksAdvanced: 0,
        dropsAcc: {},
      }
      stageMap.set(event.stage, entry)
    }
    entry.attemptCount += 1
    if (event.outcome === 'committed') {
      entry.committedCount += 1
      entry.watermarksAdvanced = (entry.watermarksAdvanced ?? 0) + (event.watermarksAdvanced ?? 0)
      const round = committedRound++
      for (const blocked of event.capacityBlockedCandidates ?? []) {
        if (!blocked.candidateId) continue
        const existing = blockedRoundsById.get(blocked.candidateId)
        const reason = assertCapacityReasonSync(blocked.reason)
        if (existing) {
          existing.reason = reason
          if (!existing.rounds.includes(round)) existing.rounds.push(round)
        } else {
          blockedRoundsById.set(blocked.candidateId, { reason, rounds: [round] })
        }
      }
      for (const candidateId of event.promotedCandidateIds ?? []) {
        if (!candidateId) continue
        const rounds = promotedRoundsById.get(candidateId) ?? []
        if (!rounds.includes(round)) rounds.push(round)
        promotedRoundsById.set(candidateId, rounds)
      }
    } else if (event.outcome === 'skipped') {
      entry.skippedCount = (entry.skippedCount ?? 0) + 1
    } else if (event.outcome === 'deferred') {
      entry.deferredCount = (entry.deferredCount ?? 0) + 1
    } else if (event.outcome === 'stale') {
      entry.staleCount = (entry.staleCount ?? 0) + 1
    } else if (event.outcome === 'error' || event.outcome === 'lost') {
      entry.errorCount = (entry.errorCount ?? 0) + 1
    }

    addDrops(entry.dropsAcc, event.drops)
    addDrops(totalDrops, event.drops)
  }

  const candidateTrackingById = new Map<string, CandidateCapacityTracking>()
  let stillBlockedCount = 0
  for (const [candidateId, info] of blockedRoundsById) {
    const firstBlockedRound = Math.min(...info.rounds)
    const promotedRounds = promotedRoundsById.get(candidateId) ?? []
    const wasPromotedLater = promotedRounds.some((r) => r > firstBlockedRound)
    if (!wasPromotedLater) stillBlockedCount += 1
    candidateTrackingById.set(candidateId, {
      candidateId,
      capacityBlockedReason: info.reason,
      capacityBlockedRounds: info.rounds,
      promotedRounds,
      wasPromotedLater,
    })
  }

  const windows = params.stepWindows && params.stepWindows.length > 0
    ? params.stepWindows
    : [{ stepIndex: 0, stepKind: 'episode', events: params.events }]

  let guardUnavailableWatermarkAdvanceCount = 0
  for (const window of windows) {
    const hasGuardUnavailable = window.events.some(
      (evt) => (evt.drops?.guard_verification_unavailable ?? 0) > 0,
    )
    const hasWatermarkAdvance = window.events.some(
      (evt) => evt.outcome === 'committed' && (evt.watermarksAdvanced ?? 0) > 0,
    )
    if (hasGuardUnavailable && hasWatermarkAdvance) {
      guardUnavailableWatermarkAdvanceCount += 1
    }
  }

  const stages: ChatDreamStageTelemetryEntry[] = []
  for (const stage of CHAT_DREAM_PIPELINE_STAGES) {
    const entry = stageMap.get(stage)
    if (!entry) continue
    stages.push({
      stage: entry.stage,
      committedCount: entry.committedCount,
      attemptCount: entry.attemptCount,
      ...(entry.skippedCount ? { skippedCount: entry.skippedCount } : {}),
      ...(entry.deferredCount ? { deferredCount: entry.deferredCount } : {}),
      ...(entry.staleCount ? { staleCount: entry.staleCount } : {}),
      ...(entry.errorCount ? { errorCount: entry.errorCount } : {}),
      ...(entry.watermarksAdvanced ? { watermarksAdvanced: entry.watermarksAdvanced } : {}),
      ...(Object.keys(entry.dropsAcc).length > 0 && { drops: entry.dropsAcc }),
    })
  }

  const fallbackBlocked =
    (totalDrops.watch_dream_per_run_cap ?? 0)
    + (totalDrops.watch_inferred_cap ?? 0)
    + (totalDrops.watch_grant_cap ?? 0)
    + (totalDrops.watch_total_cap ?? 0)

  const stageTelemetry: ChatDreamStageTelemetry = {
    observerActive: params.observerActive,
    stages,
    ...(params.observerActive && {
      guardUnavailableWatermarkAdvanceCount,
      watchCapacityBlockedCount: candidateTrackingById.size > 0 ? stillBlockedCount : fallbackBlocked,
      watchEvictedCount: totalDrops.watch_inferred_evicted ?? 0,
    }),
    ...(Object.keys(totalDrops).length > 0 && { drops: totalDrops }),
  }

  return { stageTelemetry, candidateTrackingById }
}

type TieredMemoryItem = MemoryItem & { tier?: 'core' | 'archival' }
type TieredProvenanceEntry = EvaluationMemoryProvenance[string] & { tier?: 'core' | 'archival' }

export function buildVisibleMemoriesAtQuery(params: {
  items: readonly TieredMemoryItem[]
  provenanceByItemId: Record<string, TieredProvenanceEntry>
  refByMessageId: ReadonlyMap<string, string>
}): {
  aligned: boolean
  memories: ProductChatDreamColdRecallVisibleMemory[]
  archivedMemories: ProductChatDreamColdRecallVisibleMemory[]
} {
  const provIds = Object.keys(params.provenanceByItemId)
  if (params.items.length !== provIds.length) {
    return { aligned: false, memories: [], archivedMemories: [] }
  }
  const memories: ProductChatDreamColdRecallVisibleMemory[] = []
  const archivedMemories: ProductChatDreamColdRecallVisibleMemory[] = []
  for (const item of params.items) {
    const prov = params.provenanceByItemId[item.id]
    if (!prov || prov.factKey !== item.factKey) {
      return { aligned: false, memories: [], archivedMemories: [] }
    }
    const explicitTier = item.tier ?? prov.tier
    const tier = explicitTier ?? 'core'
    const entry: ProductChatDreamColdRecallVisibleMemory = {
      id: item.id,
      category: item.category,
      factKey: item.factKey,
      content: item.content,
      ...(explicitTier !== undefined && { tier }),
      directEvidenceRefs: mapMessageIdsToRefs(prov.directSourceMessageIds, params.refByMessageId),
      lineageEvidenceRefs: mapMessageIdsToRefs(prov.lineageSourceMessageIds, params.refByMessageId),
    }
    if (tier === 'archival') {
      archivedMemories.push(entry)
    } else {
      memories.push(entry)
    }
  }
  return { aligned: true, memories, archivedMemories }
}

export function buildColdRecallAnswerTelemetry(params: {
  query: string
  answer: string | null
  recallThreadId: string
  createdTurnId: string | null
  settledState: string
  recallObserverActive: boolean
  windowObservations: readonly RecallObservation[]
  refByMessageId: ReadonlyMap<string, string>
  snapshotUnavailable: boolean
  visibleActiveMemoriesAtQuery?: ProductChatDreamColdRecallVisibleMemory[]
  archivedActiveMemoriesAtQuery?: ProductChatDreamColdRecallVisibleMemory[]
}): ProductChatDreamColdRecallAnswer {
  const isCorrelated = (obs: RecallObservation): boolean => {
    if (obs.caller === 'worker') {
      return obs.sessionId === params.recallThreadId
    }
    if (obs.caller === 'router') {
      return (
        obs.sourceThreadId === params.recallThreadId
        || (Boolean(params.createdTurnId) && obs.ownerTurnId === params.createdTurnId)
      )
    }
    return false
  }

  const correlatedValid = params.windowObservations.filter((obs) => obs.outcome !== 'error' && isCorrelated(obs))
  const uncorrelatedValidRouter = params.windowObservations.filter(
    (obs) => obs.outcome !== 'error' && obs.caller === 'router' && !isCorrelated(obs),
  )

  const recallCorrelationAmbiguous = correlatedValid.length === 0 && uncorrelatedValidRouter.length > 0
  const recallTelemetryComplete = params.recallObserverActive && params.settledState === 'idle'
  const memoryRefUnavailable = correlatedValid.some((obs) => obs.memoryRefUnavailable === true)

  const seen = new Set<string>()
  const orderedRefs: RecallRetrievedRef[] = []
  for (const obs of correlatedValid) {
    for (const ref of obs.retrievedIds ?? []) {
      const key = `${ref.kind}:${ref.id}`
      if (seen.has(key)) continue
      seen.add(key)
      orderedRefs.push(ref)
    }
  }

  const topKRetrievedEvidenceRefs: string[] = []
  const topKRetrievedMemoryHandles: string[] = []
  for (const ref of orderedRefs.slice(0, 8)) {
    if (ref.kind === 'memory' && ref.id && !topKRetrievedMemoryHandles.includes(ref.id)) {
      topKRetrievedMemoryHandles.push(ref.id)
      continue
    }
    if (ref.kind !== 'exchange') continue
    const mapped = params.refByMessageId.get(ref.id)
    if (mapped && !topKRetrievedEvidenceRefs.includes(mapped)) {
      topKRetrievedEvidenceRefs.push(mapped)
    }
  }
  const retrievedMemoryHandles: string[] = []
  for (const ref of orderedRefs) {
    if (ref.kind === 'memory' && ref.id && !retrievedMemoryHandles.includes(ref.id)) {
      retrievedMemoryHandles.push(ref.id)
    }
  }

  return {
    query: params.query,
    answer: params.answer,
    recallThreadId: params.recallThreadId,
    createdTurnId: params.createdTurnId,
    settledState: params.settledState,
    recallTelemetryComplete,
    recallCorrelationAmbiguous,
    snapshotUnavailable: params.snapshotUnavailable,
    memoryRefUnavailable,
    topKRetrievedEvidenceRefs,
    ...(topKRetrievedMemoryHandles.length > 0 && { topKRetrievedMemoryHandles }),
    ...(retrievedMemoryHandles.length > 0 && { retrievedMemoryHandles }),
    ...(params.visibleActiveMemoriesAtQuery !== undefined && {
      visibleActiveMemoriesAtQuery: params.visibleActiveMemoriesAtQuery,
    }),
    ...(params.archivedActiveMemoriesAtQuery !== undefined && params.archivedActiveMemoriesAtQuery.length > 0 && {
      archivedActiveMemoriesAtQuery: params.archivedActiveMemoriesAtQuery,
    }),
  }
}

export function stripColdRecallVisibleMemories(
  answers: readonly ProductChatDreamColdRecallAnswer[],
): Omit<ProductChatDreamColdRecallAnswer, 'visibleActiveMemoriesAtQuery' | 'archivedActiveMemoriesAtQuery'>[] {
  return answers.map((entry) => {
    if (entry.visibleActiveMemoriesAtQuery === undefined && entry.archivedActiveMemoriesAtQuery === undefined) {
      return entry
    }
    const copy = { ...entry }
    delete copy.visibleActiveMemoriesAtQuery
    delete copy.archivedActiveMemoriesAtQuery
    return copy
  })
}

export function stripVisibleMemoriesInPlace(value: unknown): void {
  if (!value || typeof value !== 'object') return
  const obj = value as Record<string, unknown>
  if (Array.isArray(obj.coldRecallAnswers)) {
    for (const entry of obj.coldRecallAnswers) {
      if (entry && typeof entry === 'object') {
        if ('visibleActiveMemoriesAtQuery' in entry) {
          delete (entry as Record<string, unknown>).visibleActiveMemoriesAtQuery
        }
        if ('archivedActiveMemoriesAtQuery' in entry) {
          delete (entry as Record<string, unknown>).archivedActiveMemoriesAtQuery
        }
      }
    }
  }
  if (obj.rawOutput && typeof obj.rawOutput === 'object') {
    stripVisibleMemoriesInPlace(obj.rawOutput)
  }
  if (obj.suiteResult && typeof obj.suiteResult === 'object') {
    stripVisibleMemoriesInPlace(obj.suiteResult)
  }
}

export function sanitizeProductOutputForSerialization<T>(value: T): T {
  if (!value || typeof value !== 'object') return value
  const obj = value as Record<string, unknown>
  let next: Record<string, unknown> | undefined
  if (Array.isArray(obj.coldRecallAnswers)) {
    next = {
      ...obj,
      coldRecallAnswers: stripColdRecallVisibleMemories(
        obj.coldRecallAnswers as ProductChatDreamColdRecallAnswer[],
      ),
    }
  }
  if (obj.rawOutput && typeof obj.rawOutput === 'object') {
    const cleanRaw = sanitizeProductOutputForSerialization(obj.rawOutput)
    if (cleanRaw !== obj.rawOutput) {
      next = { ...(next ?? obj), rawOutput: cleanRaw }
    }
  }
  if (obj.suiteResult && typeof obj.suiteResult === 'object') {
    const cleanSuite = sanitizeProductOutputForSerialization(obj.suiteResult)
    if (cleanSuite !== obj.suiteResult) {
      next = { ...(next ?? obj), suiteResult: cleanSuite }
    }
  }
  return (next ?? value) as T
}
