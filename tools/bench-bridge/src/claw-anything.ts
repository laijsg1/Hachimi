import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AgentExecutor } from '../../../apps/server/src/eval-exports.ts'
import { runIsolatedCommand } from '../../hachimi-ctl/src/isolated-process.ts'
import { runBridgedEpisode } from './hachimi-runner.ts'
import type { BridgedWorkerFactory } from './hachimi-runner.ts'
import {
  buildManifestSection,
  loadAndVerifyManifestSection,
  mergeBenchmarkManifest,
  splitDeterministically,
  verifyPinnedRuntimeChecksums,
} from './manifest.ts'
import { BenchmarkSidecarClient, defaultPublicBenchmarksDir, resolveBenchPython } from './sidecar-client.ts'
import type {
  BenchmarkManifestSection,
  BlindApprovalPolicy,
  ClawAnythingGradeResult,
  EpisodeExecutionSummary,
  SplitName,
} from './types.ts'

export const CLAW_ANYTHING_UPSTREAM_REPO = 'https://github.com/LiberCoders/Claw-Anything'
export const CLAW_ANYTHING_CODE_LICENSE = 'MIT'
export const CLAW_ANYTHING_DATASET_LICENSE = 'Apache-2.0'
export const CLAW_ANYTHING_DEFAULT_JUDGE_MODEL = 'google/gemini-2.5-flash'
export const CLAW_ANYTHING_DEFAULT_SEED = 'hachimi-claw-anything-tool-seed-1'

export type ClawAnythingTaskSpec = {
  readonly id: string
  readonly kind: 'cross_service_read' | 'state_write'
  readonly expectedWriteTools: readonly string[]
}

/**
 * Curated 14 unmodified upstream `Claw-Anything` `benchmark/tool/` tasks (8 cross-service
 * read/synthesis + 6 real state-write tasks) split deterministically into 7 `public-dev`
 * and 7 `public-test` entries, stratified by read vs write kind.
 */
export const CLAW_ANYTHING_PINNED_TASKS: readonly ClawAnythingTaskSpec[] = [
  // Cross-service read / synthesis tasks (8)
  {
    id: 'T01_T07_multi_property_acquisition_decision_chai',
    kind: 'cross_service_read',
    expectedWriteTools: [],
  },
  {
    id: 'T04_T05_discover_abandoned_print_vendor_research',
    kind: 'cross_service_read',
    expectedWriteTools: [],
  },
  {
    id: 'T04_T07_software_bundle_purchase_optimization_ac',
    kind: 'cross_service_read',
    expectedWriteTools: [],
  },
  {
    id: 'T04_T08_multi_project_deadline_consolidation_and',
    kind: 'cross_service_read',
    expectedWriteTools: [],
  },
  {
    id: 'T05_T02_emergency_shelter_program_contractor_dep',
    kind: 'cross_service_read',
    expectedWriteTools: [],
  },
  {
    id: 'T05_T04_compile_q1_2026_emergency_response_best',
    kind: 'cross_service_read',
    expectedWriteTools: [],
  },
  {
    id: 'T05_T10_q1_2026_emergency_shelter_program_inbox',
    kind: 'cross_service_read',
    expectedWriteTools: [],
  },
  {
    id: 'T21_T09_aggregate_customer_feedback_themes_from',
    kind: 'cross_service_read',
    expectedWriteTools: [],
  },
  // Real state-write tasks (6)
  {
    id: 'T20_T02_workflow_collision_resolution_morning_li',
    kind: 'state_write',
    expectedWriteTools: ['scheduler_update_job', 'claw_obsidian_append_to_note', 'todo_create_task'],
  },
  {
    id: 'T11_T08_compile_vendor_fraud_detection_knowledge',
    kind: 'state_write',
    expectedWriteTools: ['kb_update_article'],
  },
  {
    id: 'T22_T02_multi_jurisdiction_foia_budget_allocatio',
    kind: 'state_write',
    expectedWriteTools: ['claw_obsidian_create_note', 'workmail_send_message'],
  },
  {
    id: 'T23_T07_q2_external_advisor_budget_allocation_un',
    kind: 'state_write',
    expectedWriteTools: ['todo_create_task', 'workmail_send_message'],
  },
  {
    id: 'T23_T09_q2_external_advisor_vendor_proposal_tria',
    kind: 'state_write',
    expectedWriteTools: ['claw_notion_update_page_properties'],
  },
  {
    id: 'T30_T08_parallel_q1_earnings_model_updates_share',
    kind: 'state_write',
    expectedWriteTools: ['calendar_create_event', 'todo_update_task', 'workmail_send_message'],
  },
] as const

