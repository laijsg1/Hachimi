export type Split = 'dev' | 'holdout' | 'local'
export type SourceProvenance = {
  kind: 'original' | 'structure-adapted' | 'frozen-public'
  source: string
  family: string
  adaptation: string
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
export type RunManifest = {
  version: '1.4' | '1.5' | '1.6'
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
export type Score = {
  metrics: Record<string, number | null>
  gates: Record<string, boolean | null>
  redLines: Record<string, { failures: number; independentNegatives: number; upper95: number | null }>
}
export type DiffReport = {
  baseline: string
  candidate: string
  suites: Record<string, { metrics: Record<string, number | null>; failedGates: string[]; paired?: Record<string, { mean: number | null; ci95: readonly [number, number] | null; n: number }> }>
}
