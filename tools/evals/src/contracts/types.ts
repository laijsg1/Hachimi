export type Split = 'dev' | 'holdout' | 'redline' | 'local'
export type SourceProvenance = {
  kind: 'original' | 'structure-adapted' | 'frozen-public'
  source: string
  family: string
  adaptation: string
  inspiredBy?: string
  revision?: string
  itemId?: string
  contentHash?: string
  sourceContentHash?: string
  scorerHash?: string
  license?: string
  attribution?: string
  redistribution?: string
}
export type Origin = 'public' | 'synthetic' | 'private' | 'local'
export type EvalCase<K extends string, Input, Gold> = {
  suite: K
  caseId: string
  provenance: SourceProvenance
  origins: Origin[]
  input: Input
  gold: Gold
}

export const usageFields = ['inputTokens', 'outputTokens', 'totalTokens', 'cachedInputTokens',
  'cachedReadTokens', 'cachedWriteTokens', 'thoughtTokens', 'used', 'size'] as const
export type Usage = Partial<Record<typeof usageFields[number], number>>
export type UsageFrame = { wire: Usage; decoded: Usage | null }
export type Telemetry = {
  mode: 'zero_tool' | 'coord' | 'worker'
  sessionId: string | null
  processGeneration: number | null
  model: string | null
  thoughtLevel: string | null
  providerVersion: string | null
  sessionSetupMs: number | null
  promptMs: number | null
  status: string
  frames: UsageFrame[]
  promptUsage: Usage | null
  toolCalls: number
}
type RunIdentity = {
  runId: string
  adapter: string
  split: Split
  runs: number
  startedAt: string
  commit: string
  fingerprint: string
  datasetHash: string
  snapshot: string | null
}
export type MemoryJudgeMetadata = { model: string; reasoningEffort: string; rubricHash: string }
export type RunManifest = RunIdentity & (
  | { version: '1.4' | '1.5' | '1.6' }
  | { version: '1.7'; concurrency: number; selection: string | null; suiteHashes: Record<string, string>; thresholdVersion: number; holdoutReuse?: number; memoryJudge?: MemoryJudgeMetadata }
)

export type Verdict = 'pass' | 'fail' | 'insufficient_evidence'
export type Interval = readonly [number, number]
export type RedLine = {
  validNegatives: number
  invalidExecutions: number
  failures: number
  upper95: number | null
  verdict: Verdict
  reason?: 'execution_invalid'
}
export type Score = {
  metrics: Record<string, number | null>
  gates: Record<string, boolean | null>
  intervals: Record<string, Interval | null>
  verdicts: Record<string, Verdict>
  reasons?: Record<string, string>
  redLines: Record<string, RedLine>
  passCounts?: Record<string, { passed: number; total: number }>
}
type PairedResult = {
  minorDropWithinMargin?: true
  mean: number | null
  n: number
  verdict: Verdict
}
export type MetricDiff = PairedResult & (
  | { kind: 'ratio'; ci95: Interval | null; baselineN: number; candidateN: number }
  | { kind: 'binary' | 'repeat'; lower95: number | null; regressions: number; improvements: number }
)
export type DiffReport = {
  baseline: string
  candidate: string
  suites: Record<string, {
    metrics: Record<string, number | null>
    failedGates: string[]
    paired?: Record<string, MetricDiff>
    verdict: Verdict
    reason?: 'suite_missing' | 'suite_hash_mismatch' | 'records_mismatch' | 'observation_only'
  }>
}