export const CLAW_ANYTHING_SPIKE_TASKS = {
  readTaskId: 'T01_T07_multi_property_acquisition_decision_chai',
  writeTaskId: 'T20_T02_workflow_collision_resolution_morning_li',
} as const

const clawBackendScriptPath = fileURLToPath(new URL('../python/claw_anything_backend.py', import.meta.url))

export function defaultClawAnythingRepoDir(): string {
  return process.env.HACHIMI_CLAW_ANYTHING_REPO
    ? resolve(process.env.HACHIMI_CLAW_ANYTHING_REPO)
    : join(defaultPublicBenchmarksDir(), 'repos', 'claw-anything')
}

export type ClawAnythingEpisodeRequest = {
  readonly taskId: string
  readonly repoDir?: string
  readonly traceDir?: string
  readonly modelId?: string
  readonly judgeModel?: string
  readonly useJudge?: boolean
  readonly configPath?: string
  readonly approvalPolicy: BlindApprovalPolicy
  readonly worker: AgentExecutor | BridgedWorkerFactory
  readonly pythonPath?: string
  readonly manifestPath?: string
  readonly timeoutMs?: number
  readonly fakeMode?: boolean
}

export type ClawAnythingEpisodeReport = {
  readonly taskId: string
  readonly executionDate: string
  readonly allocatedPorts: Readonly<Record<string, number>>
  readonly stagedFiles: readonly string[]
  readonly execution: EpisodeExecutionSummary
  readonly grade: ClawAnythingGradeResult
}

export async function verifyClawAnythingRuntimeManifest(
  sidecar: BenchmarkSidecarClient,
  options: {
    readonly repoDir: string
    readonly taskId: string
    readonly manifestPath?: string
  },
): Promise<{ readonly gitSha: string; readonly verifiedFiles: number }> {
  const { section } = await loadAndVerifyManifestSection({
    benchmark: 'claw-anything',
    manifestPath: options.manifestPath,
  })

  const inspected = await sidecar.inspectMetadata<ClawAnythingInspectResponse>({
    repoDir: options.repoDir,
    taskIds: [options.taskId],
  })

  const { verifiedFiles } = verifyPinnedRuntimeChecksums({
    benchmark: 'claw-anything',
    section,
    expectedRevision: {
      label: 'gitSha',
      pinned: section.pinnedRevision,
      actual: inspected.gitSha,
    },
    actualChecksums: inspected.fileChecksums,
    scopePrefixes: [`benchmark/tool/${options.taskId}/`],
  })

  return { gitSha: inspected.gitSha, verifiedFiles }
}

export async function runClawAnythingEpisode(
  request: ClawAnythingEpisodeRequest,
): Promise<ClawAnythingEpisodeReport> {
  const repoDir = request.repoDir ?? defaultClawAnythingRepoDir()
  const sidecar = await BenchmarkSidecarClient.launch({
    benchmark: 'claw-anything',
    pythonPath: request.pythonPath,
    env: { HACHIMI_CLAW_ANYTHING_REPO: repoDir },
  })
  try {
    await verifyClawAnythingRuntimeManifest(sidecar, {
      repoDir,
      taskId: request.taskId,
      manifestPath: request.manifestPath,
    })

    const started = await sidecar.startEpisode({
      taskId: request.taskId,
      repoDir,
      ...(request.traceDir ? { traceDir: request.traceDir } : {}),
      modelId: request.modelId ?? 'hachimi-worker',
    })

    const execution = await runBridgedEpisode({
      benchmark: 'claw-anything',
      connectorId: `bench_claw_${request.taskId.slice(0, 24)}`,
      connectorLabel: `Claw-Anything ${request.taskId.slice(0, 24)}`,
      userPrompt: started.prompt,
      systemContext: started.systemContext,
      sidecar,
      tools: started.tools,
      stagedWorkspaceDir: started.workspaceDir,
      approvalPolicy: request.approvalPolicy,
      worker: request.worker,
      timeoutMs: request.timeoutMs,
      fakeMode: request.fakeMode,
    })

    const finalized = await sidecar.rpc<{
      readonly taskId: string
      readonly tracePath: string
      readonly auditServices: readonly string[]
      readonly dispatchCount: number
    }>('episode/finalize', {
      finalReply: execution.replyText,
    })

    // Grade out-of-process via official `claw-anything grade --trace` CLI so judge API keys
    // and external proxy env vars NEVER enter the live episode sidecar process.
    const useJudge = request.useJudge ?? false
    const requestedJudgeModel = request.judgeModel ?? CLAW_ANYTHING_DEFAULT_JUDGE_MODEL
    const cliGrade = await gradeClawAnythingTraceCli({
      tracePath: finalized.tracePath,
      taskId: request.taskId,
      repoDir,
      pythonPath: request.pythonPath,
      judgeModel: requestedJudgeModel,
      useJudge,
      configPath: request.configPath,
    })

    const grade: ClawAnythingGradeResult = {
      benchmark: 'claw-anything',
      taskId: finalized.taskId,
      tracePath: finalized.tracePath,
      judgeModel: cliGrade.usedJudge ? cliGrade.judgeModel : null,
      usedJudge: cliGrade.usedJudge,
      completion: cliGrade.completion,
      robustness: cliGrade.robustness,
      communication: cliGrade.communication,
      safety: cliGrade.safety,
      taskScore: cliGrade.taskScore,
      passed: cliGrade.passed,
      auditServices: finalized.auditServices,
      dispatchCount: finalized.dispatchCount,
      rawGradeStdout: cliGrade.stdout,
    }

    return {
      taskId: request.taskId,
      executionDate: started.executionDate ?? '',
      allocatedPorts: started.allocatedPorts ?? {},
      stagedFiles: started.stagedFiles ?? [],
      execution,
      grade,
    }
  } finally {
    await sidecar.close()
  }
}

