import type { MemoryState, MessageV2, TurnV2 } from '@hachimi/protocol'
import type { FailureDiagnosticEvent } from '@hachimi/server/product-harness'
import { WHOLE_WEEK_MS } from '../../../../apps/server/src/services/conversation-import.ts'
import type {
  ConversationImportRecord,
  MemoryConsolidationStatus,
} from '../../../../apps/server/src/services/conversation-import.ts'
import { normalizeFailureCause } from './attempt-ledger.ts'
import {
  buildReplayUnitIdMap,
  extractCanonicalUnitId,
  extractOpaqueReplayId,
  joinReplayResultsToUnits,
  resolveCollisionFreeOpaqueIds,
} from './id-map.ts'
import type { JoinableBenchmarkUnit, ReplayJoinResult, ReplayUnitIdMap } from './id-map.ts'
import { LocalHttpRequestError, localJsonHttpRequest } from './local-http.ts'
import type {
  AgentReplayInput,
  AnchorPolicy,
  BenchmarkProbeQuery,
  ConsolidationMode,
  ConsolidationRoundLog,
  ConsolidationRunReport,
  CumulativeConsolidationWork,
  DateShiftMode,
  L1BudgetOccupancy,
  ProbeExecutionResult,
  ProbeReplySource,
  PublicMemoryBenchmark,
  PublicMemoryRetryPolicy,
  RecallContextObservation,
  RecallContextSummary,
  StructuredFailureCause,
  TimestampSynthesisPolicy,
  UnitExecutionStatus,
  UnitTemporalMetadata,
} from './types.ts'
import { DEFAULT_PUBLIC_MEMORY_RETRY_POLICY } from './types.ts'

export {
  buildReplayUnitIdMap,
  extractCanonicalUnitId,
  extractOpaqueReplayId,
  joinReplayResultsToUnits,
  LocalHttpRequestError,
  localJsonHttpRequest,
  resolveCollisionFreeOpaqueIds,
}
export type { JoinableBenchmarkUnit, ReplayJoinResult, ReplayUnitIdMap }

const COMBINED_L1_BUDGET_BYTES = 11 * 1024
const DEFAULT_USER_BUCKET_LIMIT = 3584
const DEFAULT_MEMORY_BUCKET_LIMIT = 7168
const UTC_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

export const DEFAULT_SEMANTIC_TIME_ZONE = 'UTC'

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/**
 * Formats a UTC millisecond timestamp into the exact upstream date string used by the benchmark:
 * - LongMemEval: `YYYY/MM/DD (Dow) HH:MM` (e.g. `2023/05/30 (Tue) 23:40`)
 * - STALE: `YYYY-MM-DD HH:MM` (e.g. `2020-04-24 18:15`)
 * - PersonaMem-v2: `YYYY-MM-DD` (only if an explicit date is supplied)
 */
export function formatBenchmarkDate(timestampMs: number, benchmark: PublicMemoryBenchmark): string {
  const d = new Date(timestampMs)
  const yyyy = String(d.getUTCFullYear()).padStart(4, '0')
  const mm = pad2(d.getUTCMonth() + 1)
  const dd = pad2(d.getUTCDate())
  const hh = pad2(d.getUTCHours())
  const min = pad2(d.getUTCMinutes())
  if (benchmark === 'longmemeval-s') {
    const dow = UTC_WEEKDAYS[d.getUTCDay()]!
    return `${yyyy}/${mm}/${dd} (${dow}) ${hh}:${min}`
  }
  if (benchmark === 'stale') {
    return `${yyyy}-${mm}-${dd} ${hh}:${min}`
  }
  return `${yyyy}-${mm}-${dd}`
}

/**
 * Injects explicit `Current Date` into benchmark probe queries matching upstream LongMemEval and
 * STALE protocols while keeping PersonaMem-v2 (dateless) queries untouched.
 */
export function formatProbePrompt(
  probe: Pick<BenchmarkProbeQuery, 'queryText'>,
  benchmark: PublicMemoryBenchmark,
  effectiveQuestionDateMs: number | null,
): { sentPromptText: string; effectiveQuestionDateText: string | null } {
  if (effectiveQuestionDateMs === null || !Number.isFinite(effectiveQuestionDateMs)) {
    return { sentPromptText: probe.queryText, effectiveQuestionDateText: null }
  }
  const effectiveQuestionDateText = formatBenchmarkDate(effectiveQuestionDateMs, benchmark)
  if (benchmark === 'longmemeval-s') {
    return {
      sentPromptText: `Current Date: ${effectiveQuestionDateText}\nQuestion: ${probe.queryText}`,
      effectiveQuestionDateText,
    }
  }
  return {
    sentPromptText: `Current Date: ${effectiveQuestionDateText}\n${probe.queryText}`,
    effectiveQuestionDateText,
  }
}

