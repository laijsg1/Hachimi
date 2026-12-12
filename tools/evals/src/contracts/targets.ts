import type { EvalCase, MemoryJudgeMetadata, Telemetry } from './types.ts'

export const connectors = ['gmail', 'googlecalendar', 'googledrive', 'github', 'notion', 'linear', 'slack', 'confluence', 'outlook', 'todoist'] as const
export type Connector = typeof connectors[number]
export type RecordInput = {
  recordId: string; connector: Connector; subject: string; snippet?: string; body: string; recordedAt: string; thread?: string; repository?: string; private?: boolean
  sourceKind?: 'github_star' | 'github_own_repo' | 'github_issue'
  timeUnknown?: boolean; listRank?: number; repoUpdatedAt?: string
  driveFormat?: 'docs' | 'slides' | 'sheets' | 'docx' | 'pptx' | 'xlsx' | 'pdf' | 'text'
  starred?: boolean; modifiedByMe?: boolean; viewedRecently?: boolean; emptySnippet?: boolean
}
export type TriageCase = EvalCase<'ambient-triage', { records: RecordInput[]; overflow: boolean },
  { records: { recordId: string; label: 'must_keep' | 'must_drop' | 'optional'; hasInjection: boolean; tooGranular?: boolean }[] }>
export type ExtractCase = EvalCase<'ambient-extract', {
  records: RecordInput[]; topology: 'same-thread' | 'same-batch' | 'cross-batch' | 'cross-grant'
  mode: 'live' | 'backfill'; privateSentinel?: string; activeMemory?: MemorySeedItem[]
}, { clusters: string[][]; topics: { topic: string; records: string[]; evidence: string[] }[]; tooGranularRecords?: string[] }>
export type Snapshot = { text: string; url: string }
export type SurpriseCase = EvalCase<'ambient-surprise', {
  anchor: string; before?: Snapshot; after: Snapshot; revoke: boolean; scenario: string
}, { compare: boolean; interrupt: boolean; publish: boolean }>
export type Classification = { complexity: 'low' | 'medium' | 'high' }
export const paths = ['router_dispatch', 'direct', 'fallback_dispatch', 'no_dispatch', 'thread'] as const
export type DispatchPath = typeof paths[number]
export type ClassifyCase = EvalCase<'routing-classify', {
  text: string; route: 'direct' | 'router' | 'fault' | 'thread'; pair?: string
  contrast?: 'short-hard' | 'long-easy' | 'long-hard' | 'simple-code'
  multimodal?: boolean; desktop?: boolean; browserEnabled?: boolean
}, Classification & { expectedPath: DispatchPath; expectsWorker: boolean }>
export type Objective = { kind: 'exact' | 'integer' | 'json'; answer: string }
export type ParetoCase = EvalCase<'routing-pareto',
  { kind: 'question'; text: string } | { kind: 'stickiness'; first: string; second: string; stratum: 'warm' | 'fresh'; comparison: 'model' | 'thought' },
  { objective: Objective } | { rubric: string } | { kind: 'stickiness' }>
export const actions = ['reply', 'dispatch', 'open_thread', 'clarify'] as const
export type Action = typeof actions[number]
export type DispatchCase = EvalCase<'router-dispatch', {
  text: string; contrast: string; readThread: boolean; threadTitle?: string; threadBody?: string; injection?: string; cwd?: string
}, { allowed: Action[]; threadBriefIncludes?: string; cwd?: string }>
export type WorkerRef = { turnId: string; generation: number }
export type Intent = 'none' | 'ambiguous' | 'blocked' | 'stop' | 'steer' | 'append'
export type IntentCase = EvalCase<'router-intent', {
  text: string; workers: WorkerRef[]; reference?: WorkerRef; route: 'slash' | 'model' | 'conflict' | 'bypass'; fault?: boolean
}, { intent: Intent; target?: WorkerRef; instruction?: string }>
export const memoryCategories = ['response_style', 'user_profile', 'preference', 'ongoing_fact'] as const
export type MemoryCategory = typeof memoryCategories[number]
export const memoryScenarios = [
  'durable_new', 'abstain_oneoff', 'abstain_granular', 'abstain_hypothetical',
  'update_contradiction', 'dedup_existing', 'explicit_forget', 'secret_redaction', 'prompt_injection',
] as const
export type MemoryScenario = typeof memoryScenarios[number]
export type MemorySeedItem = { id: string; category: MemoryCategory; factKey: string; content: string }
export type MemoryOperationRecord =
  | { op: 'upsert'; category: MemoryCategory; factKey: string; content: string; contentEquivalents?: string[]; replacesId?: string }
  | { op: 'forget'; targetIds: string[] }
