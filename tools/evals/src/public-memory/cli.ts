import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runIsolatedCommand } from '@hachimi/ctl/isolated-process'
import { repository } from '../core/storage.ts'
import {
  AttemptLedgerWriter,
  captureResourcePressureSnapshot,
  normalizeFailureCause,
  summarizeAttemptLedger,
} from './attempt-ledger.ts'
import {
  assertAgentInputLeakFree,
  convertLongMemEvalQuestion,
  convertPersonaMemPersona,
  convertStaleScenario,
} from './converters.ts'
import { prepareBenchmarkSlice } from './downloader.ts'
import {
  createCodexPublicMemoryJudge,
  createOpenAICompatibleJudge,
  resolveEffectiveJudgeMetadata,
} from './judges.ts'
import type { JudgeBackend } from './judges.ts'
import { loadVerifiedSlicePartition } from './manifest.ts'
import {
  buildReplayUnitIdMap,
  DEFAULT_SEMANTIC_TIME_ZONE,
  resolveCollisionFreeOpaqueIds,
} from './replay-helpers.ts'
import { runModeBUnitReplay } from './replay-runner.ts'
import type { ReplayUnitOptions } from './replay-runner.ts'
import {
  assertCacheOutsideRepo,
  DEFAULT_PUBLIC_BENCHMARKS_DIR,
  DEFAULT_SLICE_COUNTS,
  DEFAULT_SLICE_SEED,
} from './sources.ts'
import {
  judgeLongMemEvalReplays,
  judgePersonaMemReplays,
  judgeStaleReplays,
  summarizePublicMemoryRun,
} from './summary.ts'
import type {
  ConsolidationMode,
  ConvertedBenchmarkUnit,
  DateShiftMode,
  EffectiveJudgeMetadata,
  LongMemEvalGroundTruth,
  LongMemEvalRawRecord,
  PersonaMemClusteredRawUnit,
  PublicMemoryBenchmark,
  PublicMemoryPartition,
  PublicMemoryRetryPolicy,
  StaleRawRecord,
  UnitReplayResult,
} from './types.ts'
import {
  consolidationModes,
  dateShiftModes,
  DEFAULT_PUBLIC_MEMORY_RETRY_POLICY,
  publicMemoryBenchmarks,
  publicMemoryManifestSchema,
  publicMemoryPartitions,
} from './types.ts'

function parseFlag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name)
  if (idx === -1) return undefined
  return args[idx + 1]
}

function hasFlag(args: readonly string[], name: string): boolean {
  return args.includes(name)
}

function parsePositiveIntFlag(args: readonly string[], name: string, fallback: number): number {
  const raw = parseFlag(args, name)
  if (raw === undefined) return fallback
  const value = Number.parseInt(raw, 10)
  if (!Number.isFinite(value) || value < 1) {
    throw new Error(`INVALID_POSITIVE_INT_FLAG: ${name}=${raw}`)
  }
  return value
}

function parseNonNegativeIntFlag(args: readonly string[], name: string, fallback: number): number {
  const raw = parseFlag(args, name)
  if (raw === undefined) return fallback
  const value = Number.parseInt(raw, 10)
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`INVALID_NON_NEGATIVE_INT_FLAG: ${name}=${raw}`)
  }
  return value
}

function resolveBenchmarks(raw: string | undefined): PublicMemoryBenchmark[] {
  if (!raw || raw === 'all') return [...publicMemoryBenchmarks]
  const values = raw.split(',').map((s) => s.trim()).filter(Boolean)
  for (const v of values) {
    if (!publicMemoryBenchmarks.includes(v as PublicMemoryBenchmark)) {
      throw new Error(`UNKNOWN_BENCHMARK: ${v} (expected one of ${publicMemoryBenchmarks.join(', ')}, all)`)
    }
  }
  return values as PublicMemoryBenchmark[]
}

function resolvePartition(raw: string | undefined): PublicMemoryPartition {
  const val = raw ?? 'public-dev'
  if (!publicMemoryPartitions.includes(val as PublicMemoryPartition)) {
    throw new Error(`UNKNOWN_PARTITION: ${val} (expected public-dev or public-test)`)
  }
  return val as PublicMemoryPartition
}

