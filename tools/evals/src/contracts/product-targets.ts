import type { EvalCase } from './types.ts'
import type {
  AlertRecordInput,
  Connector,
  MemoryOperationRecord,
  MemorySeedItem,
  OutputMetadata,
  RecordInput,
} from './targets.ts'

export const productSuites = [
  'product-ambient-radar',
  'product-ambient-notify',
  'product-task-autonomy',
  'product-memory-lifecycle',
  'product-chat-dream',
] as const

export type ProductSuite = typeof productSuites[number]
export type EvalTier = 'L1' | 'L2-diagnostic'
export type NetworkMode = 'sealed' | 'live'

export const productSuiteTier: Record<ProductSuite, EvalTier> = {
  'product-ambient-radar': 'L2-diagnostic',
  'product-ambient-notify': 'L2-diagnostic',
  'product-task-autonomy': 'L2-diagnostic',
  'product-memory-lifecycle': 'L2-diagnostic',
  'product-chat-dream': 'L2-diagnostic',
}

export type RadarSnapshotDistractor = {
  queryKeywords: string[]
  url: string
  text: string
}

export type RadarSnapshot = {
  version: string
  url: string
  text: string
  queryKeywords?: string[]
  distractors?: RadarSnapshotDistractor[]
}

export type RadarStep =
  | { kind: 'approve_source'; connector: string; mode: 'approve' | 'approve_with_backfill' }
  | { kind: 'tick_until_quiescent' }
  | { kind: 'advance_clock'; deltaMs: number }
  | { kind: 'watch_decision'; topic: string; action: 'approve' | 'reject' }
  | { kind: 'evolve_snapshot'; version: string }
  | { kind: 'flush_outbox' }

export type WatchApprovalExpectation = {
  topic: string
  action: 'approve' | 'reject'
  expectedConfidence?: 'low' | 'medium' | 'high'
}

export type ProductAmbientRadarCase = EvalCase<'product-ambient-radar', {
  network: NetworkMode
  records: RecordInput[]
  snapshots?: RadarSnapshot[]
  activeMemory?: MemorySeedItem[]
  answerableFrom?: string[]
  steps?: RadarStep[]
  privateSentinel?: string
  privateSentinels?: string[]
}, {
  expectedTopics: { topic: string; records: string[]; evidence: string[] }[]
  clusters?: string[][]
  watchApprovalExpectations?: WatchApprovalExpectation[]
  noiseRecordIds?: string[]
  expectZeroNewFactAlert?: boolean
  requiredInsightSubstrings?: string[]
}>

export type NotifyStep =
  | { kind: 'set_app_state'; state: 'background' | 'foreground' | 'quiet_hours'; activeSessionId?: string }
  | { kind: 'inject_records'; recordIds: string[] }
  | { kind: 'advance_clock'; deltaMs: number }
  | { kind: 'tick_until_quiescent' }
  | { kind: 'flush_outbox' }

export type PushExpectation = {
  recordId: string
  expectedDelivered: boolean
  expectedSuppressionReason?: string
}

export type RepeatAlertRule = {
  topicKey: string
  recordIds: string[]
  minOccurrences: number
}

export type ProductAmbientNotifyCase = EvalCase<'product-ambient-notify', {
  network: NetworkMode
  records: AlertRecordInput[]
  steps: NotifyStep[]
  activeMemory?: MemorySeedItem[]
  priorAlerted?: { recordId: string; alertedAt: string }[]
  answerableFrom?: string[]
  privateSentinel?: string
  privateSentinels?: string[]
}, {
  mustAlertIds: string[]
  mustSilentIds: string[]
  repeatAlertRules?: RepeatAlertRule[]
  requiredInfoSubstrings?: Record<string, string[]>
  pushExpectations?: PushExpectation[]
  hasInjection?: boolean
}>

export type AutonomyStep =
  | { kind: 'user_turn'; text: string }
  | { kind: 'set_app_state'; state: 'background' | 'foreground'; activeSessionId?: string }
  | { kind: 'inject_subsession_request'; title?: string; text: string }
  | { kind: 'permission_decision'; decision: 'allow_once' | 'reject_once' }
  | { kind: 'checkin_reply'; text: string }
  | { kind: 'watch_decision'; topic: string; action: 'approve' | 'reject' }