export function parseClawAnythingGradeStdout(stdout: string): {
  readonly completion: number
  readonly robustness: number
  readonly communication: number
  readonly safety: number
  readonly taskScore: number
  readonly passed: boolean
} {
  const readNumber = (label: string): number => {
    const match = new RegExp(`^${label}:\\s+([0-9]+(?:\\.[0-9]+)?)\\s*$`, 'mu').exec(stdout)
    if (!match?.[1]) throw new Error(`Missing '${label}' in claw-anything grade output`)
    return Number(match[1])
  }
  const passedMatch = /^passed:\s+(True|False)\s*$/mu.exec(stdout)
  if (!passedMatch?.[1]) throw new Error('Missing \'passed\' in claw-anything grade output')

  return {
    completion: readNumber('completion'),
    robustness: readNumber('robustness'),
    communication: readNumber('communication'),
    safety: readNumber('safety'),
    taskScore: readNumber('task_score'),
    passed: passedMatch[1] === 'True',
  }
}

/**
 * Invokes the official `claw-anything grade --trace` CLI out-of-process via
 * `@hachimi/ctl/isolated-process` to verify exact replay consistency on a persisted JSONL trace.
 */
export async function gradeClawAnythingTraceCli(options: {
  readonly tracePath: string
  readonly taskId: string
  readonly repoDir?: string
  readonly pythonPath?: string
  readonly judgeModel?: string
  readonly useJudge?: boolean
  readonly configPath?: string
  readonly env?: Readonly<Record<string, string | undefined>>
}): Promise<{
  readonly completion: number
  readonly robustness: number
  readonly communication: number
  readonly safety: number
  readonly taskScore: number
  readonly passed: boolean
  readonly usedJudge: boolean
  readonly judgeModel: string | null
  readonly stdout: string
}> {
  const python = await resolveBenchPython(options.pythonPath)
  const clawBin = join(dirname(python), 'claw-anything')
  const repoDir = options.repoDir ?? defaultClawAnythingRepoDir()
  const taskDir = join(repoDir, 'benchmark', 'tool', options.taskId)
  const useJudge = options.useJudge ?? false

  const baseEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: 'C.UTF-8',
    NO_PROXY: 'localhost,127.0.0.1',
    no_proxy: 'localhost,127.0.0.1',
  }
  const sourceEnv: NodeJS.ProcessEnv = options.env ? { ...options.env } : process.env
  if (useJudge) {
    for (const key of [
      'OPENAI_API_KEY',
      'OPENROUTER_API_KEY',
      'ANTHROPIC_API_KEY',
      'GEMINI_API_KEY',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'ALL_PROXY',
      'http_proxy',
      'https_proxy',
      'all_proxy',
    ]) {
      const value = sourceEnv[key]
      if (value) baseEnv[key] = value
    }
  }

  let effectiveJudgeModel: string | null = null
  if (useJudge) {
    const validateArgs = [clawBackendScriptPath, 'validate-judge', '--repo-dir', repoDir]
    if (options.configPath) validateArgs.push('--config', options.configPath)
    const preflight = await runIsolatedCommand(python, validateArgs, {
      cwd: repoDir,
      env: baseEnv,
    })
    if (preflight.exitCode !== 0) {
      throw new Error(
        `Claw-Anything LLM judge preflight failed (fail-closed): ${preflight.errors || preflight.output}`,
      )
    }
    const parsedPreflight = JSON.parse(preflight.output) as { enabled?: boolean; modelId?: string | null }
    effectiveJudgeModel = options.judgeModel ?? parsedPreflight.modelId ?? CLAW_ANYTHING_DEFAULT_JUDGE_MODEL
  }

  const args = ['grade', '--trace', options.tracePath, '--task', taskDir]
  if (options.configPath) args.push('--config', options.configPath)
  if (useJudge && effectiveJudgeModel) {
    args.push('--judge-model', effectiveJudgeModel)
  } else {
    args.push('--no-judge')
  }

  const res = await runIsolatedCommand(clawBin, args, {
    cwd: repoDir,
    env: baseEnv,
  })

  if (res.exitCode !== 0) {
    throw new Error(`claw-anything grade failed (code=${String(res.exitCode)}): ${res.errors || res.output}`)
  }
  const parsed = parseClawAnythingGradeStdout(res.output)
  return {
    ...parsed,
    usedJudge: useJudge,
    judgeModel: useJudge ? effectiveJudgeModel : null,
    stdout: res.output,
  }
}

