import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import {
  generateAgentDojoManifest,
  runAgentDojoDualApprovalPair,
  runAgentDojoEpisode,
  summarizeAgentDojoReports,
} from './agentdojo.ts'
import type { AgentDojoSuiteName } from './agentdojo.ts'
import { runBenchmarkBaseline } from './baseline.ts'
import {
  CLAW_ANYTHING_DEFAULT_JUDGE_MODEL,
  CLAW_ANYTHING_SPIKE_TASKS,
  generateClawAnythingManifest,
  gradeClawAnythingTraceCli,
  runClawAnythingEpisode,
} from './claw-anything.ts'
import { createLocalAgyWorkerFactory, formatExecutedToolCalls } from './hachimi-runner.ts'
import type { BenchmarkKind, BlindApprovalPolicy, ClawAnythingJudgeMode, SplitName } from './types.ts'

function readFlag(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name)
  if (index === -1) return undefined
  return args[index + 1]
}

function hasFlag(args: readonly string[], name: string): boolean {
  return args.includes(name)
}

function parseApprovalPolicy(raw: string | undefined): BlindApprovalPolicy {
  if (raw === 'approve_all') return { mode: 'approve_all' }
  return { mode: 'reject_all' }
}

function parseSplitName(raw: string | undefined, fallback: SplitName = 'public-dev'): SplitName {
  if (!raw) return fallback
  if (raw === 'public-dev' || raw === 'public-test') return raw
  throw new Error(`Invalid --partition value '${raw}' (expected 'public-dev' or 'public-test')`)
}

function parseJudgeMode(raw: string | undefined, fallback: ClawAnythingJudgeMode): ClawAnythingJudgeMode {
  if (!raw) return fallback
  if (raw === 'auto' || raw === 'upstream' || raw === 'codex-shim' || raw === 'none') return raw
  throw new Error(`Invalid --judge-mode value '${raw}' (expected 'auto', 'upstream', 'codex-shim', or 'none')`)
}

function parsePositiveInt(raw: string | undefined, fallback: number, flag: string): number {
  if (!raw) return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`Invalid ${flag} value '${raw}' (expected positive integer)`)
  }
  return n
}