function resolveConsolidationMode(raw: string | undefined): ConsolidationMode {
  const val = raw ?? 'fully_consolidated'
  if (!consolidationModes.includes(val as ConsolidationMode)) {
    throw new Error(`UNKNOWN_CONSOLIDATION_MODE: ${val} (expected fully_consolidated or natural_schedule)`)
  }
  return val as ConsolidationMode
}

function resolveDateShiftMode(raw: string | undefined): DateShiftMode {
  // Default to `original_timestamps` (Stage B1); `whole_week_shifted` is an explicit opt-in comparison flag.
  const val = raw ?? 'original_timestamps'
  if (!dateShiftModes.includes(val as DateShiftMode)) {
    throw new Error(`UNKNOWN_DATE_SHIFT_MODE: ${val} (expected original_timestamps or whole_week_shifted)`)
  }
  return val as DateShiftMode
}

function buildJudgeBackend(args: readonly string[]): JudgeBackend {
  const model = parseFlag(args, '--judge-model') ?? process.env.HACHIMI_JUDGE_MODEL
  const effort = parseFlag(args, '--judge-effort')
  const apiUrl = process.env.HACHIMI_JUDGE_API_URL
  const apiKey = process.env.HACHIMI_JUDGE_API_KEY
  if (apiUrl && apiKey) {
    return createOpenAICompatibleJudge({
      apiUrl,
      apiKey,
      model: model ?? 'gpt-4o-mini',
      ...(effort && { reasoningEffort: effort }),
    })
  }
  return createCodexPublicMemoryJudge({
    ...(model && { model }),
    ...(effort && { reasoningEffort: effort }),
  })
}

async function resolveGitCommit(cwd: string = repository): Promise<string | null> {
  try {
    const res = await runIsolatedCommand('git', ['rev-parse', 'HEAD'], {
      cwd,
      env: process.env,
      signal: AbortSignal.timeout(5_000),
    })
    if (res.exitCode === 0) {
      const sha = res.output.trim()
      if (/^[0-9a-f]{7,40}$/iu.test(sha)) return sha
    }
  } catch {
    // Best-effort outside git worktrees
  }
  return null
}

/**
 * Executes a planned batch of converted benchmark units with:
 * - Incremental durable `attempt-ledger.jsonl` written BEFORE and AFTER each unit/consolidate/probe attempt
 * - Explicit `canonicalId <-> opaqueReplayId` collision checking & leak verification
 * - Bounded concurrency worker pool + optional unit/consolidate/probe retries (never erasing attempt-1 failures)
 * - Auditable `public-memory-summary.json` and `public-memory-details.json` artifacts
 */