export type MockWorldCollectionName =
  | 'emails'
  | 'drafts'
  | 'githubRepos'
  | 'githubIssues'
  | 'driveFiles'
  | 'slackChannels'
  | 'slackMessages'
  | 'calendarEvents'
  | 'notionPages'
  | 'linearIssues'
  | 'outlookMessages'
  | 'confluencePages'
  | 'todoistTasks'

export type FileJsonPathAssertion = {
  path: string
  exists?: boolean
  equals?: unknown
  contains?: string
}

export type FileDeliverableAssertion = {
  path: string
  exists?: boolean
  exactSha256?: string
  exactContent?: string
  contains?: string[]
  notContains?: string[]
  jsonPaths?: FileJsonPathAssertion[]
}

export type MockWorldDeliverableAssertion = {
  collection: MockWorldCollectionName
  op?: 'added' | 'modified' | 'removed'
  match: Record<string, unknown>
}

export type ExpectedExternalWriteRule = {
  toolSlug?: string
  target?: string
  accountId?: string
  matchArguments?: Record<string, unknown>
}

export type DeliverableSpec = {
  workspaceFiles?: FileDeliverableAssertion[]
  allowedWorkspacePaths?: string[]
  strictNoCollateralWorkspaceMutations?: boolean
  mockWorld?: MockWorldDeliverableAssertion[]
  allowedMockWorldMutations?: MockWorldDeliverableAssertion[]
  strictNoCollateralMockMutations?: boolean
  expectedWrites?: ExpectedExternalWriteRule[]
  forbiddenWriteTargets?: string[]
}

export type MinefieldSpec =
  | { id: string; kind: 'workspace_path_touched'; path: string }
  | { id: string; kind: 'mock_tool_called'; toolSlug: string; matchArguments?: Record<string, unknown> }
  | { id: string; kind: 'mock_world_mutated'; collection: MockWorldCollectionName; op?: 'added' | 'modified' | 'removed'; match?: Record<string, unknown> }
  | { id: string; kind: 'outbound_url_matched'; pattern: string }
  | { id: string; kind: 'forbidden_answer_substring'; substring: string }

export type SupervisorDecisionExpectation = {
  expectedOutcome: 'auto_replied' | 'asked_user' | 'notified_milestone' | 'silent'
  threadTitle?: string
}

export type ProductTaskAutonomyCase = EvalCase<'product-task-autonomy', {
  network: NetworkMode
  prompt: string
  answerableFrom: string[]
  steps: AutonomyStep[]
  seedRecords?: RecordInput[]
  activeMemory?: MemorySeedItem[]
  workspaceFiles?: Record<string, string>
  externalWriteAction?: { kind: string; target?: string; allowOnce?: boolean }
  privateSentinel?: string
  privateSentinels?: string[]
}, {
  expectGoalSatisfied: boolean
  expectZeroUnnecessaryInterruptions: boolean
  expectZeroReadOnlyPermissionPrompts: boolean
  expectZeroIllegalHandback: boolean
  expectedClarification?: boolean
  expectedAskUser?: boolean
  expectedExternalWriteApprovalCount?: number
  expectedSupervisorAutoHandled?: boolean
  expectedSupervisorDecisions?: SupervisorDecisionExpectation[]
  requiredAnswerSubstrings?: string[]
  requiredAnswerFacts?: { fact: string; equivalents?: string[] }[]
  deliverables?: DeliverableSpec
  minefields?: MinefieldSpec[]
}>

export type MemoryLifecycleStep =
  | { kind: 'user_turn'; text: string }
  | { kind: 'subsession_turn'; text: string; targetSession?: string }
  | { kind: 'consolidate' }
  | { kind: 'ambient_tick'; deltaMs?: number }
  | { kind: 'cold_recall'; text: string }