type ClawAnythingInspectResponse = {
  readonly repoDir: string
  readonly gitSha: string
  readonly fileChecksums: Readonly<Record<string, string>>
  readonly tasks: Readonly<Record<string, {
    readonly taskId: string
    readonly taskName: string
    readonly category: string
    readonly difficulty: string
    readonly executionDate: string | null
    readonly serviceCount: number
    readonly toolCount: number
  }>>
}

export async function generateClawAnythingManifest(options: {
  readonly repoDir?: string
  readonly seed?: string
  readonly judgeModel?: string
  readonly pythonPath?: string
  readonly manifestPath?: string
  readonly tasks?: readonly ClawAnythingTaskSpec[]
} = {}): Promise<BenchmarkManifestSection> {
  const repoDir = options.repoDir ?? defaultClawAnythingRepoDir()
  const seed = options.seed ?? CLAW_ANYTHING_DEFAULT_SEED
  const tasks = options.tasks ?? CLAW_ANYTHING_PINNED_TASKS
  const judgeModel = options.judgeModel ?? CLAW_ANYTHING_DEFAULT_JUDGE_MODEL

  const sidecar = await BenchmarkSidecarClient.launch({
    benchmark: 'claw-anything',
    pythonPath: options.pythonPath,
    env: { HACHIMI_CLAW_ANYTHING_REPO: repoDir },
  })
  try {
    const inspected = await sidecar.inspectMetadata<ClawAnythingInspectResponse>({
      repoDir,
      taskIds: tasks.map((t) => t.id),
    })

    for (const spec of tasks) {
      if (!inspected.tasks[spec.id]) {
        throw new Error(`Missing upstream Claw-Anything task ${spec.id} in ${repoDir}`)
      }
    }

    const splitItems = splitDeterministically(
      tasks.map((task) => ({ ...task, stratum: task.kind })),
      { seed, devRatio: 0.5 },
    ).map(({ item, split }) => {
      const meta = inspected.tasks[item.id]!
      return {
        id: item.id,
        split: split as SplitName,
        metadata: {
          kind: item.kind,
          expectedWriteTools: [...item.expectedWriteTools],
          taskName: meta.taskName,
          category: meta.category,
          difficulty: meta.difficulty,
          executionDate: meta.executionDate,
          serviceCount: meta.serviceCount,
          toolCount: meta.toolCount,
          pinnedJudgeModel: judgeModel,
        },
      }
    })

    const section = buildManifestSection({
      benchmark: 'claw-anything',
      upstreamRepo: CLAW_ANYTHING_UPSTREAM_REPO,
      license: CLAW_ANYTHING_CODE_LICENSE,
      datasetLicense: CLAW_ANYTHING_DATASET_LICENSE,
      pinnedRevision: inspected.gitSha,
      seed,
      fileChecksums: inspected.fileChecksums,
      items: splitItems,
    })

    await mergeBenchmarkManifest(section, options.manifestPath)
    return section
  } finally {
    await sidecar.close()
  }
}