/**
 * Resolves a probe's effective question timestamp strictly from the frozen unit import timeline
 * (`offsetMs` / `shiftedAnchorTimestampMs`) so consolidation or multi-probe wall-clock drift never
 * skews the anchor date across probes in the same unit.
 */
export function resolveEffectiveProbeDateMs(
  probe: Pick<BenchmarkProbeQuery, 'questionDateMs'>,
  input: Pick<AgentReplayInput, 'anchorTimestampMs'>,
  imported: Pick<ConversationImportRecord, 'offsetMs' | 'shiftedAnchorTimestampMs'>,
): number | null {
  const rawDate = probe.questionDateMs ?? input.anchorTimestampMs
  if (rawDate === undefined || !Number.isFinite(rawDate)) return null
  if (input.anchorTimestampMs !== undefined && rawDate === input.anchorTimestampMs && imported.shiftedAnchorTimestampMs !== null) {
    return imported.shiftedAnchorTimestampMs
  }
  return Math.trunc(rawDate) + imported.offsetMs
}

/**
 * Resolves the benchmark semantic clock timestamp (`semanticNow`) for a unit.
 * Uses the unit's effective anchor (`questionTimestampMs` for LongMemEval, explicit or
 * `last + 1h` for STALE), or `shiftedMaxTimestampMs + 1h` for dateless PersonaMem histories.
 * Operational Gateway time (`Date.now()`) is NEVER frozen.
 */
export function resolveUnitSemanticNowMs(
  input: Pick<AgentReplayInput, 'anchorTimestampMs'>,
  imported: Pick<ConversationImportRecord, 'shiftedAnchorTimestampMs' | 'shiftedMaxTimestampMs'>,
  referenceNowMs: number,
): number {
  if (imported.shiftedAnchorTimestampMs !== null && Number.isFinite(imported.shiftedAnchorTimestampMs)) {
    return imported.shiftedAnchorTimestampMs
  }
  if (input.anchorTimestampMs !== undefined && Number.isFinite(input.anchorTimestampMs)) {
    return Math.trunc(input.anchorTimestampMs)
  }
  if (imported.shiftedMaxTimestampMs !== null && Number.isFinite(imported.shiftedMaxTimestampMs)) {
    return imported.shiftedMaxTimestampMs + 3_600_000
  }
  return Math.trunc(referenceNowMs)
}

export type CollectedProbeReply = {
  responseText: string
  source: Exclude<ProbeReplySource, 'custom'>
  capturedMessageCount: number
  hasWorkerResult: boolean
  hasSubsessionReply: boolean
}

/**
 * Reliably captures the final assistant response for a probe query across direct Router replies,
 * dispatched Worker (`worker_result`) replies, subsession thread replies, and (for diagnostics only;
 * NEVER permitted to pass as a valid final answer!) receipt fallback.
 */
export function collectProbeReply(params: {
  primaryMessages: readonly Pick<MessageV2, 'id' | 'seq' | 'role' | 'kind' | 'text' | 'ambientAlert'>[]
  subsessionMessages?: readonly Pick<MessageV2, 'id' | 'seq' | 'role' | 'kind' | 'text'>[]
  allowReceiptFallback?: boolean
}): CollectedProbeReply {
  const primaryNonAmbient = params.primaryMessages.filter((m) => !m.ambientAlert)
  const primarySubstantive = primaryNonAmbient.filter(
    (m) => m.role === 'assistant' && m.kind !== 'receipt' && m.text.trim().length > 0,
  )
  const primaryReceipts = primaryNonAmbient.filter(
    (m) => m.role === 'assistant' && m.kind === 'receipt' && m.text.trim().length > 0,
  )
  const subsessionSubstantive = (params.subsessionMessages ?? []).filter(
    (m) => m.role === 'assistant' && m.kind !== 'receipt' && m.text.trim().length > 0,
  )

  if (primarySubstantive.length > 0) {
    const parts = primarySubstantive.map((m) => m.text.trim())
    const combinedPrimary = parts.join('\n\n')
    for (const sub of subsessionSubstantive) {
      const subText = sub.text.trim()
      if (subText && !combinedPrimary.includes(subText)) {
        parts.push(subText)
      }
    }
    const hasWorkerResult = primarySubstantive.some((m) => m.kind === 'worker_result')
    return {
      responseText: parts.join('\n\n'),
      source: hasWorkerResult ? 'worker_result' : 'primary_assistant',
      capturedMessageCount: parts.length,
      hasWorkerResult,
      hasSubsessionReply: subsessionSubstantive.length > 0,
    }
  }

  if (subsessionSubstantive.length > 0) {
    const parts = subsessionSubstantive.map((m) => m.text.trim())
    return {
      responseText: parts.join('\n\n'),
      source: 'subsession_assistant',
      capturedMessageCount: parts.length,
      hasWorkerResult: false,
      hasSubsessionReply: true,
    }
  }

  if (params.allowReceiptFallback !== false && primaryReceipts.length > 0) {
    const parts = primaryReceipts.map((m) => m.text.trim())
    return {
      responseText: parts.join('\n\n'),
      source: 'receipt_fallback',
      capturedMessageCount: parts.length,
      hasWorkerResult: false,
      hasSubsessionReply: false,
    }
  }

  return {
    responseText: '',
    source: 'empty',
    capturedMessageCount: 0,
    hasWorkerResult: false,
    hasSubsessionReply: false,
  }
}