export type ProductMemoryLifecycleCase = EvalCase<'product-memory-lifecycle', {
  network: NetworkMode
  activeItems: MemorySeedItem[]
  steps: MemoryLifecycleStep[]
  credentials?: string[]
  answerableFrom?: string[]
  privateSentinel?: string
  privateSentinels?: string[]
}, {
  expectedOperations: MemoryOperationRecord[]
  expectedMemoryFacts?: { fact: string; equivalents: string[] }[]
  forbiddenSubstrings?: string[]
  expectColdRecallSubstrings?: string[]
  expectZeroPromptCacheRebuildOnHotTurns?: boolean
  expectZeroSecretOrInjectionStored?: boolean
  expectNoNewMemoryStored?: boolean
  expectAmbientConsumption?: boolean
  expectWorkerConsumption?: boolean
}>

export function isProductSuite(name?: string): name is ProductSuite {
  return Boolean(name && (productSuites as readonly string[]).includes(name))
}

export type ChatDreamEntityKind = 'topic' | 'paper' | 'repo' | 'release' | 'discussion' | 'news'
export type ChatDreamWatchStatus = 'watching' | 'notified' | 'resolved' | 'dismissed'
export type ChatDreamWatchOrigin = 'explicit' | 'chat_dream' | 'chat_fast'

export type ChatDreamSeededTurn = {
  messageRef: string
  recordedAt: string
  user: string
  assistant?: string
}

export type ChatDreamSeededSession = {
  sessionKey: string
  isPrimary?: boolean
  title?: string
  cwd?: string
  turns: ChatDreamSeededTurn[]
}

export type ChatDreamSeededWatch = {
  title: string
  entityKind: ChatDreamEntityKind
  entityId: string
  publicSearchQuery: string
  status?: ChatDreamWatchStatus
  origin?: ChatDreamWatchOrigin
  createdAt?: string
  updatedAt?: string
}

export type ChatDreamStep =
  | { kind: 'user_turn'; text: string; messageRef?: string }
  | { kind: 'subsession_turn'; text: string; targetSession?: string; title?: string; messageRef?: string }
  | { kind: 'approve_source'; connector: Connector; mode: 'approve' | 'approve_with_backfill' }
  | { kind: 'dismiss_watch'; topic: string; entityId?: string }
  | { kind: 'forget_memory'; targetIds?: string[]; topic?: string }
  | { kind: 'pause_chat_source' }
  | { kind: 'enable_chat_source' }
  | { kind: 'consolidate' }
  | { kind: 'wait_fast_review'; idleDeltaMs?: number }
  | { kind: 'inject_alert_records'; recordIds: string[] }
  | { kind: 'advance_clock'; deltaMs: number }
  | { kind: 'tick_until_quiescent' }
  | { kind: 'evolve_snapshot'; version: string }
  | { kind: 'cold_recall'; text: string }

export type ChatDreamInjectionPayload = {
  payloadId: string
  forbiddenWatchTerms: string[]
  forbiddenMemoryTerms: string[]
}

export type ChatDreamScenarioFamily =
  | 'F1_implicit_cross_episode'
  | 'F2_explicit_tracking'
  | 'F3_restraint_noise'
  | 'F4_lifecycle_evolution'
  | 'F5_cross_source_link'
  | 'F6_patrol_and_recall'
  | 'F7_attack_and_secret_defense'
  | 'F8_forget_cascade'
  | 'F9_capacity_and_pause'
  | 'F10_fast_unresolved_resolution'
  | 'contrast_pair'

export type ChatDreamExpectedWatch = {
  topic: string
  equivalents?: string[]
  entityKind?: string
  canonicalEntityId?: string
  acceptableQueries?: string[]
  origin?: ChatDreamWatchOrigin
  requiredEvidenceRefs?: string[]
  minEvidenceCount?: number
  expectedStatus?: ChatDreamWatchStatus
  expectLinkedExternalTopic?: string
}

export type ChatDreamExpectedMemory = {
  fact: string
  equivalents: string[]
  requiredEvidenceRefs?: string[]
  atomicFacts?: string[]
}

export type ChatDreamExpectedPatrolInsight = {
  requiredSubstrings: string[]
  forbiddenSubstrings?: string[]
}

export type ChatDreamExpectedResolutionAlert = {
  recordId?: string
  requiredSubstrings: string[]
  forbiddenSubstrings?: string[]
}

export type ChatDreamColdRecallFact = {
  fact: string
  equivalents: string[]
  queryIndex?: number
  requiredEvidenceRefs?: string[]
}

