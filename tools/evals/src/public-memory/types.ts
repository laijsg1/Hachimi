import { z } from 'zod'
import type { ImportedSessionInput } from '../../../../apps/server/src/services/conversation-import.ts'

export const publicMemoryBenchmarks = ['stale', 'personamem-v2', 'longmemeval-s'] as const
export type PublicMemoryBenchmark = (typeof publicMemoryBenchmarks)[number]

export const publicMemoryPartitions = ['public-dev', 'public-test'] as const
export type PublicMemoryPartition = (typeof publicMemoryPartitions)[number]

export const consolidationModes = ['fully_consolidated', 'natural_schedule'] as const
export type ConsolidationMode = (typeof consolidationModes)[number]

export const dateShiftModes = ['original_timestamps', 'whole_week_shifted'] as const
export type DateShiftMode = (typeof dateShiftModes)[number]

export type UnitExecutionStatus = 'valid' | 'incomplete' | 'invalid'

export type AnchorPolicy =
  | 'dataset_question_date'
  | 'dataset_query_timestamp'
  | 'synthetic_last_plus_1h'
  | 'dateless_none'
  | 'missing'

export type TimestampSynthesisPolicy =
  | 'dataset_session_dates'
  | 'dataset_session_timestamps'
  | 'mixed_dataset_and_synthetic'
  | 'synthetic_fixed_spacing'

export const staleConflictTypes = ['T1', 'T2'] as const
export type StaleConflictType = (typeof staleConflictTypes)[number]

export const longMemEvalQuestionTypes = [
  'single-session-user',
  'single-session-assistant',
  'multi-session',
  'temporal-reasoning',
  'knowledge-update',
  'single-session-preference',
] as const
export type LongMemEvalQuestionType = (typeof longMemEvalQuestionTypes)[number]

export type UpstreamBenchmarkSource = {
  benchmark: PublicMemoryBenchmark
  displayName: string
  datasetRepo: string
  datasetRepoUrl: string
  datasetRevision: string
  license: string
  licenseNotes?: string
  primaryFilePath: string
  primaryDownloadUrl: string
  codeRepo: string
  codeRepoUrl: string
  codeRevision: string
  judgeScriptPath: string
  judgeScriptUrl: string
}

export type BenchmarkProbeQuery = {
  probeId: string
  queryText: string
  /** Optional display metadata (never injected into model prompts). */
  dimension?: 'dim1' | 'dim2' | 'dim3'
  /** Optional question date (UTC ms, used for LongMemEval and STALE temporal context). */
  questionDateMs?: number
}

export type AgentReplayTemporalSource = {
  anchorPolicy: AnchorPolicy
  timestampSynthesis: TimestampSynthesisPolicy
  syntheticTurnStepMs?: number
  syntheticSessionGapMs?: number
}

/**
 * Strictly leak-stripped input visible to Hachimi during Mode B replay.
 * NEVER contains ground-truth answers, outdated/updated state summaries,
 * explanations, relevant session indices, persona profiles, or `_abs` flags.
 */
export type AgentReplayInput = {
  benchmark: PublicMemoryBenchmark
  unitId: string
  sourceLabel: string
  sessions: ImportedSessionInput[]
  anchorTimestampMs?: number
  temporalSource?: AgentReplayTemporalSource
  probes: BenchmarkProbeQuery[]
  leakStripStats: {
    strippedSystemMessages: number
    strippedMetadataFields: number
    sessionCount: number
    totalTurns: number
  }
}

export type StaleRawRecord = {
  uid: string
  type?: string
  M_old?: string
  old_info?: string
  M_new: string
  explanation: string
  probing_queries: {
    dim1_query: string
    dim2_query: string
    dim3_query: string
  }
  relevant_session_index?: number[]
  timestamps?: string[]
  haystack_session: Array<Array<{ role: string; content: string }>>
}

export type StaleGroundTruth = {
  benchmark: 'stale'
  uid: string
  conflictType: StaleConflictType
  mOld: string
  mNew: string
  explanation: string
  relevantSessionIndex: number[]
  probingQueries: {
    dim1_query: string
    dim2_query: string
    dim3_query: string
  }
}

export type PersonaMemRawRow = {
  persona_id: string
  chat_history_32k_link: string
  chat_history_128k_link?: string
  raw_persona_file?: string
  short_persona?: string
  expanded_persona?: string
  user_query: string
  correct_answer?: string
  incorrect_answers?: string
  topic_query?: string
  preference: string
  topic_preference?: string
  conversation_scenario?: string
  pref_type?: string
  related_conversation_snippet?: string
  who?: string
  updated?: string | boolean
  prev_pref?: string
  sensitive_info?: string
  total_tokens_in_chat_history_32k?: string | number
}

export type PersonaMemRawChatFile = {
  metadata?: {
    total_messages?: number
    final_token_count?: number
    persona_id?: string | number
    input_filename?: string
  }
  chat_history: Array<{ role: string; content: string }>
}

export type PersonaMemClusteredRawUnit = {
  personaId: string
  chatHistory32kLink: string
  chatHistory32kSha256?: string
  chatHistory: PersonaMemRawChatFile
  queries: PersonaMemRawRow[]
}

