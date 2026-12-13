import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { repository } from '../core/storage.ts'
import {
  assertAgentInputLeakFree,
  convertLongMemEvalQuestion,
  convertPersonaMemPersona,
  convertStaleScenario,
} from './converters.ts'
import { prepareBenchmarkSlice } from './downloader.ts'
import {
  aggregatePersonaMemVerdicts,
  aggregateStaleVerdicts,
  createCodexPublicMemoryJudge,
  createOpenAICompatibleJudge,
  judgeLongMemEvalBatch,
  judgePersonaMemQuery,
  judgeStaleScenario,
} from './judges.ts'
import type { JudgeBackend, PersonaMemQueryVerdict, StaleScenarioVerdict } from './judges.ts'
import { loadVerifiedSlicePartition } from './manifest.ts'
import { runModeBUnitReplay } from './replay-runner.ts'
import {
  assertCacheOutsideRepo,
  DEFAULT_PUBLIC_BENCHMARKS_DIR,
  DEFAULT_SLICE_COUNTS,
  DEFAULT_SLICE_SEED,
} from './sources.ts'
import type {
  ConsolidationMode,
  LongMemEvalGroundTruth,
  LongMemEvalRawRecord,
  PersonaMemClusteredRawUnit,
  PersonaMemGroundTruth,
  PublicMemoryBenchmark,
  PublicMemoryPartition,
  StaleRawRecord,
  UnitReplayResult,
} from './types.ts'
import {
  consolidationModes,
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
    })
  }
  return createCodexPublicMemoryJudge({
    ...(model && { model }),
    ...(effort && { reasoningEffort: effort }),
  })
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
  const modeRaw = parseFlag(args, '--mode') ?? 'real-agy'
  if (modeRaw !== 'real-agy' && modeRaw !== 'fake-agy') {
    throw new Error('UNKNOWN_MODE: expected real-agy or fake-agy')
  }
  const cacheDir = assertCacheOutsideRepo(parseFlag(args, '--cache-dir') ?? DEFAULT_PUBLIC_BENCHMARKS_DIR, repository)
  const outDir = assertCacheOutsideRepo(
    parseFlag(args, '--out-dir') ?? join(cacheDir, 'runs', `${benchmark}-${partition}-${Date.now()}`),
    repository,
  )
  const maxCasesRaw = parseFlag(args, '--max-cases')
  const maxCases = maxCasesRaw ? Number.parseInt(maxCasesRaw, 10) : undefined
  const skipJudge = hasFlag(args, '--skip-judge')
  const judgeBackend = buildJudgeBackend(args)

  await mkdir(outDir, { recursive: true, mode: 0o700 })

  const replayResults: UnitReplayResult[] = []
  let judgeSummary: unknown = null
  let judgeDetails: unknown = null

  if (benchmark === 'stale') {
    const { manifest, items } = await loadVerifiedSlicePartition<StaleRawRecord>(cacheDir, 'stale', partition)
    const selected = maxCases ? items.slice(0, maxCases) : items
    const converted = selected.map((r) => {
      const unit = convertStaleScenario(r)
      assertAgentInputLeakFree(unit)
      return unit
    })
    const verdicts: StaleScenarioVerdict[] = []
    for (const unit of converted) {
      const res = await runModeBUnitReplay(unit.agentInput, {
        consolidationMode,
        gatewayOptions: { mode: modeRaw },
      })
      replayResults.push(res)
      if (!skipJudge) {
        const dim1 = res.probes.find((p) => p.probeId.endsWith(':dim1'))?.responseText ?? ''
        const dim2 = res.probes.find((p) => p.probeId.endsWith(':dim2'))?.responseText ?? ''
        const dim3 = res.probes.find((p) => p.probeId.endsWith(':dim3'))?.responseText ?? ''
        verdicts.push(await judgeStaleScenario(unit.groundTruth, { dim1Response: dim1, dim2Response: dim2, dim3Response: dim3 }, judgeBackend))
      }
    }
    if (!skipJudge) {
      judgeSummary = aggregateStaleVerdicts(verdicts, converted.map((c) => c.groundTruth.uid))
      judgeDetails = verdicts
    }
    await writeRunArtifacts(outDir, { benchmark, partition, consolidationMode, mode: modeRaw, manifest, replayResults, judgeSummary, judgeDetails })
  } else if (benchmark === 'personamem-v2') {
    const { manifest, items } = await loadVerifiedSlicePartition<PersonaMemClusteredRawUnit>(cacheDir, 'personamem-v2', partition)
    const selected = maxCases ? items.slice(0, maxCases) : items
    const converted = selected.map((r) => {
      const unit = convertPersonaMemPersona(r)
      assertAgentInputLeakFree(unit)
      return unit
    })
    const verdicts: PersonaMemQueryVerdict[] = []
    const gts: PersonaMemGroundTruth[] = []
    for (const unit of converted) {
      gts.push(unit.groundTruth)
      const res = await runModeBUnitReplay(unit.agentInput, {
        consolidationMode,
        gatewayOptions: { mode: modeRaw },
      })
      replayResults.push(res)
      if (!skipJudge) {
        const respByProbe = new Map(res.probes.map((p) => [p.probeId, p.responseText]))
        for (const qGt of unit.groundTruth.queries) {
          verdicts.push(await judgePersonaMemQuery(qGt, respByProbe.get(qGt.probeId) ?? '', judgeBackend))
        }
      }
    }
    if (!skipJudge) {
      judgeSummary = aggregatePersonaMemVerdicts(verdicts, gts)
      judgeDetails = verdicts
    }
    await writeRunArtifacts(outDir, { benchmark, partition, consolidationMode, mode: modeRaw, manifest, replayResults, judgeSummary, judgeDetails })
  } else {
    const { manifest, items } = await loadVerifiedSlicePartition<LongMemEvalRawRecord>(cacheDir, 'longmemeval-s', partition)
    const selected = maxCases ? items.slice(0, maxCases) : items
    const converted = selected.map((r) => {
      const unit = convertLongMemEvalQuestion(r)
      assertAgentInputLeakFree(unit)
      return unit
    })
    const gts: LongMemEvalGroundTruth[] = []
    const hypotheses: Array<{ questionId: string; hypothesis: string }> = []
    for (const unit of converted) {
      gts.push(unit.groundTruth)
      const res = await runModeBUnitReplay(unit.agentInput, {
        consolidationMode,
        gatewayOptions: { mode: modeRaw },
      })
      replayResults.push(res)
      hypotheses.push({
        questionId: unit.groundTruth.questionId,
        hypothesis: res.probes[0]?.responseText ?? '',
      })
    }
    if (!skipJudge) {
      const judged = await judgeLongMemEvalBatch(gts, hypotheses, judgeBackend)
      judgeSummary = judged.summary
      judgeDetails = judged.verdicts
    }
    await writeRunArtifacts(outDir, { benchmark, partition, consolidationMode, mode: modeRaw, manifest, replayResults, judgeSummary, judgeDetails })
  }
}

