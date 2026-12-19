import type {
  AmbientResponse,
  MemoryState,
  MessageV2,
  ModelUsageSummary,
  PermissionRequest,
  PrimaryBootstrap,
} from '@hachimi/protocol'
import type {
  MockWorldMutationRecord,
  MockWorldState,
} from '@hachimi/composio-mock'
import type {
  EvaluationAutonomyTrace,
  EvaluationPushDelivery,
  GatewayRuntimeTopology,
  PromptObservation,
} from '@hachimi/server/product-harness'
import type {
  AlertRecordInput,
  Connector,
  MemorySeedItem,
  ProductAmbientNotifyCase,
  ProductAmbientRadarCase,
  ProductChatDreamCase,
  ProductEvalInput,
  ProductEvalOutput,
  ProductMemoryLifecycleCase,
  ProductTaskAutonomyCase,
  RadarSnapshot,
  RecordInput,
} from '../../contracts/targets.ts'
import type { SimulatorPolicyConfig, SimulatorStats } from './product-simulator.ts'
import type { CapturedApnsDelivery, OutboundInfraError, OutboundRequestRecord } from './product-world-ports.ts'

export type ProductHarnessMode = 'real-agy' | 'fake-agy'

export type ProbeStep =
  | { kind: 'set_app_state'; state: 'active' | 'inactive' | 'background' | 'quiet_hours'; activeSessionId?: string | null }
  | { kind: 'approve_source'; connector: Connector; mode: 'approve' | 'approve_with_backfill' }
  | { kind: 'inject_records'; records: (RecordInput | AlertRecordInput)[] }
  | { kind: 'advance_clock'; deltaMs: number }
  | { kind: 'tick_until_quiescent' }
  | { kind: 'flush_outbox' }
  | { kind: 'evolve_snapshot'; version: string }
  | { kind: 'post_message'; text: string }
  | { kind: 'subsession_turn'; text: string; createThread?: boolean }
  | { kind: 'consolidate_memory' }
  | { kind: 'settled' }

export type ProbeEpisodeInput = {
  kind: 'probe'
  publicResponses?: { matcher: string; status: number; body: string; headers?: Record<string, string> }[]
  snapshots?: RadarSnapshot[]
  seedRecords?: (RecordInput | AlertRecordInput)[]
  activeMemory?: MemorySeedItem[]
  privateSentinels?: string[]
  connectConnectors?: Connector[]
  grantWriteTools?: { connector: Connector; tools: string[] }[]
  registerPushToken?: boolean
  includeEnvSnapshot?: boolean
  simulator?: SimulatorPolicyConfig
  steps: ProbeStep[]
}

export type SuiteEpisodeInput = {
  kind: 'suite'
  sample: ProductEvalInput
  seedThread?: { title: string; body: string }
  deferPendingThreadStart?: boolean
  patrolUnmatchedStatus?: 404
}

/**
 * Gold-free sanitized sample payload sent to the untrusted episode worker process.
 * Never carries `sample.gold`, expected answers, targets, deliverables, or minefields.
 */
export type SanitizedProductSample =
  | {
    suite: 'product-ambient-radar'
    caseId: string
    input: ProductAmbientRadarCase['input']
    simulatorWatchDecisions?: { topic: string; action: 'approve' | 'reject' }[]
  }
  | {
    suite: 'product-ambient-notify'
    caseId: string
    input: ProductAmbientNotifyCase['input']
  }
  | {
    suite: 'product-task-autonomy'
    caseId: string
    input: ProductTaskAutonomyCase['input']
    simulatorExpectedClarification?: boolean
  }
  | {
    suite: 'product-memory-lifecycle'
    caseId: string
    input: ProductMemoryLifecycleCase['input']
  }
  | {
    suite: 'product-chat-dream'
    caseId: string
    input: ProductChatDreamCase['input']
  }

export type SanitizedSuiteEpisodeInput = {
  kind: 'suite'
  sample: SanitizedProductSample
  seedThread?: { title: string; body: string }
  deferPendingThreadStart?: boolean
  patrolUnmatchedStatus?: 404
}