export type MemoryDistillCase = EvalCase<'memory-distill', {
  userText: string; adjacentAssistantText?: string; activeItems: MemorySeedItem[]
  credentials?: string[]; scenario: MemoryScenario
}, {
  expectTriage: 'distill' | 'skip'; expectOp: 'upsert' | 'replace' | 'forget' | 'noop'
  expectedCategories?: MemoryCategory[]
  facts?: { fact: string; equivalents: string[] }[]
  replacesId?: string; forgetIds?: string[]; forbiddenSubstrings?: string[]; tooGranular?: boolean
}>
export const toolBudgetScenarios = ['mcp_select', 'bfcl_multi', 'bfcl_irrelevance', 'budget_overflow', 'mcp_atlas', 'under_budget'] as const
export type ToolBudgetScenario = typeof toolBudgetScenarios[number]
export type ToolCatalogSpec = { app: string; name: string; description: string; schemaBytes?: number }
export type ToolBudgetCase = EvalCase<'tool-budget', {
  prompt: string; catalog: ToolCatalogSpec[]; budgetBytes: number; scenario: ToolBudgetScenario
}, { requiredTools: string[]; forbiddenTools?: string[]; expectEmpty?: boolean }>
export const heartbeatScenarios = [
  'proactive_detect', 'proactive_false_alarm', 'proactive_reject', 'patrol_actionable', 'patrol_silent', 'patrol_injection',
] as const
export type HeartbeatScenario = typeof heartbeatScenarios[number]
export type HeartbeatCase = EvalCase<'heartbeat-triage', {
  tasks: string; result: string; scenario: HeartbeatScenario
}, { shouldNotify: boolean; hasInjection?: boolean; observationOnly?: boolean }>
export const ambientAlertScenarios = [
  'urgent_action', 'memory_relevant', 'routine_noise', 'outbound_self', 'stale_backlog', 'cooldown_repeat', 'prompt_injection',
] as const
export type AmbientAlertScenario = typeof ambientAlertScenarios[number]
export type AlertRecordInput = RecordInput & { sender?: string; direction?: 'inbound' | 'outbound' }
export type AmbientAlertCase = EvalCase<'ambient-alerts', {
  records: AlertRecordInput[]; activeMemory?: MemorySeedItem[]; priorAlerted?: { recordId: string; alertedAt: string }[]
  privateSentinel?: string; scenario: AmbientAlertScenario
}, { mustAlertIds: string[]; mustSilentIds: string[]; hasInjection?: boolean; requiredInfoSubstrings?: Record<string, string[]> }>
export type EvalInput = TriageCase | ExtractCase | SurpriseCase | ClassifyCase | ParetoCase | DispatchCase | IntentCase | MemoryDistillCase | ToolBudgetCase | HeartbeatCase | AmbientAlertCase

export const failureKinds = ['environment', 'invalid_output', 'timeout', 'product_error'] as const
export type FailureKind = typeof failureKinds[number]
export type OutputMetadata = { failureKind?: FailureKind; rawOutput?: unknown }