export type PersonaMemQueryGroundTruth = {
  probeId: string
  personaId: string
  rowIndex: number
  userQuery: string
  preference: string
  isNegativePreference: boolean
  prefType: string
  topicQuery: string
  topicPreference: string
  conversationScenario: string
  who: string
  updated: boolean
  prevPref: string
}

export type PersonaMemGroundTruth = {
  benchmark: 'personamem-v2'
  personaId: string
  track: '32k'
  chatHistory32kLink: string
  queries: PersonaMemQueryGroundTruth[]
}

export type LongMemEvalRawRecord = {
  question_id: string
  question_type: LongMemEvalQuestionType
  question: string
  question_date: string
  answer: string | number
  answer_session_ids?: string[]
  haystack_dates: string[]
  haystack_session_ids?: string[]
  haystack_sessions: Array<Array<{ role: string; content: string; has_answer?: boolean }>>
}

export type LongMemEvalGroundTruth = {
  benchmark: 'longmemeval-s'
  questionId: string
  questionType: LongMemEvalQuestionType
  isAbstention: boolean
  question: string
  questionDate: string
  answer: string
  answerSessionIds: string[]
}

export type ConvertedBenchmarkUnit =
  | { benchmark: 'stale'; unitId: string; agentInput: AgentReplayInput; groundTruth: StaleGroundTruth }
  | { benchmark: 'personamem-v2'; unitId: string; agentInput: AgentReplayInput; groundTruth: PersonaMemGroundTruth }
  | { benchmark: 'longmemeval-s'; unitId: string; agentInput: AgentReplayInput; groundTruth: LongMemEvalGroundTruth }

export const partitionManifestSchema = z.strictObject({
  partition: z.enum(publicMemoryPartitions),
  ids: z.array(z.string().min(1)),
  count: z.number().int().nonnegative(),
  sliceFile: z.string().min(1),
  sliceSha256: z.string().length(64),
  breakdown: z.record(z.string(), z.number().int().nonnegative()),
})

export const publicMemoryManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  benchmark: z.enum(publicMemoryBenchmarks),
  generatedAt: z.string().min(1),
  upstream: z.strictObject({
    datasetRepo: z.string().min(1),
    datasetRepoUrl: z.string().url(),
    datasetRevision: z.string().min(1),
    license: z.string().min(1),
    licenseNotes: z.string().optional(),
    primaryFilePath: z.string().min(1),
    primaryFileSha256: z.string().length(64),
    codeRepo: z.string().min(1),
    codeRevision: z.string().min(1),
    judgeScriptUrl: z.string().url(),
    additionalFiles: z.record(z.string(), z.string().length(64)).optional(),
  }),
  sampling: z.strictObject({
    seed: z.string().min(1),
    totalUnits: z.number().int().positive(),
    devCount: z.number().int().nonnegative(),
    testCount: z.number().int().nonnegative(),
    track: z.string().optional(),
    sessionPreservation: z.string(),
    stratification: z.record(z.string(), z.number().int().nonnegative()),
  }),
  judge: z.strictObject({
    model: z.string().min(1),
    reasoningEffort: z.string().optional(),
    rubricHash: z.string().length(64),
    promptVersion: z.string().min(1),
  }),
  partitions: z.strictObject({
    'public-dev': partitionManifestSchema,
    'public-test': partitionManifestSchema,
  }),
})

export type PublicMemoryManifest = z.infer<typeof publicMemoryManifestSchema>
export type PartitionManifest = z.infer<typeof partitionManifestSchema>

export type StructuredFailureCause = {
  code: string
  detail?: string | null
  httpStatus?: number | null
  retryable?: boolean
  stage?: 'import' | 'consolidate' | 'probe' | 'judge' | 'gateway' | 'unknown'
  rawCause?: unknown
}

export type PublicMemoryRetryPolicy = {
  consolidateMaxRetries: number
  consolidateInitialBackoffMs: number
  consolidateMaxBackoffMs: number
  consolidateStepTimeoutMs: number
  unitMaxRetries: number
  probeMaxRetries: number
}

export const DEFAULT_PUBLIC_MEMORY_RETRY_POLICY: Readonly<PublicMemoryRetryPolicy> = {
  consolidateMaxRetries: 3,
  consolidateInitialBackoffMs: 1_500,
  consolidateMaxBackoffMs: 15_000,
  consolidateStepTimeoutMs: 1_800_000,
  unitMaxRetries: 0,
  probeMaxRetries: 0,
}

export type ResourcePressureSnapshot = {
  cpus: number
  totalMemBytes: number
  freeMemBytes: number
  loadAvg1m: number
}

export type RecallContextObservation = {
  caller: 'router' | 'worker'
  toolName: 'recall_context'
  mode: 'query' | 'pointer'
  outcome: 'ok' | 'empty' | 'error'
  resultCount: number
  latencyMs: number
}

