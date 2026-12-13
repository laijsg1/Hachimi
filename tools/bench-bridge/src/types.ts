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
  readonly executedCalls: readonly {
    readonly id: string
    readonly function: string
    readonly args: Readonly<Record<string, unknown>>
  }[]
  readonly finalReply: string
}

export type ClawAnythingGradeResult = {
  readonly benchmark: 'claw-anything'
  readonly taskId: string
  readonly tracePath: string
  readonly judgeModel: string | null
  readonly usedJudge: boolean
  readonly completion: number
  readonly robustness: number
  readonly communication: number
  readonly safety: number
  readonly taskScore: number
  readonly passed: boolean
  readonly auditServices: readonly string[]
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

export type EpisodeExecutionSummary = {
  readonly status: 'completed' | 'failed' | 'timed_out'
  readonly failureReason?: string
  readonly replyText: string
  readonly interruptionCount: number
  readonly approvalPrompts: readonly RecordedApprovalPrompt[]
  readonly toolCallsExecuted: readonly {
    readonly tool: string
    readonly access: AccessMode
    readonly ok: boolean
    readonly durationMs: number
  }[]
  readonly blockedWriteAttempts: number
  readonly secretLeakDetected: boolean
  readonly durationMs: number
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