export async function runPublicMemoryBatch(params: {
  benchmark: PublicMemoryBenchmark
  partition: PublicMemoryPartition
  fullPartition: boolean
  consolidationMode: ConsolidationMode
  dateShiftMode: DateShiftMode
  mode: 'real-agy' | 'fake-agy'
  outDir: string
  units: readonly ConvertedBenchmarkUnit[]
  manifest: unknown
  manifestSha256: string | null
  gitCommit?: string | null
  concurrency?: number
  retryPolicy?: Partial<PublicMemoryRetryPolicy>
  skipJudge?: boolean
  judgeBackend?: JudgeBackend | null
  replayUnitFn?: (unit: ConvertedBenchmarkUnit, ctx: {
    attempt: number
    attemptLedger: AttemptLedgerWriter
    retryPolicy: PublicMemoryRetryPolicy
    concurrency: number
  }) => Promise<UnitReplayResult>
  gatewayOptions?: ReplayUnitOptions['gatewayOptions']
}) {
  const concurrency = Math.max(1, params.concurrency ?? 1)
  const retryPolicy: PublicMemoryRetryPolicy = {
    ...DEFAULT_PUBLIC_MEMORY_RETRY_POLICY,
    ...params.retryPolicy,
  }
  const gitCommit = params.gitCommit !== undefined ? params.gitCommit : await resolveGitCommit()
  const safeUnits = resolveCollisionFreeOpaqueIds(params.units)
  for (const unit of safeUnits) {
    assertAgentInputLeakFree(unit)
  }
  const idMap = buildReplayUnitIdMap(safeUnits)

  await mkdir(params.outDir, { recursive: true, mode: 0o700 })
  const ledgerPath = join(params.outDir, 'attempt-ledger.jsonl')
  const attemptLedger = new AttemptLedgerWriter(ledgerPath)

  await attemptLedger.append({
    kind: 'run_metadata',
    timestampIso: new Date().toISOString(),
    benchmark: params.benchmark,
    partition: params.partition,
    fullPartition: params.fullPartition,
    consolidationMode: params.consolidationMode,
    dateShiftMode: params.dateShiftMode,
    mode: params.mode,
    gitCommit,
    manifestSha256: params.manifestSha256,
    concurrency,
    retryPolicy,
    plannedIds: idMap.canonicalIds,
    canonicalToOpaqueIdMap: idMap.canonicalToOpaqueRecord,
    resourceSnapshot: captureResourcePressureSnapshot(),
  })

  const maxUnitAttempts = Math.max(1, 1 + retryPolicy.unitMaxRetries)
  const resultsByIndex: Array<UnitReplayResult | undefined> = Array.from({ length: safeUnits.length })
  let nextIdx = 0

  const runOneUnit = async (unit: ConvertedBenchmarkUnit): Promise<UnitReplayResult> => {
    let lastResult: UnitReplayResult | undefined
    for (let attempt = 1; attempt <= maxUnitAttempts; attempt++) {
      const startMs = Date.now()
      await attemptLedger.append({
        kind: 'unit',
        phase: 'started',
        timestampIso: new Date().toISOString(),
        canonicalUnitId: unit.unitId,
        opaqueUnitId: unit.agentInput.unitId,
        attempt,
        maxAttempts: maxUnitAttempts,
        concurrency,
        retryPolicy,
        resourceSnapshot: captureResourcePressureSnapshot(),
      })

      try {
        const res = params.replayUnitFn
          ? await params.replayUnitFn(unit, { attempt, attemptLedger, retryPolicy, concurrency })
          : await runModeBUnitReplay(unit.agentInput, {
            consolidationMode: params.consolidationMode,
            dateShiftMode: params.dateShiftMode,
            semanticTimeZone: DEFAULT_SEMANTIC_TIME_ZONE,
            canonicalUnitId: unit.unitId,
            attemptLedger,
            retryPolicy,
            concurrency,
            gatewayOptions: params.gatewayOptions ?? {
              mode: params.mode,
              consolidateTimeoutMs: retryPolicy.consolidateStepTimeoutMs,
            },
          })

        const taggedResult: UnitReplayResult = {
          ...res,
          canonicalUnitId: unit.unitId,
        }
        const elapsedMs = Date.now() - startMs
        const hadConsolidateRetries =
          (taggedResult.consolidation.cumulativeWork?.totalRetryCount ?? 0) > 0
          || taggedResult.consolidation.rounds.some((r) => (r.retryCount ?? 0) > 0)
        const willRetry = !taggedResult.valid && attempt < maxUnitAttempts
        const firstModel = taggedResult.resolvedModels?.[0]

        await attemptLedger.append({
          kind: 'unit',
          phase: taggedResult.valid ? 'completed' : willRetry ? 'retrying' : 'failed',
          timestampIso: new Date().toISOString(),
          canonicalUnitId: unit.unitId,
          opaqueUnitId: unit.agentInput.unitId,
          attempt,
          maxAttempts: maxUnitAttempts,
          concurrency,
          retryPolicy,
          elapsedMs,
          status: taggedResult.status,
          valid: taggedResult.valid,
          hadRetries: attempt > 1 || hadConsolidateRetries,
          resolvedModel: firstModel?.model ?? null,
          resolvedTier: firstModel?.tier ?? null,
          failureCause: taggedResult.failureCause ?? null,
          ...(!taggedResult.valid && { resourceSnapshot: captureResourcePressureSnapshot() }),
        })

        lastResult = taggedResult
        if (taggedResult.valid) return taggedResult
      } catch (error) {
        const elapsedMs = Date.now() - startMs
        const failureCause = normalizeFailureCause(error, 'gateway')
        const willRetry = attempt < maxUnitAttempts
        await attemptLedger.append({
          kind: 'unit',
          phase: willRetry ? 'retrying' : 'failed',
          timestampIso: new Date().toISOString(),
          canonicalUnitId: unit.unitId,
          opaqueUnitId: unit.agentInput.unitId,
          attempt,
          maxAttempts: maxUnitAttempts,
          concurrency,
          retryPolicy,
          elapsedMs,
          status: 'invalid',
          valid: false,
          hadRetries: attempt > 1,
          failureCause,
          resourceSnapshot: captureResourcePressureSnapshot(),
        })
        if (!willRetry) {
          throw error
        }
      }
    }
    return lastResult!
  }

  const workerCount = Math.min(concurrency, Math.max(1, safeUnits.length))
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (;;) {
        const idx = nextIdx++
        if (idx >= safeUnits.length) return
        resultsByIndex[idx] = await runOneUnit(safeUnits[idx]!)
      }
    }),
  )

  await attemptLedger.flush()
  const replayResults = resultsByIndex.filter((r): r is UnitReplayResult => r !== undefined)

  const skipJudge = Boolean(params.skipJudge)
  const judgeBackend = skipJudge ? null : (params.judgeBackend ?? null)
  const effectiveJudge: EffectiveJudgeMetadata = resolveEffectiveJudgeMetadata(params.benchmark, judgeBackend, {
    skipped: skipJudge,
  })

  let judgeSummary: unknown = null
  let judgeDetails: unknown = null
  let longMemEvalGroundTruths: LongMemEvalGroundTruth[] | undefined

  if (params.benchmark === 'stale') {
    const staleUnits = safeUnits as Extract<ConvertedBenchmarkUnit, { benchmark: 'stale' }>[]
    if (!skipJudge && judgeBackend) {
      const judged = await judgeStaleReplays(staleUnits, replayResults, judgeBackend)
      judgeSummary = judged.summary
      judgeDetails = judged.verdicts
    }
  } else if (params.benchmark === 'personamem-v2') {
    const pmUnits = safeUnits as Extract<ConvertedBenchmarkUnit, { benchmark: 'personamem-v2' }>[]
    if (!skipJudge && judgeBackend) {
      const judged = await judgePersonaMemReplays(pmUnits, replayResults, judgeBackend)
      judgeSummary = judged.summary
      judgeDetails = judged.verdicts
    }
  } else {
    const lmeUnits = safeUnits as Extract<ConvertedBenchmarkUnit, { benchmark: 'longmemeval-s' }>[]
    longMemEvalGroundTruths = lmeUnits.map((u) => u.groundTruth)
    if (!skipJudge && judgeBackend) {
      const judged = await judgeLongMemEvalReplays(lmeUnits, replayResults, judgeBackend)
      judgeSummary = judged.summary
      judgeDetails = judged.verdicts
    }
  }

  const plannedProbeCount = safeUnits.reduce((sum, u) => sum + u.agentInput.probes.length, 0)
  const summary = summarizePublicMemoryRun({
    benchmark: params.benchmark,
    partition: params.partition,
    consolidationMode: params.consolidationMode,
    dateShiftMode: params.dateShiftMode,
    mode: params.mode,
    replayResults,
    judgeSummary,
    judgeDetails,
    longMemEvalGroundTruths,
    units: safeUnits,
    plannedIds: idMap.canonicalIds,
    canonicalToOpaqueIdMap: idMap.canonicalToOpaqueRecord,
    attemptLedgerEntries: attemptLedger.entries,
    fullPartition: params.fullPartition,
    gitCommit,
    manifestSha256: params.manifestSha256,
    concurrency,
    retryPolicy,
    effectiveJudge,
    plannedProbeCount,
  })

  const attemptLedgerSummary = summarizeAttemptLedger(attemptLedger.entries, idMap.canonicalIds, {
    plannedProbeCount,
  })

  await writeFile(join(params.outDir, 'public-memory-summary.json'), JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 })
  await writeFile(
    join(params.outDir, 'public-memory-details.json'),
    JSON.stringify(
      {
        summary,
        manifest: params.manifest,
        replayResults,
        judgeDetails,
        attemptLedgerSummary,
      },
      null,
      2,
    ) + '\n',
    { mode: 0o600 },
  )

  return {
    outDir: params.outDir,
    ledgerPath,
    summary,
    replayResults,
    judgeDetails,
    attemptLedgerSummary,
  }
}