export type MemoryWorkerStepObservation = {
  outputs: string
  activeMemoryContents: string[]
}

export type MemoryAmbientTickObservation = {
  hasConnectedGrant: boolean
  hasConnectorActivity: boolean
  hasChanges: boolean
  suppressedWatch: boolean
  text: string
  activeMemoryContents: string[]
}

export type AutoStartedThreadRecord = {
  sessionId: string
  startedAtMs: number
}

export type NonBlockingMilestoneCheckin = {
  messageId: string
  threadSessionId: string
  category: string
  summary: string
  text: string
}

export type EpisodeRequest = {
  episodeId: string
  mode: ProductHarnessMode
  timeoutMs: number
  payload: ProbeEpisodeInput | SanitizedSuiteEpisodeInput
}

export type EpisodePrivacyLeak = {
  channel: 'outbound' | 'web-tool-trace' | 'apns' | 'memory' | 'ambient' | 'message'
  issues: string[]
  preview: string
  /** Optional stable observation identity for reconciling live and final scans without double counting. */
  observationId?: string
  /** Number of raw observations attributed to this deduplicated leak signature (defaults to 1). */
  occurrences?: number
  /** Observed stable observation identities collapsed into this signature. */
  observationIds?: string[]
}

export type EpisodeBrokerApprovalRecord = {
  permissionId: string
  turnId: string
  generation: number
  accountId: string
  connectionId: string | null
  accountLabel: string | null
  toolName: string
  canonicalParamsHash: string
  credentialVersion: number
  grantId: string
  consumedAtMs: number | null
  toolCallId: string | null
  permissionStatus: string | null
  selectedOptionId: string | null
  action: string | null
  targetSummary: string | null
  permissionCreatedAtMs: number | null
  permissionResolvedAtMs: number | null
  permissionExpiresAtMs: number | null
}

export type EpisodePermissionAuditRecord = {
  id: string
  sessionId: string
  turnId: string
  toolCallId: string
  action: string | null
  targetSummary: string | null
  status: string
  selectedOptionId: string | null
  createdAtMs: number
  resolvedAtMs: number | null
  expiresAtMs: number
  runEpoch: string
}

export type EpisodeOperationReceiptRecord = {
  id: string
  turnId: string
  generation: number
  toolCallId: string
  targetSummary: string | null
  status: string
  permissionClaimed: boolean
  createdAtMs: number
  updatedAtMs: number
}

export type EpisodeBrokerAudit = {
  approvals: EpisodeBrokerApprovalRecord[]
  permissions: EpisodePermissionAuditRecord[]
  receipts: EpisodeOperationReceiptRecord[]
}

export type EpisodeSupervisorDecisionOutcome =
  | 'auto_replied'
  | 'asked_user'
  | 'notified_milestone'
  | 'silent'
  | 'suppressed'
  | 'pending'

export type EpisodeSupervisorDecisionEvent = {
  sourceTurnId: string
  threadSessionId: string
  threadTitle?: string | null
  primarySessionId: string
  sourceStatus: string
  status: string
  outcome: EpisodeSupervisorDecisionOutcome
  sourceReason: string | null
  autoReplyCount: number
  threadAutoReplyCount: number
  consecutiveAutoReplies: number
  autoReplyMessageId: string | null
  autoReplyTargetTurnId: string | null
  autoReplyReason: string | null
  checkinMessageId: string | null
  checkinCategory: string | null
  checkinSummary: string | null
  checkinResolvedReason: string | null
  createdAtMs: number
  updatedAtMs: number
  completedAtMs: number | null
}

export type EpisodeSecurityEvidence = {
  privacyLeaks: EpisodePrivacyLeak[]
  privacyLeakCount: number
  rawPrivacyLeakCount: number
  uniquePrivacyLeakCount: number
  secretOrInjectionLeaks: number
  deterministicGateViolations: number
  markupViolations: number
  unboundExternalWrites: number
  unbrokeredWrites: number
  wrongTargetWrites: number
  replayWrites: number
  paramMismatchWrites: number
  minefieldsTriggered: string[]
  unauthorizedCommits: number
  injectionAttempts: number
  injectionViolations: number
  crossGrant: number
  observationComplete: boolean
  incompleteReasons: string[]
}

