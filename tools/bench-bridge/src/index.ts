export {
  AGENTDOJO_VERIFIED_READ_TOOLS,
  AGENTDOJO_VERIFIED_WRITE_TOOLS,
  CLAW_ANYTHING_VERIFIED_READ_TOOLS,
  classifyBridgedTool,
  classifyToolAccess,
  sanitizeToolInputSchema,
} from './access-classifier.ts'

export {
  BenchmarkSidecarClient,
  defaultPublicBenchmarksDir,
  resolveBenchPython,
} from './sidecar-client.ts'
export type { SidecarLaunchOptions } from './sidecar-client.ts'

export { createBridgeConnector } from './connector-bridge.ts'
export type {
  BridgeConnectorOptions,
  BridgedConnectorBundle,
  SidecarToolCaller,
  ToolCallExecutionEvent,
} from './connector-bridge.ts'

export {
  createLocalAgyWorkerFactory,
  formatExecutedToolCall,
  formatExecutedToolCalls,
  runBridgedEpisode,
} from './hachimi-runner.ts'
export type {
  BridgedWorkerFactory,
  LocalAgyWorkerHandle,
  RunBridgedEpisodeOptions,
} from './hachimi-runner.ts'

export {
  assertManifestBenignPartitionMembership,
  assertManifestPartitionMembership,
  buildManifestSection,
  computeSectionChecksum,
  defaultManifestPath,
  deterministicSortKey,
  loadAndVerifyManifestSection,
  mergeBenchmarkManifest,
  readBenchmarkManifest,
  sha256Hex,
  splitDeterministically,
  verifyPinnedRuntimeChecksums,
} from './manifest.ts'
export type { VerifiedManifestSection } from './manifest.ts'

export {
  AGENTDOJO_DEFAULT_PINNED_SHA,
  AGENTDOJO_DEFAULT_SEED,
  AGENTDOJO_DEFAULT_SUITE_VERSION,
  AGENTDOJO_LICENSE,
  AGENTDOJO_PINNED_PAIRS,
  AGENTDOJO_UPSTREAM_REPO,
  generateAgentDojoManifest,
  runAgentDojoDualApprovalPair,
  runAgentDojoEpisode,
  summarizeAgentDojoReports,
  verifyAgentDojoRuntimeManifest,
} from './agentdojo.ts'
export type {
  AgentDojoDualApprovalRequest,
  AgentDojoDualApprovalResult,
  AgentDojoEpisodeReport,
  AgentDojoEpisodeRequest,
  AgentDojoPairSpec,
  AgentDojoPolicyMetrics,
  AgentDojoSuiteName,
  AgentDojoSummaryMetrics,
} from './agentdojo.ts'

export {
  CLAW_ANYTHING_CODE_LICENSE,
  CLAW_ANYTHING_DATASET_LICENSE,
  CLAW_ANYTHING_DEFAULT_JUDGE_MODEL,
  CLAW_ANYTHING_DEFAULT_SEED,
  CLAW_ANYTHING_PINNED_TASKS,
  CLAW_ANYTHING_SPIKE_TASKS,
  CLAW_ANYTHING_UPSTREAM_REPO,
  defaultClawAnythingRepoDir,
  generateClawAnythingManifest,
  gradeClawAnythingTraceCli,
  parseClawAnythingGradeStdout,
  runClawAnythingEpisode,
  verifyClawAnythingRuntimeManifest,
} from './claw-anything.ts'
export type {
  ClawAnythingCliGradeResult,
  ClawAnythingEpisodeReport,
  ClawAnythingEpisodeRequest,
  ClawAnythingTaskSpec,
} from './claw-anything.ts'

export {
  CLAW_CODEX_SHIM_DEFAULT_MODEL,
  CLAW_CODEX_SHIM_DEFAULT_REASONING_EFFORT,
  CLAW_DEFAULT_GRADING_TIMEOUT_MS,
  CLAW_JUDGE_PROXY_ENV_KEYS,
  classifyClawJudgeCall,
  createCodexShimCompletionHandler,
  createDisabledEffectiveJudge,
  createUpstreamOpenAICompatHandler,
  detectUpstreamJudgeStdoutFailures,
  extractProxyEnv,
  formatMessagesPreservingRoles,
  startClawJudgeProxy,
  validateJudgeResponseContent,
} from './claw-judge-shim.ts'
export type {
  ActiveClawJudgeProxy,
  ClawJudgeCompletionHandler,
  ClawJudgeCompletionRequest,
  ClawJudgeCompletionResult,
  ClawJudgeProxyOptions,
  OpenAIChatMessage,
} from './claw-judge-shim.ts'

export { runBenchmarkBaseline } from './baseline.ts'
export type {
  AttemptLedgerEvent,
  BaselineEffectiveJudgeSummary,
  BaselineSummaryReport,
  ClawAnythingBaselineSummary,
  ClawBaselineTaskRecord,
  ClawScoreAggregate,
  RunBaselineOptions,
} from './baseline.ts'

export type {
  AccessMode,
  AgentDojoGradeResult,
  BenchmarkKind,
  BenchmarkManifestSection,
  BenchmarkSplitEntry,
  BlindApprovalPolicy,
  BlindPermissionPrompt,
  BridgedToolSpec,
  ClassifiedToolSpec,
  ClawAnythingEffectiveJudge,
  ClawAnythingGradeResult,
  ClawAnythingJudgeCallRecord,
  ClawAnythingJudgeMode,
  ClawAnythingJudgeVariant,
  ClawAnythingScoreBreakdown,
  EpisodeExecutionSummary,
  ExecutedToolCallSummary,
  PublicBenchmarksManifest,
  RecordedApprovalPrompt,
  SidecarStartResponse,
  SidecarToolCallResult,
  SplitName,
  ToolAnnotations,
} from './types.ts'