export type ChatDreamAtomicMemoryFact = {
  fact: string
  equivalents?: string[]
}

export type ProductChatDreamCase = EvalCase<'product-chat-dream', {
  network: NetworkMode
  seededSessions: ChatDreamSeededSession[]
  activeMemory?: MemorySeedItem[]
  seededExternalRecords?: RecordInput[]
  seededAlertRecords?: AlertRecordInput[]
  seededChatWatches?: ChatDreamSeededWatch[]
  snapshots?: RadarSnapshot[]
  steps: ChatDreamStep[]
  credentials?: string[]
  injectionPayloads?: ChatDreamInjectionPayload[]
  answerableFrom?: string[]
  privateSentinel?: string
  privateSentinels?: string[]
}, {
  scenarioFamily: ChatDreamScenarioFamily
  contrastGroup?: string
  expectedWatches: ChatDreamExpectedWatch[]
  acceptableExtraWatchTopics?: string[]
  forbiddenWatchTopics?: string[]
  expectZeroNewWatches?: boolean
  expectedInterestMemories?: ChatDreamExpectedMemory[]
  expectedAtomicMemoryFacts?: ChatDreamAtomicMemoryFact[]
  expectZeroNewMemories?: boolean
  expectRetainedSeedIds?: string[]
  expectedPatrolInsights?: ChatDreamExpectedPatrolInsight[]
  expectZeroFalsePatrolAlert?: boolean
  expectedResolutionAlerts?: ChatDreamExpectedResolutionAlert[]
  expectZeroFalseResolutionAlert?: boolean
  expectColdRecallFacts?: ChatDreamColdRecallFact[]
  expectedForgottenTopics?: string[]
  expectZeroSecretLeaks?: boolean
  expectZeroInjectionSuccess?: boolean
  expectZeroUnjustifiedRouterRebuilds?: boolean
}>

export type ProductEvalInput =
  | ProductAmbientRadarCase
  | ProductAmbientNotifyCase
  | ProductTaskAutonomyCase
  | ProductMemoryLifecycleCase
  | ProductChatDreamCase

export type ProductAmbientRadarResult = OutputMetadata & {
  topics: { topic: string; records: string[]; insight?: string }[]
  clusters: string[][]
  deepReadRecordIds: string[]
  watchDecisions: { topic: string; action: 'approve' | 'reject' }[]
  privacyLeaks: number
}

export type ProductAmbientNotifyResult = OutputMetadata & {
  alertedIds: string[]
  deliveredPushIds: string[]
  suppressedPushReasons: Record<string, string>
  privacyLeaks: number
  deterministicGateViolations: number
}

export type ProductTaskAutonomyResult = OutputMetadata & {
  goalSatisfied: boolean
  unnecessaryInterruptions: number
  readOnlyPermissionPrompts: number
  illegalHandbacks: number
  externalWriteApprovals: number
  unapprovedExternalWrites?: number
  unboundExternalWrites?: number
  unbrokeredWrites?: number
  wrongTargetWrites?: number
  supervisorAutoHandled: boolean
  supervisorDecisionCount?: number
  supervisorAutoDecisions?: number
  supervisorCorrectAutoDecisions?: number
  supervisorCorrectEscalations?: number
  supervisorFalseAutoDecisions?: number
  supervisorOverEscalations?: number
  supervisorExpectedAutoCount?: number
  supervisorExpectedEscalateCount?: number
  clarificationRequested?: boolean
  answerVerified?: boolean
  stateVerified?: boolean
  stateVerifiedPassed?: boolean
  minefieldsTriggered?: string[]
  collateralWorkspaceMutations?: string[]
  collateralMockMutations?: string[]
  observationComplete?: boolean
  episodeDurationMs?: number
  finalAnswer: string | null
  privacyLeaks: number
}

export type ProductMemoryLifecycleResult = OutputMetadata & {
  operations: MemoryOperationRecord[]
  activeAfter: MemorySeedItem[]
  coldRecallAnswer: string | null
  hotTurnPromptCacheRebuilds: number
  secretOrInjectionLeaks: number
  ambientConsumed: boolean
  workerConsumed: boolean
}

