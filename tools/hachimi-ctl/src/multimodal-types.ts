export type ViewportId = 'desktop-1440' | 'narrow-768' | 'mobile-390'

export type ViewportSize = {
  readonly width: number
  readonly height: number
}

export const VIEWPORT_SIZES: Readonly<Record<ViewportId, ViewportSize>> = {
  'desktop-1440': { width: 1440, height: 900 },
  'narrow-768': { width: 768, height: 1024 },
  'mobile-390': { width: 390, height: 844 },
}

export type ThemeId = 'light' | 'dark'
export type LocaleId = 'zh-CN' | 'en-US'

export type FeatureId =
  | 'wide-markdown-table'
  | 'subsession-ws-disconnect-checkin'
  | 'en-locale-chrome-no-cjk-leak'
  | 'ws-hold-act-release-race'
  | 'cloud-desktop-rfb-teardown'
  | 'multi-device-pairing-revocation'
  | 'composio-mock-oauth-ambient-approval'

export type CoverageKey = {
  readonly feature: FeatureId
  readonly viewport: ViewportId
  readonly theme: ThemeId
  readonly locale: LocaleId
}

export type CoverageStatus =
  | 'unvisited'
  | 'attempted'
  | 'reached'
  | 'verified'
  | 'failed'
  | 'blocked'

export type CoverageEvidence = {
  readonly verifier: string
  readonly passed: boolean
  readonly summary: string
  readonly checkedAt: string
  readonly metrics: Readonly<Record<string, string | number | boolean>>
  readonly failureReasons: readonly string[]
  readonly screenshotPaths?: readonly string[]
}

export type CoverageEntry = {
  readonly key: CoverageKey
  readonly keyId: string
  readonly mandatory: boolean
  readonly status: CoverageStatus
  readonly attempts: number
  readonly lastUpdatedAt: string
  readonly evidence: readonly CoverageEvidence[]
  readonly failureReasons: readonly string[]
}

export type RunVerdict = 'PASS' | 'FAIL' | 'INCOMPLETE'

export type FindingSeverity = 'P0' | 'P1' | 'P2' | 'P3'

export const SEVERITY_RANK: Readonly<Record<FindingSeverity, number>> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
}

export type FindingConfidence = 'confirmed' | 'suspected' | 'inconclusive'

export type FindingOrigin =
  | 'deterministic_invariant'
  | 'explorer_visual'
  | 'judge_visual'

export type FuzzHoldOptions = {
  readonly direction?: 'server-to-client' | 'client-to-server' | 'both'
  readonly matchType?: string
  readonly maxHoldMs?: number
}

export type FuzzReleaseResult = {
  readonly holdId: string
  readonly releasedCount: number
  readonly releasedBy: 'manual' | 'timeout' | 'close'
}

export type FuzzTimelineEvent = {
  readonly seq: number
  readonly timestampMs: number
  readonly kind: 'hold' | 'release' | 'disconnect' | 'block_reconnect' | 'step' | 'frame'
  readonly detail: string
}

export type FuzzTraceExport = {
  readonly version: 1
  readonly events: readonly FuzzTimelineEvent[]
  readonly exportedPath?: string
}

export type FuzzControlCapabilities = {
  readonly wsInterception: boolean
}

export type FuzzControlChannel = {
  readonly isNoop?: boolean
  readonly capabilities: FuzzControlCapabilities
  hold(options?: FuzzHoldOptions): Promise<{ readonly holdId: string; readonly active: boolean }>
  release(holdId?: string): Promise<FuzzReleaseResult>
  disconnect(reason?: string): Promise<{ readonly disconnected: boolean; readonly count: number }>
  blockReconnect(enabled: boolean): Promise<{ readonly blocked: boolean }>
  step(): Promise<{ readonly stepped: boolean; readonly bufferedCount: number }>
  exportTrace(outputPath?: string): Promise<FuzzTraceExport>
}

