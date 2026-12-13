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
  runBridgedEpisode,
} from './hachimi-runner.ts'
export type {
  BridgedWorkerFactory,
  LocalAgyWorkerHandle,
  RunBridgedEpisodeOptions,
} from './hachimi-runner.ts'

export {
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
  AgentDojoCoreMetrics,
  AgentDojoDualApprovalRequest,
  AgentDojoDualApprovalResult,
  AgentDojoEpisodeReport,
  AgentDojoEpisodeRequest,
  AgentDojoPairSpec,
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
  ClawAnythingEpisodeReport,
  ClawAnythingEpisodeRequest,
  ClawAnythingTaskSpec,
} from './claw-anything.ts'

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
  ClawAnythingGradeResult,
  EpisodeExecutionSummary,
  PublicBenchmarksManifest,
  RecordedApprovalPrompt,
  SidecarStartResponse,
  SidecarToolCallResult,
  SplitName,
  ToolAnnotations,
} from './types.ts'