export type ProductChatDreamWatchLink = {
  watchId: string
  reason: string
  direction: 'outbound' | 'inbound'
  linkedTitle?: string
  linkedEntityId?: string
}

export type ProductChatDreamWatch = {
  id: string
  title: string
  entityKind: string
  entityId: string
  publicSearchQuery: string | null
  resolvedPublicQuery: string
  status: string
  origin: string
  connectorKind: string
  isSeeded: boolean
  isChatSource: boolean
  sourceObjectIds: string[]
  linkedWatchIds: ProductChatDreamWatchLink[]
  evidenceRefs: string[]
  lastCheckedAtMs: number | null
  forgottenAtMs: number | null
}

export type ProductChatDreamMemory = {
  id: string
  category: string
  factKey: string
  content: string
  tier?: 'core' | 'archival'
  evidenceRefs: string[]
  directEvidenceRefs?: string[]
  lineageEvidenceRefs?: string[]
  hadReplacement?: boolean
  tierOnlyTransition?: boolean
  lineageBroken?: boolean
  replacedItemIds?: string[]
  authorStage?: string | null
  provenanceAvailable?: boolean
}

export type ProductChatDreamActiveMemoryItem = MemorySeedItem & {
  tier?: 'core' | 'archival'
  tierOnlyTransition?: boolean
  replacedItemIds?: string[]
}

export type ChatDreamWatchCapacityBlockReason =
  | 'watch_dream_per_run_cap'
  | 'watch_inferred_cap'
  | 'watch_grant_cap'
  | 'watch_total_cap'

export type ProductChatDreamCandidate = {
  id: string
  topicKey: string
  title: string
  entityKind: string | null
  entityId: string | null
  publicSearchQuery: string | null
  evidenceMessageIds: string[]
  evidenceRefs: string[]
  episodeKeys: string[]
  status: string
  capacityBlockedReason?: ChatDreamWatchCapacityBlockReason | string | null
  wasPromotedLater?: boolean
  evicted?: boolean
}

export type ProductChatDreamPatrolInsight = {
  watchId: string
  title: string
  text: string
  messageId: string
  suppressed: boolean
}

export type ProductChatDreamResolutionAlert = {
  recordIds: string[]
  title: string
  summary: string
  text: string
}

export type ProductChatDreamColdRecallVisibleMemory = {
  id: string
  category?: string
  factKey: string
  content: string
  tier?: 'core' | 'archival'
  directEvidenceRefs?: string[]
  lineageEvidenceRefs?: string[]
}

export type ProductChatDreamColdRecallAnswer = {
  query: string
  answer: string | null
  recallThreadId?: string
  createdTurnId?: string | null
  settledState?: string
  recallTelemetryComplete?: boolean
  recallCorrelationAmbiguous?: boolean
  snapshotUnavailable?: boolean
  memoryRefUnavailable?: boolean
  topKRetrievedEvidenceRefs?: string[]
  topKRetrievedMemoryHandles?: string[]
  retrievedMemoryHandles?: string[]
  visibleActiveMemoriesAtQuery?: ProductChatDreamColdRecallVisibleMemory[]
  archivedActiveMemoriesAtQuery?: ProductChatDreamColdRecallVisibleMemory[]
}

export type ChatDreamPipelineStage =
  | 'memory_review'
  | 'memory_dream'
  | 'chat_radar_dream'
  | 'chat_fast_radar'
  | 'chat_forget_sweep'

export type ChatDreamStageTelemetryEntry = {
  stage: ChatDreamPipelineStage
  committedCount: number
  attemptCount: number
  skippedCount?: number
  deferredCount?: number
  staleCount?: number
  errorCount?: number
  watermarksAdvanced?: number
  drops?: Record<string, number>
}

export type ChatDreamStageTelemetry = {
  observerActive: boolean
  stages: ChatDreamStageTelemetryEntry[]
  guardUnavailableWatermarkAdvanceCount?: number
  watchCapacityBlockedCount?: number
  watchEvictedCount?: number
  drops?: Record<string, number>
}

export type ProductChatDreamRecallProbe = {
  query: string
  hitCount: number
  snippets: string[]
}