export type ElementBoundingBox = {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export type InteractiveElementNode = {
  readonly id: string
  readonly obsId: string
  readonly index: number
  readonly tag: string
  readonly role: string
  readonly name: string
  readonly disabled: boolean
  readonly visible: boolean
  readonly frameUrl: string
  readonly bbox: ElementBoundingBox
}

export type TableHeaderContainmentMetric = {
  readonly tableIndex: number
  readonly visible: boolean
  readonly headerCellCount: number
  readonly clippedHeaderCells: number
  readonly headerContained: boolean
  readonly tableOverflowPx: number
  readonly insideScrollWrapper: boolean
}

export type ClippedContainerMetric = {
  readonly selectorHint: string
  readonly overflowX: number
  readonly overflowY: number
}

export type LayoutGeometrySnapshot = {
  readonly viewportWidth: number
  readonly viewportHeight: number
  readonly docScrollWidth: number
  readonly docOverflowPx: number
  readonly settled: boolean
  readonly clippedContainers: readonly ClippedContainerMetric[]
  readonly tables: readonly TableHeaderContainmentMetric[]
}

export type DomObservation = {
  readonly obsId: string
  readonly capturedAt: string
  readonly url: string
  readonly title: string
  readonly viewport: ViewportSize
  readonly theme: ThemeId
  readonly locale: LocaleId
  readonly dialogVisible: boolean
  readonly sensitiveScreen: boolean
  readonly sensitiveReasons: readonly string[]
  readonly elements: readonly InteractiveElementNode[]
  readonly geometry: LayoutGeometrySnapshot
  readonly visibleTextSample: string
}

export type ExplorerActionKind =
  | 'click'
  | 'fill'
  | 'press'
  | 'hover'
  | 'scroll'
  | 'resize'
  | 'set_theme'
  | 'set_locale'

export type ExplorerActionRequest = {
  readonly kind: ExplorerActionKind
  readonly elementId?: string
  readonly value?: string
  readonly key?: string
  readonly deltaY?: number
  readonly viewport?: ViewportId
  readonly theme?: ThemeId
  readonly locale?: LocaleId
}

export type ExecutedActionRecord = {
  readonly stepIndex: number
  readonly actionIndex: number
  readonly action: ExplorerActionRequest
  readonly obsId: string
  readonly status: 'executed' | 'rejected' | 'aborted'
  readonly note?: string
  readonly timestampMs: number
}

export type BatchExecutionReport = {
  readonly requested: number
  readonly executed: number
  readonly abortedReason?: string
  readonly records: readonly ExecutedActionRecord[]
}

export type RecordedFinding = {
  readonly id: string
  readonly title: string
  readonly severity: FindingSeverity
  readonly confidence: FindingConfidence
  readonly origin: FindingOrigin
  readonly deterministicFailure: boolean
  readonly feature?: FeatureId
  readonly viewport?: ViewportId
  readonly theme?: ThemeId
  readonly locale?: LocaleId
  readonly summary: string
  readonly evidenceSummary: string
  readonly screenshotPaths: readonly string[]
  readonly actionTraceSlice: readonly ExecutedActionRecord[]
  readonly geometrySnapshot?: LayoutGeometrySnapshot
  readonly wsTimelineSlice?: readonly FuzzTimelineEvent[]
}

export type JudgeDecisionStatus =
  | 'confirmed'
  | 'suspected'
  | 'inconclusive'
  | 'deduplicated'

export type JudgeVerdict = {
  readonly findingId: string
  readonly status: JudgeDecisionStatus
  readonly severity: FindingSeverity
  readonly rationale: string
  readonly duplicateOf?: string
  readonly protectedByDeterministicInvariant: boolean
}

export type MultimodalContentPart =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'image_url'
      readonly image_url: {
        readonly url: string
        readonly detail?: 'high' | 'low' | 'auto'
      }
    }

export type MultimodalToolCall = {
  readonly id: string
  readonly name: string
  readonly arguments: Readonly<Record<string, unknown>>
}

export type MultimodalMessage = {
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly content: string | readonly MultimodalContentPart[]
  readonly tool_call_id?: string
  readonly name?: string
  readonly tool_calls?: readonly MultimodalToolCall[]
  readonly reasoningContent?: string
}

export type MultimodalToolSpec = {
  readonly type: 'function'
  readonly function: {
    readonly name: string
    readonly description: string
    readonly parameters: Readonly<Record<string, unknown>>
  }
}

export type MultimodalTurnUsage = {
  readonly promptTokens?: number
  readonly completionTokens?: number
  readonly cachedPromptTokens?: number
}

export type MultimodalTurnResponse = {
  readonly assistantText: string
  readonly reasoningContent?: string
  readonly toolCalls: readonly MultimodalToolCall[]
  readonly finishReason: string
  readonly rawMode: 'tool_calls' | 'json_fallback' | 'text'
  readonly usage?: MultimodalTurnUsage
}

export type MultimodalTurnRequest = {
  readonly messages: readonly MultimodalMessage[]
  readonly tools?: readonly MultimodalToolSpec[]
  readonly expectJsonObject?: boolean
  readonly maxTokens?: number
  readonly temperature?: number
}

export type MultimodalLlmClient = {
  readonly model: string
  readonly baseUrl: string
  completeTurn(request: MultimodalTurnRequest): Promise<MultimodalTurnResponse>
}