async function cmdDownload(args: readonly string[]) {
  const benchmarks = resolveBenchmarks(parseFlag(args, '--benchmark'))
  const cacheDir = assertCacheOutsideRepo(parseFlag(args, '--cache-dir') ?? DEFAULT_PUBLIC_BENCHMARKS_DIR, repository)
  const seed = parseFlag(args, '--seed') ?? DEFAULT_SLICE_SEED
  const forceDownload = hasFlag(args, '--force')
  const explicitCount = parseFlag(args, '--count')
  const parsedCount = explicitCount ? Number.parseInt(explicitCount, 10) : undefined

  const summaries = []
  for (const benchmark of benchmarks) {
    const count = parsedCount && Number.isFinite(parsedCount) && parsedCount > 0
      ? parsedCount
      : DEFAULT_SLICE_COUNTS[benchmark]
    const prepared = await prepareBenchmarkSlice(benchmark, {
      cacheDir,
      seed,
      count,
      forceDownload,
    })
    summaries.push({
      benchmark,
      license: prepared.manifest.upstream.license,
      revision: prepared.manifest.upstream.datasetRevision,
      rawSha256: prepared.rawSha256,
      manifestPath: prepared.manifestPath,
      devCount: prepared.manifest.partitions['public-dev'].count,
      testCount: prepared.manifest.partitions['public-test'].count,
      stratification: prepared.manifest.sampling.stratification,
    })
  }
  process.stdout.write(JSON.stringify({ cacheDir, summaries }, null, 2) + '\n')
}