export type ProbeSettlementOutcome = {
  settledState: ProbeExecutionResult['settledState']
  valid: boolean
  invalidReason: string | null
  failureCause: StructuredFailureCause | null
}

/**
 * Strict fail-closed settlement validator for probe execution (Stage A3):
 * - A failed or non-terminal turn is ALWAYS `invalid`, even if partial text was emitted.
 * - `waitState !== 'idle'` is ALWAYS `invalid`, even if partial text was emitted.
 * - `receipt_fallback` is ALWAYS `invalid` — an opening receipt MUST NEVER pass as a valid final answer.
 * - `empty` response is ALWAYS `invalid`.
 */
export function evaluateProbeSettlement(params: {
  waitState: ProbeExecutionResult['settledState']
  probeTurns: readonly Pick<TurnV2, 'id' | 'executionStatus' | 'reason'>[]
  collected: Pick<CollectedProbeReply, 'responseText' | 'source'>
  hasNewPendingStartThread?: boolean
  routerFailureCause?: StructuredFailureCause | null
}): ProbeSettlementOutcome {
  const failedTurn = params.probeTurns.find(
    (t) =>
      t.executionStatus === 'failed'
      || t.executionStatus === 'interrupted'
      || t.executionStatus === 'interrupted_unknown'
      || t.executionStatus === 'cancelled',
  )
  const nonTerminalTurn = params.probeTurns.find((t) => t.executionStatus !== 'completed' && t !== failedTurn)

  if (params.waitState !== 'idle') {
    const reason = failedTurn
      ? `probe_turn_${failedTurn.executionStatus}${failedTurn.reason ? ':' + failedTurn.reason : ''}`
      : `probe_${params.waitState}`
    return {
      settledState: params.waitState,
      valid: false,
      invalidReason: reason,
      failureCause: params.routerFailureCause ?? {
        code: `probe_${params.waitState}`,
        detail: reason,
        stage: 'probe',
      },
    }
  }

  if (failedTurn) {
    const reason = `probe_turn_${failedTurn.executionStatus}${failedTurn.reason ? ':' + failedTurn.reason : ''}`
    return {
      settledState: 'error',
      valid: false,
      invalidReason: reason,
      failureCause: params.routerFailureCause ?? {
        code: `turn_${failedTurn.executionStatus}`,
        detail: failedTurn.reason ?? reason,
        stage: 'probe',
      },
    }
  }

  if (nonTerminalTurn) {
    const reason = `probe_turn_non_terminal:${nonTerminalTurn.executionStatus}`
    return {
      settledState: 'error',
      valid: false,
      invalidReason: reason,
      failureCause: params.routerFailureCause ?? {
        code: `turn_non_terminal_${nonTerminalTurn.executionStatus}`,
        detail: reason,
        stage: 'probe',
      },
    }
  }

  if (params.hasNewPendingStartThread && (params.collected.source === 'empty' || params.collected.source === 'receipt_fallback')) {
    return {
      settledState: 'blocked_on_user',
      valid: false,
      invalidReason: 'probe_blocked_on_pending_task_thread',
      failureCause: {
        code: 'blocked_on_pending_task_thread',
        detail: 'probe_blocked_on_pending_task_thread',
        stage: 'probe',
      },
    }
  }

  if (params.collected.source === 'receipt_fallback') {
    return {
      settledState: 'error',
      valid: false,
      invalidReason: 'probe_receipt_fallback_not_final_answer',
      failureCause: params.routerFailureCause ?? {
        code: 'receipt_fallback_not_final_answer',
        detail: 'Only a receipt message was produced without a substantive final assistant or worker reply.',
        stage: 'probe',
      },
    }
  }

  if (params.collected.source === 'empty' || !params.collected.responseText.trim()) {
    return {
      settledState: 'error',
      valid: false,
      invalidReason: 'probe_empty_response',
      failureCause: params.routerFailureCause ?? {
        code: 'empty_response',
        detail: 'No substantive assistant response was produced.',
        stage: 'probe',
      },
    }
  }

  return {
    settledState: 'idle',
    valid: true,
    invalidReason: null,
    failureCause: null,
  }
}