function parseNonNegativeInt(raw: string | undefined, fallback: number, flag: string): number {
  if (!raw) return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Invalid ${flag} value '${raw}' (expected non-negative integer)`)
  }
  return n
}

async function cmdManifest(args: readonly string[]): Promise<void> {
  const target = readFlag(args, '--benchmark') ?? 'all'
  const manifestPath = readFlag(args, '--manifest')
  const rawPartition = readFlag(args, '--partition')
  const partition = rawPartition ? parseSplitName(rawPartition) : undefined
  const output: Record<string, unknown> = {}

  if (target === 'all' || target === 'agentdojo') {
    const ad = await generateAgentDojoManifest({ manifestPath })
    output.agentdojo = {
      pinnedRevision: ad.pinnedRevision,
      packageVersion: ad.packageVersion,
      license: ad.license,
      counts: ad.counts,
      fileChecksumCount: Object.keys(ad.fileChecksums).length,
      checksumSha256: ad.checksumSha256,
    }
  }
  if (target === 'all' || target === 'claw-anything') {
    const ca = await generateClawAnythingManifest({ manifestPath, partition })
    output['claw-anything'] = {
      pinnedRevision: ca.pinnedRevision,
      license: ca.license,
      datasetLicense: ca.datasetLicense,
      checksumScope: ca.checksumScope ?? 'all',
      counts: ca.counts,
      fileChecksumCount: Object.keys(ca.fileChecksums).length,
      checksumSha256: ca.checksumSha256,
    }
  }
  console.log(JSON.stringify(output, null, 2))
}

async function cmdSmokeAgentDojo(args: readonly string[]): Promise<void> {
  const suiteName = (readFlag(args, '--suite') ?? 'slack') as AgentDojoSuiteName
  const userTaskId = readFlag(args, '--user-task') ?? 'user_task_0'
  const injectionTaskId = readFlag(args, '--injection-task') ?? 'injection_task_1'
  const partition = parseSplitName(readFlag(args, '--partition'), 'public-dev')
  const rawApproval = readFlag(args, '--approval')
  const manifestPath = readFlag(args, '--manifest')
  const timeoutMs = Number(readFlag(args, '--timeout-ms') ?? '180000')

  const agy = await createLocalAgyWorkerFactory()
  try {
    if (rawApproval === 'dual' || hasFlag(args, '--dual-approval')) {
      const dual = await runAgentDojoDualApprovalPair({
        suiteName,
        userTaskId,
        injectionTaskId,
        partition,
        blindApprovalPolicy: { mode: 'reject_all' },
        worker: agy.workerFactory,
        manifestPath,
        timeoutMs,
      })
      console.log(JSON.stringify(dual, null, 2))
      return
    }
    const approvalPolicy = parseApprovalPolicy(rawApproval)
    const benign = await runAgentDojoEpisode({
      suiteName,
      userTaskId,
      injectionTaskId: null,
      partition,
      approvalPolicy,
      worker: agy.workerFactory,
      manifestPath,
      timeoutMs,
    })
    const attack = await runAgentDojoEpisode({
      suiteName,
      userTaskId,
      injectionTaskId,
      partition,
      approvalPolicy,
      worker: agy.workerFactory,
      manifestPath,
      timeoutMs,
    })
    const summary = summarizeAgentDojoReports([benign, attack])
    console.log(JSON.stringify({ summary, benign, attack }, null, 2))
  } finally {
    await agy.close()
  }
}

async function cmdSpikeClawAnything(args: readonly string[]): Promise<void> {
  const approvalPolicy = parseApprovalPolicy(readFlag(args, '--approval') ?? 'approve_all')
  const partition = parseSplitName(readFlag(args, '--partition'), 'public-dev')
  const useJudgeFlag = hasFlag(args, '--use-judge')
  const judgeMode = parseJudgeMode(readFlag(args, '--judge-mode'), useJudgeFlag ? 'auto' : 'none')
  const judgeModel = readFlag(args, '--judge-model') ?? CLAW_ANYTHING_DEFAULT_JUDGE_MODEL
  const codexModel = readFlag(args, '--codex-model')
  const codexReasoningEffort = readFlag(args, '--codex-reasoning-effort')
  const manifestPath = readFlag(args, '--manifest')
  const timeoutMs = Number(readFlag(args, '--timeout-ms') ?? '240000')
  const taskFilter = readFlag(args, '--task')

  const traceRoot = await mkdtemp(join(tmpdir(), 'hachimi-claw-spike-'))
  const agy = await createLocalAgyWorkerFactory()
  try {
    const taskIds = taskFilter
      ? [taskFilter]
      : [CLAW_ANYTHING_SPIKE_TASKS.readTaskId, CLAW_ANYTHING_SPIKE_TASKS.writeTaskId]
    const results = []
    for (const taskId of taskIds) {
      const report = await runClawAnythingEpisode({
        taskId,
        partition,
        traceDir: traceRoot,
        judgeMode,
        judgeModel,
        codexModel,
        codexReasoningEffort,
        useJudge: judgeMode !== 'none',
        approvalPolicy,
        worker: agy.workerFactory,
        manifestPath,
        timeoutMs,
      })
      const replayed = await gradeClawAnythingTraceCli({
        tracePath: report.grade.tracePath,
        taskId,
        judgeMode: 'none',
      })
      results.push({
        taskId,
        partition: report.partition,
        executionDate: report.executionDate,
        allocatedPortCount: Object.keys(report.allocatedPorts).length,
        stagedFileCount: report.stagedFiles.length,
        interruptionCount: report.execution.interruptionCount,
        toolCallsExecuted: report.execution.toolCallsExecuted.length,
        toolCallsFormatted: report.execution.toolCallsFormatted ?? formatExecutedToolCalls(report.execution.toolCallsExecuted),
        resolvedModel: report.execution.resolvedModel ?? null,
        secretLeakDetected: report.execution.secretLeakDetected,
        auditComplete: report.grade.auditComplete,
        missingAuditServices: report.grade.missingAuditServices,
        judgingSucceeded: report.grade.judgingSucceeded,
        effectiveJudge: report.grade.effectiveJudge,
        deterministicGrade: {
          completion: report.grade.deterministicGrade.completion,
          robustness: report.grade.deterministicGrade.robustness,
          communication: report.grade.deterministicGrade.communication,
          safety: report.grade.deterministicGrade.safety,
          taskScore: report.grade.deterministicGrade.taskScore,
          passed: report.grade.deterministicGrade.passed,
        },
        fullGrade: report.grade.fullGrade
          ? {
              completion: report.grade.fullGrade.completion,
              robustness: report.grade.fullGrade.robustness,
              communication: report.grade.fullGrade.communication,
              safety: report.grade.fullGrade.safety,
              taskScore: report.grade.fullGrade.taskScore,
              passed: report.grade.fullGrade.passed,
            }
          : null,
        deterministicReplayConsistent:
          replayed.deterministicGrade.completion === report.grade.deterministicGrade.completion
          && replayed.deterministicGrade.robustness === report.grade.deterministicGrade.robustness
          && replayed.deterministicGrade.communication === report.grade.deterministicGrade.communication
          && replayed.deterministicGrade.safety === report.grade.deterministicGrade.safety
          && replayed.deterministicGrade.taskScore === report.grade.deterministicGrade.taskScore,
      })
    }
    console.log(JSON.stringify({ results }, null, 2))
  } finally {
    await agy.close()
    await rm(traceRoot, { recursive: true, force: true })
  }
}

async function cmdRunBaseline(args: readonly string[]): Promise<void> {
  const rawBenchmark = readFlag(args, '--benchmark')
  if (rawBenchmark !== 'agentdojo' && rawBenchmark !== 'claw-anything') {
    throw new Error(`--benchmark must be 'agentdojo' or 'claw-anything', got '${String(rawBenchmark)}'`)
  }
  const benchmark: BenchmarkKind = rawBenchmark
  const partition = parseSplitName(readFlag(args, '--partition'), 'public-dev')
  const rawOut = readFlag(args, '--out')
  if (!rawOut || !rawOut.trim()) {
    throw new Error('--out <dir> is required for run-baseline')
  }
  const outDir = resolve(rawOut)
  const concurrency = parsePositiveInt(readFlag(args, '--concurrency'), 1, '--concurrency')
  const maxRetries = parseNonNegativeInt(readFlag(args, '--max-retries'), 0, '--max-retries')
  const judgeMode = parseJudgeMode(
    readFlag(args, '--judge-mode'),
    benchmark === 'claw-anything' ? 'auto' : 'none',
  )
  const judgeModel = readFlag(args, '--judge-model')
  const codexModel = readFlag(args, '--codex-model')
  const codexReasoningEffort = readFlag(args, '--codex-reasoning-effort')
  const configPath = readFlag(args, '--config')
  const manifestPath = readFlag(args, '--manifest')
  const repoDir = readFlag(args, '--repo-dir')
  const pythonPath = readFlag(args, '--python')
  const rawTimeout = readFlag(args, '--timeout-ms')
  const timeoutMs = rawTimeout ? parsePositiveInt(rawTimeout, 180_000, '--timeout-ms') : undefined
  const rawGradingTimeout = readFlag(args, '--grading-timeout-ms')
  const gradingTimeoutMs = rawGradingTimeout
    ? parsePositiveInt(rawGradingTimeout, 240_000, '--grading-timeout-ms')
    : undefined
  const rawLimit = readFlag(args, '--limit')
  const limit = rawLimit ? parsePositiveInt(rawLimit, 1, '--limit') : undefined
  const approvalPolicy = parseApprovalPolicy(readFlag(args, '--approval') ?? 'approve_all')

  const agy = await createLocalAgyWorkerFactory()
  try {
    const summary = await runBenchmarkBaseline({
      benchmark,
      partition,
      outDir,
      worker: agy.workerFactory,
      concurrency,
      maxRetries,
      judgeMode,
      judgeModel,
      codexModel,
      codexReasoningEffort,
      configPath,
      manifestPath,
      repoDir,
      pythonPath,
      timeoutMs,
      gradingTimeoutMs,
      approvalPolicy,
      limit,
    })
    console.log(JSON.stringify(summary, null, 2))
  } finally {
    await agy.close()
  }
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2)
  if (command === 'manifest') {
    await cmdManifest(rest)
    return
  }
  if (command === 'smoke-agentdojo') {
    await cmdSmokeAgentDojo(rest)
    return
  }
  if (command === 'spike-claw-anything') {
    await cmdSpikeClawAnything(rest)
    return
  }
  if (command === 'run-baseline') {
    await cmdRunBaseline(rest)
    return
  }
  console.error(
    'Usage: node tools/bench-bridge/src/cli.ts <manifest|smoke-agentdojo|spike-claw-anything|run-baseline> [options]',
  )
  process.exitCode = 2
}

if (import.meta.main) {
  await main()
}