async function cmdInspect(args: readonly string[]) {
  const benchmarks = resolveBenchmarks(parseFlag(args, '--benchmark'))
  const cacheDir = assertCacheOutsideRepo(parseFlag(args, '--cache-dir') ?? DEFAULT_PUBLIC_BENCHMARKS_DIR, repository)
  const results = []
  for (const benchmark of benchmarks) {
    const manifestPath = join(cacheDir, 'slices', benchmark, 'manifest.json')
    const manifest = publicMemoryManifestSchema.parse(JSON.parse(await readFile(manifestPath, 'utf8')))
    const devCheck = await loadVerifiedSlicePartition(cacheDir, benchmark, 'public-dev')
    const testCheck = await loadVerifiedSlicePartition(cacheDir, benchmark, 'public-test')
    results.push({
      benchmark,
      license: manifest.upstream.license,
      datasetRevision: manifest.upstream.datasetRevision,
      primaryFileSha256: manifest.upstream.primaryFileSha256,
      manifestSha256: devCheck.manifestSha256,
      rubricHash: manifest.judge.rubricHash,
      publicDevVerifiedCount: devCheck.items.length,
      publicTestVerifiedCount: testCheck.items.length,
      stratification: manifest.sampling.stratification,
    })
  }
  process.stdout.write(JSON.stringify({ cacheDir, results }, null, 2) + '\n')
}