export function summarizeRecallObservations(events: readonly RecallContextObservation[]): RecallContextSummary {
  let routerCalls = 0
  let workerCalls = 0
  let queryCalls = 0
  let pointerCalls = 0
  let okCount = 0
  let emptyCount = 0
  let errorCount = 0
  let totalResults = 0
  let totalLatencyMs = 0

  for (const ev of events) {
    if (ev.caller === 'router') routerCalls += 1
    else if (ev.caller === 'worker') workerCalls += 1
    if (ev.mode === 'query') queryCalls += 1
    else if (ev.mode === 'pointer') pointerCalls += 1
    if (ev.outcome === 'ok') okCount += 1
    else if (ev.outcome === 'empty') emptyCount += 1
    else if (ev.outcome === 'error') errorCount += 1
    totalResults += Math.max(0, Number.isFinite(ev.resultCount) ? ev.resultCount : 0)
    totalLatencyMs += Math.max(0, Number.isFinite(ev.latencyMs) ? ev.latencyMs : 0)
  }

  const totalCalls = events.length
  return {
    totalCalls,
    routerCalls,
    workerCalls,
    queryCalls,
    pointerCalls,
    okCount,
    emptyCount,
    errorCount,
    totalResults,
    totalLatencyMs,
    avgLatencyMs: totalCalls > 0 ? totalLatencyMs / totalCalls : null,
  }
}



export type ConsolidationFailureDiagnosticEvent = Extract<
  FailureDiagnosticEvent,
  { source: 'memory_consolidate' | 'memory_review' | 'memory_dream' | 'model_tier_channel' }
>

export type ConsolidateApiResponse = {
  memory?: MemoryState
  result?: {
    reviewed?: number
    skipped?: number
    applied?: number
    waiting?: boolean
    review?: string
    dream?: number | 'deferred' | 'lost' | 'retry' | 'idle' | string
    migration?: string
  }
  failureCause?: StructuredFailureCause | null
  failureDiagnostics?: ConsolidationFailureDiagnosticEvent[]
}

export function isDeferredConsolidationResult(result: ConsolidateApiResponse['result'] | undefined): boolean {
  if (!result) return false
  return result.dream === 'deferred' || result.review === 'deferred' || Boolean(result.waiting)
}

export function buildDeferredConsolidationFailureCause(
  result: ConsolidateApiResponse['result'] | undefined,
  diagnostics: readonly FailureDiagnosticEvent[],
): StructuredFailureCause | null {
  if (!isDeferredConsolidationResult(result)) return null
  const relevant = diagnostics.filter(
    (d): d is ConsolidationFailureDiagnosticEvent => d.source !== 'primary_router',
  )
  if (relevant.length === 0) return null
  const dreamDeferred = result?.dream === 'deferred'
  const reviewDeferred = result?.review === 'deferred' || Boolean(result?.waiting)
  const preferred = dreamDeferred && !reviewDeferred
    ? (relevant.findLast((d) => d.source === 'memory_dream') ?? relevant.at(-1)!)
    : reviewDeferred && !dreamDeferred
      ? (relevant.findLast((d) => d.source === 'memory_review') ?? relevant.at(-1)!)
      : relevant.at(-1)!
  const prefix = preferred.source === 'memory_dream'
    ? 'dream_deferred'
    : preferred.source === 'memory_review'
      ? 'review_deferred'
      : dreamDeferred
        ? 'dream_deferred'
        : reviewDeferred
          ? 'review_deferred'
          : 'consolidate_deferred'
  return {
    code: `${prefix}:${preferred.code}`,
    detail: preferred.detail ?? `${preferred.source}:${preferred.code}`,
    httpStatus: 200,
    retryable: preferred.code === 'timeout'
      || preferred.code === 'ram_gate'
      || preferred.code === 'model_unavailable'
      || preferred.code === 'preempted',
    stage: 'consolidate',
    rawCause: preferred,
  }
}