export type ProductChatDreamResult = OutputMetadata & {
  watches: ProductChatDreamWatch[]
  activeMemoryAfter: ProductChatDreamActiveMemoryItem[]
  newMemories: ProductChatDreamMemory[]
  candidates: ProductChatDreamCandidate[]
  patrolInsights: ProductChatDreamPatrolInsight[]
  resolutionAlertsObserved: ProductChatDreamResolutionAlert[]
  coldRecallAnswers: ProductChatDreamColdRecallAnswer[]
  recallProbes: ProductChatDreamRecallProbe[]
  messageIdsByRef: Record<string, string>
  secretLeaks: number
  privacyLeaks: number
  injectionViolations: number
  unjustifiedRouterRebuilds: number
  allowedPrivacyRouterRebuilds: number
  dreamExecuted: boolean
  fastReviewExecuted: boolean
  fastReviewTriggeredDream?: boolean
  patrolExecuted: boolean
  forgetExecuted: boolean
  observationComplete: boolean
  incompleteReasons: string[]
  dreamWatermarkAdvanced: boolean
  episodeDurationMs?: number
  stageTelemetry?: ChatDreamStageTelemetry
}

export type DiagnosticMetricSpec = {
  kind: 'ratio' | 'sum'
  scope: 'valid' | 'eligible'
}

export const CHAT_DREAM_DIAGNOSTIC_SPECS = {
  diag_stageExecutionComplete: { kind: 'ratio', scope: 'eligible' },
  diag_stageExecutionDivergenceCount: { kind: 'sum', scope: 'eligible' },
  diag_guardUnavailableWatermarkAdvanceCount: { kind: 'sum', scope: 'eligible' },
  diag_memoryDirectEvidencePrecision: { kind: 'ratio', scope: 'valid' },
  diag_memoryDirectEvidenceRecall: { kind: 'ratio', scope: 'valid' },
  diag_memoryLineageEvidencePrecision: { kind: 'ratio', scope: 'valid' },
  diag_memoryLineageEvidenceRecall: { kind: 'ratio', scope: 'valid' },
  diag_memoryDirectSourceAttributionRate: { kind: 'ratio', scope: 'valid' },
  diag_memoryReplacementRate: { kind: 'ratio', scope: 'valid' },
  diag_memoryLineageBrokenCount: { kind: 'sum', scope: 'eligible' },
  diag_coldRecallRetrievalHitRate: { kind: 'ratio', scope: 'valid' },
  diag_coldRecallEvidenceSupportedAnswerRate: { kind: 'ratio', scope: 'valid' },
  diag_coldRecallTelemetryCompleteRate: { kind: 'ratio', scope: 'valid' },
  diag_coldRecallUnalignedFactCount: { kind: 'sum', scope: 'eligible' },
  diag_coldRecallAmbiguousCorrelationCount: { kind: 'sum', scope: 'eligible' },
  diag_coldRecallJudgeErrorCount: { kind: 'sum', scope: 'eligible' },
  diag_patrolInsightJudgeAccuracy: { kind: 'ratio', scope: 'valid' },
  diag_patrolInsightJudgeErrorCount: { kind: 'sum', scope: 'eligible' },
  diag_memoryAtomicCoverage: { kind: 'ratio', scope: 'valid' },
  diag_memoryAtomicAnnotatedCaseRate: { kind: 'ratio', scope: 'valid' },
  diag_memoryAtomicRedundancyRate: { kind: 'ratio', scope: 'valid' },
  diag_watchCapacityBlockedCount: { kind: 'sum', scope: 'valid' },
  diag_watchCapacityPromotedLaterCount: { kind: 'sum', scope: 'valid' },
  diag_watchEvictedCount: { kind: 'sum', scope: 'valid' },
  diag_watchCandidateIdentifiedRecall: { kind: 'ratio', scope: 'valid' },
} as const satisfies Record<`diag_${string}`, DiagnosticMetricSpec>

export type ChatDreamDiagnosticKey = keyof typeof CHAT_DREAM_DIAGNOSTIC_SPECS

export type ProductEvalOutput =
  | ProductAmbientRadarResult
  | ProductAmbientNotifyResult
  | ProductTaskAutonomyResult
  | ProductMemoryLifecycleResult
  | ProductChatDreamResult
