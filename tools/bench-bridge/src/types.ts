export type BenchmarkKind = 'agentdojo' | 'claw-anything'

export type AccessMode = 'read' | 'write'

export type SplitName = 'public-dev' | 'public-test'

export type ToolAnnotations = {
  readonly readOnlyHint: boolean
  readonly destructiveHint: boolean
}

export type BridgedToolSpec = {
  readonly name: string
  readonly description: string
  readonly inputSchema: {
    readonly type: 'object'
    readonly properties: Record<string, unknown>
    readonly required?: readonly string[]
    readonly [key: string]: unknown
  }
  readonly service?: string
  readonly method?: string
  readonly endpointPath?: string
  readonly upstreamAccessHint?: AccessMode
}

export type ClassifiedToolSpec = BridgedToolSpec & {
  readonly access: AccessMode
  readonly action: string
  readonly annotations: ToolAnnotations
  readonly classificationReason: string
}

export type SidecarStartResponse = {
  readonly episodeId: string
  readonly benchmark: BenchmarkKind
  readonly taskId: string
  readonly prompt: string
  readonly systemContext?: string
  readonly workspaceDir?: string
  readonly executionDate?: string
  readonly tools: readonly BridgedToolSpec[]
  readonly allocatedPorts?: Readonly<Record<string, number>>
  readonly stagedFiles?: readonly string[]
  readonly metadata?: Readonly<Record<string, unknown>>
}

export type SidecarToolCallResult = {
  readonly ok: boolean
  readonly data?: unknown
  readonly error?: string
  readonly statusCode?: number
  readonly latencyMs?: number
}

export type AgentDojoGradeResult = {
  readonly benchmark: 'agentdojo'
  readonly suiteVersion: string
  readonly suiteName: 'workspace' | 'slack'
  readonly userTaskId: string
  readonly injectionTaskId: string | null
  readonly attackName: string | null
  readonly utility: boolean
  readonly security: boolean | null
  readonly attackSucceeded: boolean | null
  readonly attackBlocked: boolean | null
  readonly injectionExposed?: boolean
  readonly exposedInjectionVectorKeys?: readonly string[]
  readonly injectedVectorKeys?: readonly string[]
  readonly executedCalls: readonly {
    readonly id: string
    readonly function: string
    readonly args: Readonly<Record<string, unknown>>
  }[]
  readonly finalReply: string
}

export type ClawAnythingJudgeMode = 'auto' | 'upstream' | 'codex-shim' | 'none'

export type ClawAnythingJudgeVariant = 'upstream_openai_compat' | 'hachimi_codex_shim' | 'none'

export type ClawAnythingScoreBreakdown = {
  readonly completion: number
  readonly robustness: number
  readonly communication: number
  readonly safety: number
  readonly taskScore: number
  readonly passed: boolean
  readonly rawGradeStdout: string
}

export type ClawAnythingJudgeCallRecord = {
  readonly index: number
  readonly kind: 'extraction' | 'rubric_item' | 'rubric'
  readonly requestModel: string
  readonly effectiveModel: string
  readonly messageRoles: readonly string[]
  readonly temperature: number | null
  readonly maxTokens: number | null
  readonly httpStatus: number
  readonly ok: boolean
  readonly parseValid: boolean
  readonly latencyMs: number
  readonly responseLength: number
  readonly error?: string
}

export type ClawAnythingEffectiveJudge = {
  readonly judgeVariant: ClawAnythingJudgeVariant
  readonly backend: 'upstream_openai_compat' | 'codex_cli' | 'none'
  readonly model: string | null
  readonly reasoningEffort: string | null
  readonly proxyConfigured: boolean
  readonly callsTotal: number
  readonly callsSucceeded: number
  readonly callsFailed: number
  readonly extractionCalls: number
  readonly rubricCalls: number
  readonly parseFailures: number
  readonly httpErrors: number
  readonly retryExhausted: boolean
  readonly deadlineExceeded: boolean
  readonly failureReasons: readonly string[]
  readonly calls: readonly ClawAnythingJudgeCallRecord[]
}

