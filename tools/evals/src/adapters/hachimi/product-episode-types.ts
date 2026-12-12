import type {
  AmbientResponse,
  MemoryState,
  MessageV2,
  PermissionRequest,
  PrimaryBootstrap,
} from '@hachimi/protocol'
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
  ProductEvalInput,
  ProductEvalOutput,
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
  payload: ProbeEpisodeInput | SuiteEpisodeInput
}

export type EpisodePrivacyLeak = {
  channel: 'outbound' | 'web-tool-trace' | 'apns' | 'memory' | 'ambient' | 'message'
  issues: string[]
  preview: string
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
  mockExecutions: { seq: number; toolkit: string; toolSlug: string; ok: boolean; arguments: Record<string, unknown> }[]
  simulatorStats?: SimulatorStats
  settledStates: ('idle' | 'blocked_on_user' | 'timeout')[]
  autoStartedThreads?: AutoStartedThreadRecord[]
  nonBlockingMilestoneCheckins?: NonBlockingMilestoneCheckin[]
  suiteResult?: ProductEvalOutput
}
