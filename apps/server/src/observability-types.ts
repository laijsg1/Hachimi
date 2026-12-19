import { isFastModelFamily, isStrongModelFamily } from './model-catalog.ts'

export type ResolvedModelTier = 'neon' | 'hydrogen'

export type ModelTierFailureCode =
  | 'acp_spawn_error'
  | 'acp_protocol_error'
  | 'auth_error'
  | 'ram_gate'
  | 'model_unavailable'
  | 'timeout'
  | 'invalid_output'
  | 'preempted'
  | 'unknown'

export type RouterToolRejectionReason =
  | 'wrong_session'
  | 'missing_round'
  | 'compacting'
  | 'invalid_tool_call_id'
  | 'untracked_tool_update'
  | 'disallowed_tool'

export type RouterToolRejectionDetail =
  | 'schema_prefix_mismatch'
  | 'schema_filename_disallowed'
  | 'schema_fs_containment'
  | 'non_schema_path'

export type RouterToolRejection = {
  reason: RouterToolRejectionReason
  detailCode?: RouterToolRejectionDetail
  frameType: 'tool_call' | 'tool_call_update'
  toolName?: string
}

export type ModelTierDiagnostic = {
  code: ModelTierFailureCode
  detail?: string
  tier?: ResolvedModelTier
  resolvedModel?: string | null
  resolvedTier?: ResolvedModelTier | null
  resolvedThoughtLevel?: string | null
  executorStatus?: string
  rawErrorCode?: string | number
  rejectionReason?: RouterToolRejectionReason
  rejectionDetail?: RouterToolRejectionDetail
  rejectedFrameType?: 'tool_call' | 'tool_call_update'
  rejectedToolName?: string
}

export type RouterFailureCause =
  | 'acp_error'
  | 'prompt_too_large'
  | 'watchdog_timeout'
  | 'silent_empty_pending'
  | 'circuit_open'
  | 'fallback_disabled'
  | 'unreleased_delivery'
  | 'unknown'

export type FailureDiagnosticEvent =
  | {
    source: 'memory_consolidate' | 'memory_review' | 'memory_dream' | 'model_tier_channel'
    code: ModelTierFailureCode
    detail?: string
    tier?: ResolvedModelTier
    resolvedModel?: string | null
    resolvedTier?: ResolvedModelTier | null
    resolvedThoughtLevel?: string | null
    executorStatus?: string
    rawErrorCode?: string | number
    rejectionReason?: RouterToolRejectionReason
    rejectionDetail?: RouterToolRejectionDetail
    rejectedFrameType?: 'tool_call' | 'tool_call_update'
    rejectedToolName?: string
    sessionId?: string
    timestampMs: number
  }
  | {
    source: 'primary_router'
    cause: RouterFailureCause
    detail?: string
    turnId: string
    sessionId: string
    released: boolean
    timedOut: boolean
    fallbackAllowed: boolean
    resolvedModel?: string | null
    resolvedTier?: ResolvedModelTier | null
    resolvedThoughtLevel?: string | null
    acpDiagnostic?: ModelTierDiagnostic
    timestampMs: number
  }

export type FailureDiagnosticObserver = (event: FailureDiagnosticEvent) => void

export type {
  AttemptTelemetryBuffer,
  DropReasonCounts,
  MemoryPipelineDropReason,
  MemoryPipelineEvent,
  MemoryPipelineObserver,
  MemoryPipelineOutcome,
  MemoryPipelineStage,
  WatchCapacityBlockReason,
} from './memory-pipeline-telemetry.ts'
export {
  createAttemptTelemetryBuffer,
  createEmitOnce,
  observeMemoryPipeline,
} from './memory-pipeline-telemetry.ts'

export type RecallRetrievedRef = {
  kind: 'exchange' | 'worker' | 'memory' | 'watch' | 'message'
  id: string
}

export type RecallObservation = {
  caller: 'router' | 'worker'
  toolName: 'recall_context'
  mode: 'query' | 'pointer'
  outcome: 'ok' | 'empty' | 'error'
  resultCount: number
  latencyMs: number
  sessionId?: string
  sourceThreadId?: string
  ownerTurnId?: string
  candidateCount?: number
  retrievedIds?: RecallRetrievedRef[]
  memoryRefUnavailable?: boolean
}

export type RecallObserver = (event: RecallObservation) => void

export type SemanticClock = {
  now?: () => number
  timeZone?: string
}

export function resolveModelTier(
  modelId: string | null | undefined,
  requestedTier?: ResolvedModelTier,
): ResolvedModelTier | null {
  if (!modelId) return null
  if (isFastModelFamily(modelId)) return 'hydrogen'
  if (isStrongModelFamily(modelId)) return 'neon'
  return requestedTier ?? null
}

export function formatSemanticCalendarDate(timestampMs: number, timeZone?: string): string {
  if (!timeZone || timeZone === 'UTC') {
    return new Date(timestampMs).toISOString().slice(0, 10)
  }
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(timestampMs)
    const year = parts.find((p) => p.type === 'year')?.value
    const month = parts.find((p) => p.type === 'month')?.value
    const day = parts.find((p) => p.type === 'day')?.value
    if (year && month && day) return `${year}-${month}-${day}`
  } catch {
    // Fall back to UTC if an invalid timezone identifier is supplied.
  }
  return new Date(timestampMs).toISOString().slice(0, 10)
}

export function observeRecall(observer: RecallObserver | undefined, event: RecallObservation) {
  try { observer?.(event) } catch { /* diagnostics must never disrupt execution */ }
}

export function observeFailureDiagnostic(
  observer: FailureDiagnosticObserver | undefined,
  event: FailureDiagnosticEvent,
) {
  try { observer?.(event) } catch { /* diagnostics must never disrupt execution */ }
}

export function classifyRecallPayload(payload: unknown): { outcome: 'ok' | 'empty' | 'error'; resultCount: number } {
  if (!payload || typeof payload !== 'object') return { outcome: 'error', resultCount: 0 }
  if ('error' in payload) return { outcome: 'error', resultCount: 0 }
  if ('available' in payload && payload.available === false) return { outcome: 'error', resultCount: 0 }
  if ('entries' in payload && Array.isArray(payload.entries)) {
    const resultCount = payload.entries.length
    return { outcome: resultCount > 0 ? 'ok' : 'empty', resultCount }
  }
  if ('watch' in payload) {
    const linked = 'linked' in payload && Array.isArray(payload.linked) ? payload.linked.length : 0
    return { outcome: 'ok', resultCount: 1 + linked }
  }
  if ('text' in payload && typeof payload.text === 'string') {
    const count = payload.text.length > 0 ? 1 : 0
    return { outcome: count > 0 ? 'ok' : 'empty', resultCount: count }
  }
  return { outcome: 'ok', resultCount: 1 }
}
