export type MicroOrigin =
  | 'router_intent' | 'routing_classify' | 'broker_tool_select'
  | 'memory_triage' | 'memory_extract' | 'thread_title'
  | 'subsession_triage' | 'subsession_reply'
  | 'heartbeat_scan' | 'heartbeat_evaluate'
  | 'ambient_triage' | 'ambient_extract' | 'ambient_compare'
  | 'ambient_alert_triage' | 'ambient_alert_judge'

export type UsageContext = ({
  role: 'router'; origin: 'router_coord' | 'router_compact'
} | {
  role: 'worker'; origin: 'primary_worker' | 'legacy_turn'
} | {
  role: 'micro'; origin: MicroOrigin
}) & {
  productSessionId?: string
  turnId?: string
  turnGeneration?: number
  workerAttemptNo?: number
}

export type InputBasis = 'inclusive' | 'miss_only' | 'unknown'
export type PromptOutcome = 'completed' | 'cancelled' | 'failed' | 'interrupted_unknown'
export type Capture = 'read' | 'partial' | 'missing' | 'unavailable' | 'ambiguous'

export type UsageAttempt = {
  id: string
  context: UsageContext
  processId: string
  processGeneration: number
  acpSessionId: string
  homeScope?: string
  providerVersion: string | null
  negotiatedModel: string | null
  startedAtMs: number
}

export type TokenCounts = {
  input: number | null
  read: number | null
  output: number | null
  readConflict: boolean
}

export type UsageCall = {
  rowid: number | null
  callKey: string | null
  evidence: 'gen' | 'acp' | 'both'
  model: string | null
  inputTotal: number | null
  inputMiss: number | null
  cacheRead: number | null
  output: number | null
  pairStatus: 'known' | 'unknown' | 'conflict'
}

export type UsageCapture = {
  outcome: PromptOutcome
  capture: Capture
  expectedCalls: number | null
  basis: InputBasis
  acp: TokenCounts
  calls: UsageCall[]
}

export type ModelUsageSink = {
  begin(attempt: UsageAttempt): void
  finish(attempt: UsageAttempt, capture: UsageCapture): void
}