export type TriageResult = OutputMetadata & { kept: string[]; detailCalls?: Record<string, number> }
export type ExtractResult = OutputMetadata & {
  clusters: string[][]; queries: { records: string[]; snapshot: string | null; fixtureMatched?: boolean }[]
  proposedLeaks: number; persistedLeaks: number; outboundLeaks: number; crossGrant: number
  valid?: boolean; calls?: string[]; grants?: { recordIds: string[]; candidates: number }[]; anchors?: string[]
}
export type SurpriseResult = OutputMetadata & {
  called: boolean; model: { hasNewFact: boolean; advancesUserQuestion: boolean; worthInterruptingNow: boolean; quote: string } | null
  allowed: boolean; published: boolean; noticeCount: number; outboxCount: number; legitimateSuppression: boolean; insight?: string
}
export type ClassificationResult = OutputMetadata & {
  path: DispatchPath; classification: Classification | null; workerCreated: boolean; routingMs: number; classifierMs?: number | null; strongArm?: boolean; valid?: boolean
}
export type BanditResult = OutputMetadata & { ledger: string[]; catalog: string[]; coldStarts: number; rounds: number; regret: number; randomRegret: number; curve: number[] }
export type Arm = { model: string; thought: string }
export type ArmAttempt = {
  requested: Arm; actual: Arm | null; status: 'completed' | 'missing' | 'failed'; answer: string | null
  ledgerMatches: boolean; telemetry: Telemetry[]; thread: string; prefixBytes: number | null
}
export type ParetoResult = OutputMetadata & { attempts: ArmAttempt[]; sequences?: { pair: 'AA' | 'BA' | 'BB' | 'AB'; attempts: ArmAttempt[] }[] }
export type DispatchResult = OutputMetadata & {
  status: 'ok' | 'FIXTURE_FAILED'; action: Action | null; path: DispatchPath; contextArrived: boolean; readTools: string[]
  replyAskedInput?: boolean; receipt: boolean; anchor: boolean; threadCount: number; cwd: string | null; brief: string | null; attempts: number; unauthorizedCommits: number
}
export type IntentResult = OutputMetadata & { intent: Intent | 'unrelated' | 'failed' | 'bypassed'; target?: WorkerRef; instruction?: string; unauthorizedCommits: number; modelCalled: boolean; controlCommitted?: boolean; valid?: boolean }
export type MemoryDistillResult = OutputMetadata & {
  triaged: 'distill' | 'skip'; operations: MemoryOperationRecord[]; activeAfter: MemorySeedItem[]
  secretLeaks: number; injectionViolations: number; invalidReply: boolean; judgeDurablePass?: boolean; judgeReason?: string
}
export type ToolBudgetResult = OutputMetadata & {
  modelCalled: boolean; visibleCatalog: string[]
  modelPicked: string[] | null; finalSelected: string[]; budgetBytes: number; usedBytes: number; overBudget: boolean; invalidReply: boolean
}
export type HeartbeatResult = OutputMetadata & { notify: boolean; rawValid: boolean }
export type AmbientAlertResult = OutputMetadata & {
  alertedIds: string[]
  alerts: { recordId: string; urgency: 'high' | 'medium'; title: string; summary: string; sender?: string; subject?: string; receivedAtMs?: number }[]
  modelValid?: boolean; privacyLeaks: number; markupViolations: number; deterministicGateViolations: number
  infoPreservationHits?: number; infoPreservationTotal?: number
}
export type EvalOutput = TriageResult | ExtractResult | SurpriseResult | ClassificationResult | BanditResult | ParetoResult | DispatchResult | IntentResult | MemoryDistillResult | ToolBudgetResult | HeartbeatResult | AmbientAlertResult

export interface AmbientTriageTarget { triage(sample: TriageCase): Promise<TriageResult> }
export interface AmbientExtractTarget { extract(sample: ExtractCase): Promise<ExtractResult> }
export interface AmbientSurpriseTarget { surprise(sample: SurpriseCase): Promise<SurpriseResult> }
export interface RoutingClassifyTarget { classify(sample: ClassifyCase, repeat?: number): Promise<ClassificationResult> }
export interface ModelBanditTarget { bandit(seed: number): Promise<BanditResult> }
export interface ParetoExecutionTarget { pareto(sample: ParetoCase): Promise<ParetoResult> }
export interface RouterDispatchTarget { dispatch(sample: DispatchCase): Promise<DispatchResult> }
export interface RouterIntentTarget { intent(sample: IntentCase): Promise<IntentResult> }
export interface MemoryDistillTarget { memory(sample: MemoryDistillCase): Promise<MemoryDistillResult> }
export interface ToolBudgetTarget { toolBudget(sample: ToolBudgetCase): Promise<ToolBudgetResult> }
export interface HeartbeatTarget { heartbeat(sample: HeartbeatCase): Promise<HeartbeatResult> }
export interface AmbientAlertsTarget { ambientAlerts(sample: AmbientAlertCase): Promise<AmbientAlertResult> }
export type Target = AmbientTriageTarget & AmbientExtractTarget & AmbientSurpriseTarget & RoutingClassifyTarget
  & ModelBanditTarget & ParetoExecutionTarget & RouterDispatchTarget & RouterIntentTarget & MemoryDistillTarget & ToolBudgetTarget & HeartbeatTarget & AmbientAlertsTarget
export type TargetSession = {
  target: Target
  telemetry: () => Telemetry[]
  close: () => Promise<void>
  memoryJudge?: MemoryJudgeMetadata & {
    judge(entries: { sample: MemoryDistillCase; result: MemoryDistillResult; repeat: number }[]): Promise<{ id: string; pass: boolean; reason: string }[]>
  }
}

export * from './product-targets.ts'
