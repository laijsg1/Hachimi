import type { MemoryState, MessageV2 } from '@hachimi/protocol'
import { WHOLE_WEEK_MS } from '../../../../apps/server/src/services/conversation-import.ts'
import type {
  ConversationImportRecord,
  MemoryConsolidationStatus,
} from '../../../../apps/server/src/services/conversation-import.ts'
import type {
  AgentReplayInput,
  BenchmarkProbeQuery,
  ConsolidationMode,
  ConsolidationRoundLog,
  ConsolidationRunReport,
  DateShiftMode,
  L1BudgetOccupancy,
  ProbeExecutionResult,
  ProbeReplySource,
  PublicMemoryBenchmark,
  UnitExecutionStatus,
  UnitTemporalMetadata,
} from './types.ts'

const COMBINED_L1_BUDGET_BYTES = 11 * 1024
const DEFAULT_USER_BUCKET_LIMIT = 3584
const DEFAULT_MEMORY_BUCKET_LIMIT = 7168
const UTC_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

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

export type CollectedProbeReply = {
  responseText: string
  source: Exclude<ProbeReplySource, 'custom'>
  capturedMessageCount: number
  hasWorkerResult: boolean
  hasSubsessionReply: boolean
}

/**
 * Reliably captures the final assistant response for a probe query across direct Router replies,
 * dispatched Worker (`worker_result`) replies, subsession thread replies, and (only when turns
 * completed without error and produced no other assistant output) receipt fallback.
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

export type ConsolidateApiResponse = {
  memory?: MemoryState
  result?: {
    reviewed?: number
    skipped?: number
    applied?: number
    waiting?: boolean
    dream?: number | 'deferred' | 'lost' | 'retry' | 'idle' | string
    migration?: string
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

function buildConsolidationReport(
  mode: ConsolidationMode,
  status: MemoryConsolidationStatus,
  rounds: ConsolidationRoundLog[],
  totalWallClockMs: number,
  completed: boolean,
  stalledReason: string | null,
): ConsolidationRunReport {
  return {
    mode,
    completed,
    stalledReason,
    rounds,
    totalWallClockMs,
    finalPendingReviewMessages: status.totalPendingReviewMessages,
    finalPendingDreamMessages: status.totalPendingDreamMessages,
    skippedReviewJobs: status.totalSkippedReviewJobs,
    l1Occupancy: computeL1BudgetOccupancy(status.memory),
    triageCalls: status.telemetry.triageCalls,
    reviewerExtractCalls: status.telemetry.reviewerExtractCalls,
    dreamExtractCalls: status.telemetry.dreamExtractCalls,
    hydrogenSkipRate: status.telemetry.hydrogenSkipRate,
    inputTokens: status.telemetry.totalInputTokens,
    cacheReadTokens: status.telemetry.totalCacheReadTokens,
    outputTokens: status.telemetry.totalOutputTokens,
  }
}

/**
 * Drives real `POST /api/memory/consolidate` in a watermark-checked loop until BOTH
 * `reviewed_through_seq` AND `dreamed_through_seq` catch up across every session (handling
 * 32 KiB Reviewer windows and 24 KiB Dream chunks without ever stopping early on `applied === 0`).
 */
export async function drainConsolidationWatermarks(params: {
  mode: ConsolidationMode
  readStatus: () => MemoryConsolidationStatus | Promise<MemoryConsolidationStatus>
  consolidateOnce: () => Promise<ConsolidateApiResponse>
  maxRounds?: number
  maxStallRounds?: number
}): Promise<ConsolidationRunReport> {
  const startMs = Date.now()
  const maxRounds = params.maxRounds ?? 64
  const maxStallRounds = params.maxStallRounds ?? 3
  const rounds: ConsolidationRoundLog[] = []

  let status = await params.readStatus()

  if (params.mode === 'natural_schedule') {
    return buildConsolidationReport(params.mode, status, rounds, Date.now() - startMs, status.allReviewed && status.allDreamed, null)
  }

  let stallRounds = 0
  let stalledReason: string | null = null

  for (let round = 1; round <= maxRounds; round++) {
    if (status.allReviewed && status.allDreamed) {
      break
    }
    const roundStartMs = Date.now()
    const response = await params.consolidateOnce()
    const nextStatus = await params.readStatus()
    const elapsedMs = Date.now() - roundStartMs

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
        break
      }
    }
  }

  const completed = status.allReviewed && status.allDreamed
  if (!completed && !stalledReason) {
    stalledReason = `max_rounds_exceeded(${maxRounds},pendingReview=${status.totalPendingReviewMessages},pendingDream=${status.totalPendingDreamMessages})`
  }

  return buildConsolidationReport(params.mode, status, rounds, Date.now() - startMs, completed, stalledReason)
}

export function buildTemporalMetadata(
  dateShiftMode: DateShiftMode,
  referenceNowMs: number,
  input: AgentReplayInput,
  imported: ConversationImportRecord,
): UnitTemporalMetadata {
  const effectiveAnchorTimestampMs = imported.shiftedAnchorTimestampMs
  const effectiveAnchorDateText = effectiveAnchorTimestampMs !== null
    ? formatBenchmarkDate(effectiveAnchorTimestampMs, input.benchmark)
    : null
  return {
    dateShiftMode,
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