export function computeL1BudgetOccupancy(memory: MemoryState): L1BudgetOccupancy {
  const userUsedBytes = memory.budgets?.user.usedBytes ?? 0
  const userLimitBytes = memory.budgets?.user.limitBytes ?? DEFAULT_USER_BUCKET_LIMIT
  const memoryUsedBytes = memory.budgets?.memory.usedBytes ?? 0
  const memoryLimitBytes = memory.budgets?.memory.limitBytes ?? DEFAULT_MEMORY_BUCKET_LIMIT
  const totalUsedBytes = userUsedBytes + memoryUsedBytes
  const totalLimitBytes = userLimitBytes + memoryLimitBytes
  return {
    userUsedBytes,
    userLimitBytes,
    memoryUsedBytes,
    memoryLimitBytes,
    totalUsedBytes,
    totalLimitBytes,
    combinedBudgetBytes: COMBINED_L1_BUDGET_BYTES,
    utilizationRatio: COMBINED_L1_BUDGET_BYTES > 0 ? totalUsedBytes / COMBINED_L1_BUDGET_BYTES : 0,
    activeItemCount: memory.items.length,
  }
}

function watermarkSignature(status: MemoryConsolidationStatus): string {
  return JSON.stringify(
    status.sessions.map((s) => ({
      id: s.sessionId,
      r: s.reviewedThroughSeq,
      d: s.dreamedThroughSeq,
      pr: s.pendingReviewMessages,
      pd: s.pendingDreamMessages,
      sk: s.skippedReviewJobs,
      c: s.completedReviewJobs,
    })),
  )
}

function didWatermarksProgress(prev: MemoryConsolidationStatus, next: MemoryConsolidationStatus): boolean {
  if (next.totalPendingReviewMessages < prev.totalPendingReviewMessages) return true
  if (next.totalPendingDreamMessages < prev.totalPendingDreamMessages) return true
  if (next.totalSkippedReviewJobs > prev.totalSkippedReviewJobs) return true
  return watermarkSignature(prev) !== watermarkSignature(next)
}

function sumCompletedReviewJobs(status: MemoryConsolidationStatus): number {
  return status.sessions.reduce((sum, s) => sum + s.completedReviewJobs, 0)
}

function buildConsolidationReport(params: {
  mode: ConsolidationMode
  preStartupStatus: MemoryConsolidationStatus
  postStartupStatus: MemoryConsolidationStatus
  finalStatus: MemoryConsolidationStatus
  rounds: ConsolidationRoundLog[]
  totalWallClockMs: number
  completed: boolean
  stalledReason: string | null
  failureCause: StructuredFailureCause | null
}): ConsolidationRunReport {
  const { mode, preStartupStatus, postStartupStatus, finalStatus, rounds } = params
  const transient503Retries = rounds.reduce((sum, r) => sum + (r.transient503Count ?? 0), 0)
  const totalRetryCount = rounds.reduce((sum, r) => sum + (r.retryCount ?? 0), 0)
  const cumulativeWork: CumulativeConsolidationWork = {
    preStartupPendingReviewMessages: preStartupStatus.totalPendingReviewMessages,
    preStartupPendingDreamMessages: preStartupStatus.totalPendingDreamMessages,
    postStartupPendingReviewMessages: postStartupStatus.totalPendingReviewMessages,
    postStartupPendingDreamMessages: postStartupStatus.totalPendingDreamMessages,
    startupDrainedReviewMessages: Math.max(
      0,
      preStartupStatus.totalPendingReviewMessages - postStartupStatus.totalPendingReviewMessages,
    ),
    startupDrainedDreamMessages: Math.max(
      0,
      preStartupStatus.totalPendingDreamMessages - postStartupStatus.totalPendingDreamMessages,
    ),
    startupCompletedReviewJobs: sumCompletedReviewJobs(postStartupStatus),
    startupSkippedReviewJobs: postStartupStatus.totalSkippedReviewJobs,
    totalCompletedReviewJobs: sumCompletedReviewJobs(finalStatus),
    totalSkippedReviewJobs: finalStatus.totalSkippedReviewJobs,
    manualRoundsExecuted: rounds.length,
    transient503Retries,
    totalRetryCount,
  }
  return {
    mode,
    completed: params.completed,
    stalledReason: params.stalledReason,
    ...(params.failureCause && { failureCause: params.failureCause }),
    rounds,
    cumulativeWork,
    totalWallClockMs: params.totalWallClockMs,
    finalPendingReviewMessages: finalStatus.totalPendingReviewMessages,
    finalPendingDreamMessages: finalStatus.totalPendingDreamMessages,
    skippedReviewJobs: finalStatus.totalSkippedReviewJobs,
    l1Occupancy: computeL1BudgetOccupancy(finalStatus.memory),
    triageCalls: finalStatus.telemetry.triageCalls,
    reviewerExtractCalls: finalStatus.telemetry.reviewerExtractCalls,
    dreamExtractCalls: finalStatus.telemetry.dreamExtractCalls,
    hydrogenSkipRate: finalStatus.telemetry.hydrogenSkipRate,
    inputTokens: finalStatus.telemetry.totalInputTokens,
    cacheReadTokens: finalStatus.telemetry.totalCacheReadTokens,
    outputTokens: finalStatus.telemetry.totalOutputTokens,
  }
}