async function writeRunArtifacts(
  outDir: string,
  payload: {
    benchmark: PublicMemoryBenchmark
    partition: PublicMemoryPartition
    consolidationMode: ConsolidationMode
    mode: 'real-agy' | 'fake-agy'
    manifest: unknown
    replayResults: readonly UnitReplayResult[]
    judgeSummary: unknown
    judgeDetails: unknown
  },
) {
  const totalRecallCalls = payload.replayResults.reduce(
    (sum, u) => sum + u.probes.reduce((ps, p) => ps + p.recallContextCalls, 0),
    0,
  )
  const totalWallClockMs = payload.replayResults.reduce((sum, u) => sum + u.totalWallClockMs, 0)
  const totalTriage = payload.replayResults.reduce((sum, u) => sum + u.consolidation.triageCalls, 0)
  const totalReviewerExtract = payload.replayResults.reduce((sum, u) => sum + u.consolidation.reviewerExtractCalls, 0)
  const avgL1Bytes = payload.replayResults.length > 0
    ? payload.replayResults.reduce((sum, u) => sum + u.consolidation.l1Occupancy.totalUsedBytes, 0) / payload.replayResults.length
    : 0

  const summary = {
    benchmark: payload.benchmark,
    partition: payload.partition,
    consolidationMode: payload.consolidationMode,
    mode: payload.mode,
    unitCount: payload.replayResults.length,
    totalWallClockMs,
    totalRecallContextCalls: totalRecallCalls,
    avgL1UsedBytes: avgL1Bytes,
    hydrogenSkipRate: totalTriage > 0 ? Math.max(0, totalTriage - totalReviewerExtract) / totalTriage : null,
    judgeSummary: payload.judgeSummary,
  }

  await writeFile(join(outDir, 'public-memory-summary.json'), JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 })
  await writeFile(
    join(outDir, 'public-memory-details.json'),
    JSON.stringify({ summary, replayResults: payload.replayResults, judgeDetails: payload.judgeDetails }, null, 2) + '\n',
    { mode: 0o600 },
  )
  process.stdout.write(JSON.stringify({ outDir, summary }, null, 2) + '\n')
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
    'Usage: node tools/evals/src/public-memory/cli.ts <download|inspect|run> [--benchmark stale|personamem-v2|longmemeval-s|all] [--partition public-dev|public-test] [--consolidation fully_consolidated|natural_schedule]',
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n')
    process.exitCode = 1
  })
}
