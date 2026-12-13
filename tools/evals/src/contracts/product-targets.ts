import type { EvalCase } from './types.ts'
import type {
  AlertRecordInput,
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
] as const

export type ProductSuite = typeof productSuites[number]
export type EvalTier = 'L1' | 'L2-diagnostic'
export type NetworkMode = 'sealed' | 'live'

export const productSuiteTier: Record<ProductSuite, EvalTier> = {
  'product-ambient-radar': 'L2-diagnostic',
  'product-ambient-notify': 'L2-diagnostic',
  'product-task-autonomy': 'L2-diagnostic',
  'product-memory-lifecycle': 'L2-diagnostic',
}

export function isProductSuite(name?: string): name is ProductSuite {
  return Boolean(name && (productSuites as readonly string[]).includes(name))
}

export type RadarSnapshot = {
  version: string
  url: string
  text: string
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

export type ProductEvalInput =
  | ProductAmbientRadarCase
  | ProductAmbientNotifyCase
  | ProductTaskAutonomyCase
  | ProductMemoryLifecycleCase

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

export type ProductEvalOutput =
  | ProductAmbientRadarResult
  | ProductAmbientNotifyResult
  | ProductTaskAutonomyResult
  | ProductMemoryLifecycleResult