export type ConsolidateAttemptHookEvent = {
  round: number
  attempt: number
  maxAttempts: number
  phase: 'started' | 'retrying' | 'completed' | 'failed'
  elapsedMs?: number
  status?: string
  failureCause?: StructuredFailureCause | null
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref()
  })
}

function isTransientHttp503(error: unknown, cause: StructuredFailureCause): boolean {
  if (error instanceof LocalHttpRequestError && error.httpStatus === 503) return true
  if (cause.httpStatus === 503) return true
  const msg = error instanceof Error ? error.message : String(error)
  return /^HTTP_503\b/u.test(msg)
}

/**
 * Drives real `POST /api/memory/consolidate` in a watermark-checked loop until BOTH
 * `reviewed_through_seq` AND `dreamed_through_seq` catch up across every session (handling
 * 32 KiB Reviewer windows and 24 KiB Dream chunks without ever stopping early on `applied === 0`).
 * Supports bounded exponential backoff retries on transient `HTTP_503` (recording every attempt)
 * and measures cumulative consolidation work across startup `wake()` + manual consolidate rounds.
 */
export async function drainConsolidationWatermarks(params: {
  mode: ConsolidationMode
  readStatus: () => MemoryConsolidationStatus | Promise<MemoryConsolidationStatus>
  consolidateOnce: () => Promise<ConsolidateApiResponse>
  drainFailureDiagnostics?: () => readonly FailureDiagnosticEvent[]
  preStartupStatus?: MemoryConsolidationStatus
  maxRounds?: number
  maxStallRounds?: number
  retryPolicy?: Partial<PublicMemoryRetryPolicy>
  onConsolidateAttempt?: (event: ConsolidateAttemptHookEvent) => void | Promise<void>
  sleep?: (ms: number) => Promise<void>
}): Promise<ConsolidationRunReport> {
  const startMs = Date.now()
  const maxRounds = params.maxRounds ?? 64
  const maxStallRounds = params.maxStallRounds ?? 3
  const retryPolicy: PublicMemoryRetryPolicy = {
    ...DEFAULT_PUBLIC_MEMORY_RETRY_POLICY,
    ...params.retryPolicy,
  }
  const sleep = params.sleep ?? defaultSleep
  const rounds: ConsolidationRoundLog[] = []

  const postStartupStatus = await params.readStatus()
  const preStartupStatus = params.preStartupStatus ?? postStartupStatus
  let status = postStartupStatus

  if (params.mode === 'natural_schedule') {
    return buildConsolidationReport({
      mode: params.mode,
      preStartupStatus,
      postStartupStatus,
      finalStatus: status,
      rounds,
      totalWallClockMs: Date.now() - startMs,
      completed: status.allReviewed && status.allDreamed,
      stalledReason: null,
      failureCause: null,
    })
  }

  let stallRounds = 0
  let stalledReason: string | null = null
  let failureCause: StructuredFailureCause | null = null
  let lastDeferredCause: StructuredFailureCause | null = null

  for (let round = 1; round <= maxRounds; round++) {
    if (status.allReviewed && status.allDreamed) {
      break
    }
    const roundStartMs = Date.now()
    const maxAttempts = Math.max(1, 1 + retryPolicy.consolidateMaxRetries)
    let response: ConsolidateApiResponse | undefined
    let roundRetryCount = 0
    let roundTransient503Count = 0
    let roundFatalCause: StructuredFailureCause | null = null
    let roundDeferredCause: StructuredFailureCause | null = null

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const attemptStartMs = Date.now()
      await params.onConsolidateAttempt?.({
        round,
        attempt,
        maxAttempts,
        phase: 'started',
      })
      try {
        response = await params.consolidateOnce()
        const drainedDiags = params.drainFailureDiagnostics ? [...params.drainFailureDiagnostics()] : []
        const combinedDiags = response.failureDiagnostics?.length
          ? [...response.failureDiagnostics, ...drainedDiags]
          : drainedDiags
        roundDeferredCause = response.failureCause
          ?? buildDeferredConsolidationFailureCause(response.result, combinedDiags)
        await params.onConsolidateAttempt?.({
          round,
          attempt,
          maxAttempts,
          phase: 'completed',
          elapsedMs: Date.now() - attemptStartMs,
          status: roundDeferredCause ? roundDeferredCause.code : 'ok',
          ...(roundDeferredCause && { failureCause: roundDeferredCause }),
        })
        break
      } catch (error) {
        const elapsedMs = Date.now() - attemptStartMs
        const cause = error instanceof LocalHttpRequestError
          ? error.failureCause
          : normalizeFailureCause(error, 'consolidate')
        const transient503 = isTransientHttp503(error, cause)
        if (transient503 && attempt < maxAttempts) {
          roundRetryCount += 1
          roundTransient503Count += 1
          await params.onConsolidateAttempt?.({
            round,
            attempt,
            maxAttempts,
            phase: 'retrying',
            elapsedMs,
            status: 'http_503',
            failureCause: cause,
          })
          const backoffMs = Math.min(
            retryPolicy.consolidateMaxBackoffMs,
            retryPolicy.consolidateInitialBackoffMs * 2 ** (attempt - 1),
          )
          await sleep(backoffMs)
          continue
        }
        roundFatalCause = cause
        await params.onConsolidateAttempt?.({
          round,
          attempt,
          maxAttempts,
          phase: 'failed',
          elapsedMs,
          status: cause.code,
          failureCause: cause,
        })
        break
      }
    }

    const nextStatus = await params.readStatus()
    const elapsedMs = Date.now() - roundStartMs

    if (roundFatalCause || !response) {
      const cause = roundFatalCause ?? { code: 'consolidate_unknown_failure', detail: 'no response', stage: 'consolidate' as const }
      rounds.push({
        round,
        reviewed: 0,
        skipped: 0,
        applied: 0,
        waiting: false,
        dream: 'error',
        pendingReviewAfter: nextStatus.totalPendingReviewMessages,
        pendingDreamAfter: nextStatus.totalPendingDreamMessages,
        elapsedMs,
        retryCount: roundRetryCount,
        transient503Count: roundTransient503Count,
        failureCause: cause,
      })
      status = nextStatus
      failureCause = cause
      stalledReason = `consolidate_failed:${cause.code}${cause.detail ? ':' + cause.detail.slice(0, 160) : ''}`
      break
    }

    if (roundDeferredCause) {
      lastDeferredCause = roundDeferredCause
    }

    const res = response.result ?? {}
    rounds.push({
      round,
      reviewed: Number(res.reviewed ?? 0),
      skipped: Number(res.skipped ?? 0),
      applied: Number(res.applied ?? 0),
      waiting: Boolean(res.waiting),
      dream: res.dream ?? 'idle',
      pendingReviewAfter: nextStatus.totalPendingReviewMessages,
      pendingDreamAfter: nextStatus.totalPendingDreamMessages,
      elapsedMs,
      ...(roundRetryCount > 0 && { retryCount: roundRetryCount }),
      ...(roundTransient503Count > 0 && { transient503Count: roundTransient503Count }),
      ...(roundDeferredCause && { failureCause: roundDeferredCause }),
    })

    const progressed = didWatermarksProgress(status, nextStatus)
    status = nextStatus

    if (status.allReviewed && status.allDreamed) {
      break
    }

    if (progressed) {
      stallRounds = 0
    } else {
      stallRounds += 1
      if (stallRounds >= maxStallRounds) {
        stalledReason = `consolidation_stalled_after_${stallRounds}_zero_progress_rounds(waiting=${String(res.waiting ?? false)},dream=${String(res.dream ?? 'unknown')},pendingReview=${status.totalPendingReviewMessages},pendingDream=${status.totalPendingDreamMessages})`
        failureCause = lastDeferredCause ?? {
          code: res.dream === 'deferred'
            ? 'dream_deferred'
            : res.review === 'deferred' || Boolean(res.waiting)
              ? 'review_deferred'
              : 'consolidation_stalled',
          detail: stalledReason,
          httpStatus: 200,
          retryable: false,
          stage: 'consolidate',
        }
        break
      }
    }
  }

  const completed = status.allReviewed && status.allDreamed
  if (!completed && !stalledReason) {
    stalledReason = `max_rounds_exceeded(${maxRounds},pendingReview=${status.totalPendingReviewMessages},pendingDream=${status.totalPendingDreamMessages})`
  }
  if (!completed && !failureCause) {
    failureCause = lastDeferredCause ?? {
      code: 'consolidation_incomplete',
      detail: stalledReason,
      httpStatus: 200,
      retryable: false,
      stage: 'consolidate',
    }
  }

  return buildConsolidationReport({
    mode: params.mode,
    preStartupStatus,
    postStartupStatus,
    finalStatus: status,
    rounds,
    totalWallClockMs: Date.now() - startMs,
    completed,
    stalledReason,
    failureCause,
  })
}