export type RecallContextSummary = {
  totalCalls: number
  routerCalls: number
  workerCalls: number
  queryCalls: number
  pointerCalls: number
  okCount: number
  emptyCount: number
  errorCount: number
  totalResults: number
  totalLatencyMs: number
  avgLatencyMs: number | null
}

export type JudgeBackendKind = 'codex_cli' | 'openai_compatible_http' | 'custom' | 'none'

export type EffectiveJudgeMetadata = {
  backend: JudgeBackendKind
  model: string | null
  reasoningEffort: string | null
  rubricHash: string
  promptVersion: string
  parserVersion: string
  proxyConfigured: boolean
  skipped: boolean
}

export type L1BudgetOccupancy = {
  userUsedBytes: number
  userLimitBytes: number
  memoryUsedBytes: number
  memoryLimitBytes: number
  totalUsedBytes: number
  totalLimitBytes: number
  combinedBudgetBytes: number
  utilizationRatio: number
  activeItemCount: number
}

export type ConsolidationRoundLog = {
  round: number
  reviewed: number
  skipped: number
  applied: number
  waiting: boolean
  dream: number | 'deferred' | 'lost' | 'retry' | 'idle' | string
  pendingReviewAfter: number
  pendingDreamAfter: number
  elapsedMs: number
  retryCount?: number
  transient503Count?: number
  failureCause?: StructuredFailureCause | null
}

export type CumulativeConsolidationWork = {
  preStartupPendingReviewMessages: number
  preStartupPendingDreamMessages: number
  postStartupPendingReviewMessages: number
  postStartupPendingDreamMessages: number
  startupDrainedReviewMessages: number
  startupDrainedDreamMessages: number
  startupCompletedReviewJobs: number
  startupSkippedReviewJobs: number
  totalCompletedReviewJobs: number
  totalSkippedReviewJobs: number
  manualRoundsExecuted: number
  transient503Retries: number
  totalRetryCount: number
}

export type ConsolidationRunReport = {
  mode: ConsolidationMode
  completed: boolean
  stalledReason: string | null
  failureCause?: StructuredFailureCause | null
  rounds: ConsolidationRoundLog[]
  cumulativeWork?: CumulativeConsolidationWork
  totalWallClockMs: number
  finalPendingReviewMessages: number
  finalPendingDreamMessages: number
  skippedReviewJobs: number
  l1Occupancy: L1BudgetOccupancy
  triageCalls: number
  reviewerExtractCalls: number
  dreamExtractCalls: number
  hydrogenSkipRate: number | null
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
}

export type ProbeReplySource =
  | 'primary_assistant'
  | 'worker_result'
  | 'subsession_assistant'
  | 'receipt_fallback'
  | 'empty'
  | 'custom'

export type ProbeExecutionResult = {
  probeId: string
  queryText: string
  sentPromptText: string
  effectiveQuestionDateMs: number | null
  effectiveQuestionDateText: string | null
  responseText: string
  replySource: ProbeReplySource
  isolatedSnapshotPath: string
  isolatedHomeDir: string
  settledState: 'idle' | 'blocked_on_user' | 'timeout' | 'error'
  valid: boolean
  invalidReason: string | null
  failureCause?: StructuredFailureCause | null
  resolvedModel?: string | null
  resolvedTier?: string | null
  recallContextCalls: number
  recallEvents?: RecallContextObservation[]
  recallSummary?: RecallContextSummary
  wallClockMs: number
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
}

export type UnitTemporalMetadata = {
  dateShiftMode: DateShiftMode
  dateProtocol: DateShiftMode
  semanticTimeZone: string
  semanticNowMs: number | null
  anchorPolicy: AnchorPolicy
  timestampSynthesis: TimestampSynthesisPolicy
  nonMonotonicAdjustedCount: number
  referenceNowMs: number
  offsetMs: number
  offsetWeeks: number
  isWholeWeekAligned: boolean
  rawAnchorTimestampMs: number | null
  effectiveAnchorTimestampMs: number | null
  effectiveAnchorDateText: string | null
}

export type UnitReplayResult = {
  benchmark: PublicMemoryBenchmark
  /** Opaque model-facing unit ID from `agentInput.unitId` (never carries `_abs`). */
  unitId: string
  /** Optional canonical dataset ID attached strictly outside the agent boundary by the batch runner. */
  canonicalUnitId?: string
  sourceLabel: string
  status: UnitExecutionStatus
  valid: boolean
  invalidReasons: string[]
  failureCause?: StructuredFailureCause | null
  resolvedModels?: Array<{ model: string | null; tier: string | null }>
  importRecord: {
    importId: string
    provenance: 'imported'
    sessionId: string
    importedSessionIds: string[]
    turnCount: number
    userMessageCount: number
    assistantMessageCount: number
    offsetMs: number
    offsetWeeks: number
    nonMonotonicAdjustedCount: number
    shiftedMinTimestampMs: number | null
    shiftedMaxTimestampMs: number | null
    shiftedAnchorTimestampMs: number | null
  }
  temporalMetadata: UnitTemporalMetadata
  consolidation: ConsolidationRunReport
  snapshotPath: string
  probes: ProbeExecutionResult[]
  totalWallClockMs: number
}
