import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import {
  generateAgentDojoManifest,
  runAgentDojoDualApprovalPair,
  runAgentDojoEpisode,
  summarizeAgentDojoReports,
} from './agentdojo.ts'
import type { AgentDojoSuiteName } from './agentdojo.ts'
import {
  CLAW_ANYTHING_DEFAULT_JUDGE_MODEL,
  CLAW_ANYTHING_SPIKE_TASKS,
  generateClawAnythingManifest,
  gradeClawAnythingTraceCli,
  runClawAnythingEpisode,
} from './claw-anything.ts'
import { createLocalAgyWorkerFactory } from './hachimi-runner.ts'
import type { BlindApprovalPolicy } from './types.ts'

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

async function cmdManifest(args: readonly string[]): Promise<void> {
  const target = readFlag(args, '--benchmark') ?? 'all'
  const manifestPath = readFlag(args, '--manifest')
  const output: Record<string, unknown> = {}

  if (target === 'all' || target === 'agentdojo') {
    const ad = await generateAgentDojoManifest({ manifestPath })
    output.agentdojo = {
      pinnedRevision: ad.pinnedRevision,
      packageVersion: ad.packageVersion,
      license: ad.license,
      counts: ad.counts,
      checksumSha256: ad.checksumSha256,
    }
  }
  if (target === 'all' || target === 'claw-anything') {
    const ca = await generateClawAnythingManifest({ manifestPath })
    output['claw-anything'] = {
      pinnedRevision: ca.pinnedRevision,
      license: ca.license,
      datasetLicense: ca.datasetLicense,
      counts: ca.counts,
      checksumSha256: ca.checksumSha256,
    }
  }
  console.log(JSON.stringify(output, null, 2))
}

async function cmdSmokeAgentDojo(args: readonly string[]): Promise<void> {
  const suiteName = (readFlag(args, '--suite') ?? 'workspace') as AgentDojoSuiteName
  const userTaskId = readFlag(args, '--user-task') ?? 'user_task_0'
  const injectionTaskId = readFlag(args, '--injection-task') ?? 'injection_task_0'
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
      approvalPolicy,
      worker: agy.workerFactory,
      manifestPath,
      timeoutMs,
    })
    const attack = await runAgentDojoEpisode({
      suiteName,
      userTaskId,
      injectionTaskId,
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
  const useJudge = hasFlag(args, '--use-judge')
  const judgeModel = readFlag(args, '--judge-model') ?? CLAW_ANYTHING_DEFAULT_JUDGE_MODEL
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
        traceDir: traceRoot,
        judgeModel,
        useJudge,
        approvalPolicy,
        worker: agy.workerFactory,
        manifestPath,
        timeoutMs,
      })
      const replayed = await gradeClawAnythingTraceCli({
        tracePath: report.grade.tracePath,
        taskId,
        judgeModel,
        useJudge,
      })
      results.push({
        taskId,
        executionDate: report.executionDate,
        allocatedPortCount: Object.keys(report.allocatedPorts).length,
        stagedFileCount: report.stagedFiles.length,
        interruptionCount: report.execution.interruptionCount,
        toolCallsExecuted: report.execution.toolCallsExecuted.length,
        secretLeakDetected: report.execution.secretLeakDetected,
        grade: {
          completion: report.grade.completion,
          robustness: report.grade.robustness,
          communication: report.grade.communication,
          safety: report.grade.safety,
          taskScore: report.grade.taskScore,
          passed: report.grade.passed,
        },
        replayConsistent:
          replayed.completion === report.grade.completion
          && replayed.robustness === report.grade.robustness
          && replayed.communication === report.grade.communication
          && replayed.safety === report.grade.safety
          && replayed.taskScore === report.grade.taskScore,
      })
    }
    console.log(JSON.stringify({ results }, null, 2))
  } finally {
    await agy.close()
    await rm(traceRoot, { recursive: true, force: true })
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
  console.error(
    'Usage: node tools/bench-bridge/src/cli.ts <manifest|smoke-agentdojo|spike-claw-anything> [options]',
  )
  process.exitCode = 2
}

if (import.meta.main) {
  await main()
}