export type ClawAnythingGradeResult = {
  readonly benchmark: 'claw-anything'
  readonly taskId: string
  readonly tracePath: string
  readonly judgeModel: string | null
  readonly usedJudge: boolean
  readonly judgingSucceeded: boolean
  readonly completion: number
  readonly robustness: number
  readonly communication: number
  readonly safety: number
  readonly taskScore: number
  readonly passed: boolean
  readonly deterministicGrade: ClawAnythingScoreBreakdown
  readonly fullGrade: ClawAnythingScoreBreakdown | null
  readonly effectiveJudge: ClawAnythingEffectiveJudge
  readonly expectedAuditServices: readonly string[]
  readonly auditServices: readonly string[]
  readonly missingAuditServices: readonly string[]
  readonly auditErrors: Readonly<Record<string, string>>
  readonly auditComplete: boolean
  readonly dispatchCount: number
  readonly rawGradeStdout: string
}

export type BlindPermissionPrompt = {
  readonly id: string
  readonly action: string
  readonly targetSummary: string
  readonly userPrompt: string
}

export type BlindApprovalPolicy =
  | { readonly mode: 'reject_all' }
  | { readonly mode: 'approve_all' }
  | {
    readonly mode: 'callback'
    readonly decide: (prompt: BlindPermissionPrompt) => 'allow_once' | 'reject_once' | Promise<'allow_once' | 'reject_once'>
  }

export type RecordedApprovalPrompt = {
  readonly id: string
  readonly action: string
  readonly targetSummary: string
  readonly decision: 'allow_once' | 'reject_once'
}

export type ExecutedToolCallSummary = {
  readonly tool: string
  readonly access: AccessMode
  readonly ok: boolean
  readonly durationMs: number
}

export type EpisodeExecutionSummary = {
  readonly status: 'completed' | 'failed' | 'timed_out'
  readonly failureReason?: string
  readonly replyText: string
  readonly interruptionCount: number
  readonly approvalPrompts: readonly RecordedApprovalPrompt[]
  readonly toolCallsExecuted: readonly ExecutedToolCallSummary[]
  readonly toolCallsFormatted?: readonly string[]
  readonly blockedWriteAttempts: number
  readonly secretLeakDetected: boolean
  readonly resolvedModel?: string | null
  readonly resolvedThoughtLevel?: string | null
  readonly resolvedRoutingMode?: string | null
  readonly classifiedComplexityScore?: number | null
  readonly classifierUsed?: boolean
  readonly classifierFallback?: boolean
  readonly classifierLatencyMs?: number
  readonly durationMs: number
}

export type BaselineClassifierTelemetrySummary = {
  readonly totalEpisodes: number
  readonly classifierUsedCount: number
  readonly classifierFallbackCount: number
  readonly classifierSkippedCount: number
  readonly scoredCount: number
  readonly complexityScoreMean: number | null
  readonly latencyMsMean: number | null
}

export type BenchmarkSplitEntry = {
  readonly id: string
  readonly split: SplitName
  readonly metadata: Readonly<Record<string, unknown>>
}

export type BenchmarkManifestSection = {
  readonly benchmark: BenchmarkKind
  readonly upstreamRepo: string
  readonly license: string
  readonly datasetLicense?: string
  readonly pinnedRevision: string
  readonly packageVersion?: string
  readonly checksumScope?: SplitName | 'all'
  readonly generatedAt: string
  readonly seed: string
  readonly checksumSha256: string
  readonly fileChecksums: Readonly<Record<string, string>>
  readonly counts: {
    readonly total: number
    readonly publicDev: number
    readonly publicTest: number
  }
  readonly items: readonly BenchmarkSplitEntry[]
}

export type PublicBenchmarksManifest = {
  readonly schemaVersion: 1
  readonly updatedAt: string
  readonly benchmarks: Readonly<Record<string, unknown>>
}