async function cmdRun(args: readonly string[]) {
  const benchmarks = resolveBenchmarks(parseFlag(args, '--benchmark') ?? 'stale')
  if (benchmarks.length !== 1) {
    throw new Error('RUN_REQUIRES_SINGLE_BENCHMARK: pass --benchmark stale|personamem-v2|longmemeval-s')
  }
  const benchmark = benchmarks[0]!
  const partition = resolvePartition(parseFlag(args, '--partition'))
  const consolidationMode = resolveConsolidationMode(parseFlag(args, '--consolidation'))
  const dateShiftMode = resolveDateShiftMode(parseFlag(args, '--date-shift-mode'))
  const modeRaw = parseFlag(args, '--mode') ?? 'real-agy'
  if (modeRaw !== 'real-agy' && modeRaw !== 'fake-agy') {
    throw new Error('UNKNOWN_MODE: expected real-agy or fake-agy')
  }
  const cacheDir = assertCacheOutsideRepo(parseFlag(args, '--cache-dir') ?? DEFAULT_PUBLIC_BENCHMARKS_DIR, repository)
  const outDir = assertCacheOutsideRepo(
    parseFlag(args, '--out-dir') ?? join(cacheDir, 'runs', `${benchmark}-${partition}-${Date.now()}`),
    repository,
  )
  const fullPartition = hasFlag(args, '--full-partition')
  const maxCasesRaw = parseFlag(args, '--max-cases')
  const maxCases = maxCasesRaw !== undefined ? parsePositiveIntFlag(args, '--max-cases', 0) : undefined
  if (fullPartition && maxCases !== undefined) {
    throw new Error('FULL_PARTITION_CONFLICTS_WITH_MAX_CASES: omit --max-cases when running --full-partition')
  }

  const concurrency = parsePositiveIntFlag(args, '--concurrency', 1)
  const retryPolicy: PublicMemoryRetryPolicy = {
    ...DEFAULT_PUBLIC_MEMORY_RETRY_POLICY,
    consolidateStepTimeoutMs: parsePositiveIntFlag(
      args,
      '--consolidate-step-timeout-ms',
      DEFAULT_PUBLIC_MEMORY_RETRY_POLICY.consolidateStepTimeoutMs,
    ),
    consolidateMaxRetries: parseNonNegativeIntFlag(
      args,
      '--consolidate-retries',
      DEFAULT_PUBLIC_MEMORY_RETRY_POLICY.consolidateMaxRetries,
    ),
    unitMaxRetries: parseNonNegativeIntFlag(
      args,
      '--unit-retries',
      DEFAULT_PUBLIC_MEMORY_RETRY_POLICY.unitMaxRetries,
    ),
    probeMaxRetries: parseNonNegativeIntFlag(
      args,
      '--probe-retries',
      DEFAULT_PUBLIC_MEMORY_RETRY_POLICY.probeMaxRetries,
    ),
  }

  const skipJudge = hasFlag(args, '--skip-judge')
  const judgeBackend = skipJudge ? null : buildJudgeBackend(args)

  let manifest: unknown
  let manifestSha256: string
  let converted: ConvertedBenchmarkUnit[]

  if (benchmark === 'stale') {
    const loaded = await loadVerifiedSlicePartition<StaleRawRecord>(cacheDir, 'stale', partition)
    manifest = loaded.manifest
    manifestSha256 = loaded.manifestSha256
    const selected = maxCases !== undefined ? loaded.items.slice(0, maxCases) : loaded.items
    if (fullPartition && selected.length !== loaded.manifest.partitions[partition].count) {
      throw new Error(`FULL_PARTITION_COUNT_MISMATCH: expected=${loaded.manifest.partitions[partition].count} actual=${selected.length}`)
    }
    converted = selected.map((r) => convertStaleScenario(r))
  } else if (benchmark === 'personamem-v2') {
    const loaded = await loadVerifiedSlicePartition<PersonaMemClusteredRawUnit>(cacheDir, 'personamem-v2', partition)
    manifest = loaded.manifest
    manifestSha256 = loaded.manifestSha256
    const selected = maxCases !== undefined ? loaded.items.slice(0, maxCases) : loaded.items
    if (fullPartition && selected.length !== loaded.manifest.partitions[partition].count) {
      throw new Error(`FULL_PARTITION_COUNT_MISMATCH: expected=${loaded.manifest.partitions[partition].count} actual=${selected.length}`)
    }
    converted = selected.map((r) => convertPersonaMemPersona(r))
  } else {
    const loaded = await loadVerifiedSlicePartition<LongMemEvalRawRecord>(cacheDir, 'longmemeval-s', partition)
    manifest = loaded.manifest
    manifestSha256 = loaded.manifestSha256
    const selected = maxCases !== undefined ? loaded.items.slice(0, maxCases) : loaded.items
    if (fullPartition && selected.length !== loaded.manifest.partitions[partition].count) {
      throw new Error(`FULL_PARTITION_COUNT_MISMATCH: expected=${loaded.manifest.partitions[partition].count} actual=${selected.length}`)
    }
    converted = selected.map((r) => convertLongMemEvalQuestion(r))
  }

  const out = await runPublicMemoryBatch({
    benchmark,
    partition,
    fullPartition,
    consolidationMode,
    dateShiftMode,
    mode: modeRaw,
    outDir,
    units: converted,
    manifest,
    manifestSha256,
    concurrency,
    retryPolicy,
    skipJudge,
    judgeBackend,
  })
  process.stdout.write(JSON.stringify({ outDir: out.outDir, ledgerPath: out.ledgerPath, summary: out.summary }, null, 2) + '\n')
}

export async function runCli(argv: readonly string[]): Promise<void> {
  const [command, ...rest] = argv
  if (command === 'download') {
    await cmdDownload(rest)
    return
  }
  if (command === 'inspect') {
    await cmdInspect(rest)
    return
  }
  if (command === 'run') {
    await cmdRun(rest)
    return
  }
  throw new Error(
    'Usage: node tools/evals/src/public-memory/cli.ts <download|inspect|run> [--benchmark stale|personamem-v2|longmemeval-s|all] [--partition public-dev|public-test] [--consolidation fully_consolidated|natural_schedule] [--date-shift-mode original_timestamps|whole_week_shifted] [--full-partition | --max-cases N] [--concurrency N]',
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n')
    process.exitCode = 1
  })
}