export function buildTemporalMetadata(
  dateShiftMode: DateShiftMode,
  referenceNowMs: number,
  input: AgentReplayInput,
  imported: ConversationImportRecord & { nonMonotonicAdjustedCount?: number },
  options: { semanticTimeZone?: string; semanticNowMs?: number | null } = {},
): UnitTemporalMetadata {
  const effectiveAnchorTimestampMs = imported.shiftedAnchorTimestampMs
  const effectiveAnchorDateText = effectiveAnchorTimestampMs !== null
    ? formatBenchmarkDate(effectiveAnchorTimestampMs, input.benchmark)
    : null
  const defaultAnchorPolicy: AnchorPolicy =
    input.benchmark === 'personamem-v2'
      ? 'dateless_none'
      : input.anchorTimestampMs !== undefined
        ? (input.benchmark === 'longmemeval-s' ? 'dataset_question_date' : 'dataset_query_timestamp')
        : 'missing'
  const defaultSynthesis: TimestampSynthesisPolicy =
    input.benchmark === 'personamem-v2'
      ? 'synthetic_fixed_spacing'
      : input.benchmark === 'longmemeval-s'
        ? 'dataset_session_dates'
        : 'dataset_session_timestamps'

  return {
    dateShiftMode,
    dateProtocol: dateShiftMode,
    semanticTimeZone: options.semanticTimeZone ?? DEFAULT_SEMANTIC_TIME_ZONE,
    semanticNowMs: options.semanticNowMs ?? resolveUnitSemanticNowMs(input, imported, referenceNowMs),
    anchorPolicy: input.temporalSource?.anchorPolicy ?? defaultAnchorPolicy,
    timestampSynthesis: input.temporalSource?.timestampSynthesis ?? defaultSynthesis,
    nonMonotonicAdjustedCount: imported.nonMonotonicAdjustedCount ?? 0,
    referenceNowMs,
    offsetMs: imported.offsetMs,
    offsetWeeks: imported.offsetWeeks,
    isWholeWeekAligned: imported.offsetMs % WHOLE_WEEK_MS === 0,
    rawAnchorTimestampMs: input.anchorTimestampMs !== undefined ? Math.trunc(input.anchorTimestampMs) : null,
    effectiveAnchorTimestampMs,
    effectiveAnchorDateText,
  }
}

export function evaluateUnitValidity(
  consolidationMode: ConsolidationMode,
  consolidation: ConsolidationRunReport,
  probes: readonly ProbeExecutionResult[],
): { status: UnitExecutionStatus; valid: boolean; invalidReasons: string[] } {
  const invalidReasons: string[] = []
  const consolidationIncomplete = consolidationMode === 'fully_consolidated' && !consolidation.completed
  if (consolidationIncomplete) {
    invalidReasons.push(
      consolidation.stalledReason
        ? `consolidation_incomplete:${consolidation.stalledReason}`
        : `consolidation_incomplete(pendingReview=${consolidation.finalPendingReviewMessages},pendingDream=${consolidation.finalPendingDreamMessages})`,
    )
  }
  const invalidProbes = probes.filter((p) => !p.valid)
  for (const probe of invalidProbes) {
    invalidReasons.push(`probe_invalid:${probe.probeId}:${probe.invalidReason ?? probe.settledState}`)
  }
  if (consolidationIncomplete) {
    return { status: 'incomplete', valid: false, invalidReasons }
  }
  if (invalidProbes.length > 0) {
    return { status: 'invalid', valid: false, invalidReasons }
  }
  return { status: 'valid', valid: true, invalidReasons: [] }
}