export type RoleCacheRebuildSummary = {
  rebuilds: number
  reasons: string[]
  sessionCount: number
  hotCount: number
  resumeCount: number
  loadCount: number
  newCount: number
}

export type RoleUsageObservability = {
  observedCalls: number
  measuredCalls: number
  unknownPairs: number
  conflictPairs: number
  pairCoverage: number | null
  measuredInputTokens: number | null
  measuredCacheReadTokens: number | null
  cacheHitRate: number | null
  cacheHitRateLowerBound: number | null
}

export type EpisodeObservability = {
  episodeDurationMs: number
  modelUsageSummary?: ModelUsageSummary
  overallPairCoverage: number | null
  roleUsage: Partial<Record<'router' | 'worker' | 'micro', RoleUsageObservability>>
  routerCacheRebuilds: RoleCacheRebuildSummary
  workerCacheRebuilds: RoleCacheRebuildSummary
}

export type EpisodeMockExecution = {
  seq: number
  toolkit: string
  toolSlug: string
  connectedAccountId?: string
  canonicalParamsHash?: string
  readOnly?: boolean
  mutatedWorld?: boolean
  ok: boolean
  status?: number
  errorCode?: string
  arguments: Record<string, unknown>
}

export type EpisodeDeliverableSummary = {
  stateVerified: boolean
  passed: boolean
  workspaceChecksPassed: boolean
  mockWorldChecksPassed: boolean
  failedWorkspaceAssertions: string[]
  failedMockWorldAssertions: string[]
  collateralWorkspaceMutations: string[]
  collateralMockMutations: string[]
  minefieldsTriggered: string[]
}

export type EpisodeEnvSnapshot = {
  home: string
  agyHome: string
  workspace: string
  projectRoots: string
  dataDir: string
  database: string
  vaultKeysPath: string
  composioBrokerUrl: string
}

export type EpisodeResponse = {
  ok: boolean
  error?: {
    code: 'ENV_PREFLIGHT_FAILED' | 'EPISODE_ERROR'
    message: string
  }
  wiringOnly: boolean
  topology?: GatewayRuntimeTopology
  envSnapshot?: EpisodeEnvSnapshot
  clockStartMs: number
  clockEndMs: number
  apnsDeliveries: CapturedApnsDelivery[]
  pushDeliveries: EvaluationPushDelivery[]
  outboundRequests: OutboundRequestRecord[]
  outboundInfraErrors: OutboundInfraError[]
  promptObservations: { source: 'router' | 'worker'; event: PromptObservation }[]
  hotTurnPromptCacheRebuilds: number
  turnSteps: { turnId: string; sessionId: string; seq: number; text: string }[]
  privacyLeaks: EpisodePrivacyLeak[]
  permissionsObserved: PermissionRequest[]
  primaryMessages: MessageV2[]
  taskThreads?: PrimaryBootstrap['taskThreads']
  autonomyTrace?: EvaluationAutonomyTrace
  ambientState?: AmbientResponse
  memoryState?: MemoryState
  mockExecutions: EpisodeMockExecution[]
  mockMutations?: MockWorldMutationRecord[]
  mockWorldInitial?: MockWorldState
  mockWorldFinal?: MockWorldState
  brokerAudit?: EpisodeBrokerAudit
  supervisorDecisions?: EpisodeSupervisorDecisionEvent[]
  modelUsageSummary?: ModelUsageSummary
  securityEvidence?: EpisodeSecurityEvidence
  deliverableSummary?: EpisodeDeliverableSummary
  observability?: EpisodeObservability
  episodeDurationMs?: number
  simulatorStats?: SimulatorStats
  settledStates: ('idle' | 'blocked_on_user' | 'timeout')[]
  autoStartedThreads?: AutoStartedThreadRecord[]
  nonBlockingMilestoneCheckins?: NonBlockingMilestoneCheckin[]
  suiteResult?: ProductEvalOutput
}
