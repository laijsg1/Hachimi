import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AgentExecutor } from '../../../apps/server/src/eval-exports.ts'
import { runIsolatedCommand } from '../../hachimi-ctl/src/isolated-process.ts'
import {
  CLAW_CODEX_SHIM_DEFAULT_MODEL,
  CLAW_CODEX_SHIM_DEFAULT_REASONING_EFFORT,
  CLAW_DEFAULT_GRADING_TIMEOUT_MS,
  createCodexShimCompletionHandler,
  createDisabledEffectiveJudge,
  createUpstreamOpenAICompatHandler,
  extractProxyEnv,
  startClawJudgeProxy,
} from './claw-judge-shim.ts'
import type { ClawJudgeCompletionHandler } from './claw-judge-shim.ts'
import { runBridgedEpisode } from './hachimi-runner.ts'
import type { BridgedWorkerFactory } from './hachimi-runner.ts'
import {
  assertManifestPartitionMembership,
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
  ClawAnythingEffectiveJudge,
  ClawAnythingGradeResult,
  ClawAnythingJudgeMode,
  ClawAnythingScoreBreakdown,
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
  readonly partition?: SplitName
  readonly repoDir?: string
  readonly traceDir?: string
  readonly modelId?: string
  readonly judgeMode?: ClawAnythingJudgeMode
  readonly judgeModel?: string
  readonly codexModel?: string
  readonly codexReasoningEffort?: string
  readonly useJudge?: boolean
  readonly configPath?: string
  readonly approvalPolicy: BlindApprovalPolicy
  readonly worker: AgentExecutor | BridgedWorkerFactory
  readonly pythonPath?: string
  readonly manifestPath?: string
  readonly timeoutMs?: number
  readonly gradingTimeoutMs?: number
  readonly judgeHandler?: ClawJudgeCompletionHandler
  readonly judgeEnv?: Readonly<Record<string, string | undefined>>
  readonly fakeMode?: boolean
}

export type ClawAnythingEpisodeReport = {
  readonly taskId: string
  readonly partition: SplitName
  readonly manifestSha256: string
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
    readonly partition?: SplitName
    readonly manifestPath?: string
  },
): Promise<{
  readonly gitSha: string
  readonly verifiedFiles: number
  readonly manifestSha256: string
  readonly partition: SplitName
}> {
  const partition = options.partition ?? 'public-dev'
  const { section } = await loadAndVerifyManifestSection({
    benchmark: 'claw-anything',
    manifestPath: options.manifestPath,
  })

  // P0.3 Pre-Read Partition Isolation: fail closed BEFORE the sidecar ever opens task.yaml.
  assertManifestPartitionMembership({
    benchmark: 'claw-anything',
    section,
    itemId: options.taskId,
    partition,
  })

  const inspected = await sidecar.inspectMetadata<ClawAnythingInspectResponse>({
    repoDir: options.repoDir,
    taskIds: [options.taskId],
  })

  const taskMeta = inspected.tasks[options.taskId]
  const scopePrefixes = taskMeta?.checksumScopePrefixes?.length
    ? taskMeta.checksumScopePrefixes
    : [`benchmark/tool/${options.taskId}/`]

  const { verifiedFiles } = verifyPinnedRuntimeChecksums({
    benchmark: 'claw-anything',
    section,
    expectedRevision: {
      label: 'gitSha',
      pinned: section.pinnedRevision,
      actual: inspected.gitSha,
    },
    actualChecksums: inspected.fileChecksums,
    scopePrefixes,
  })

  return {
    gitSha: inspected.gitSha,
    verifiedFiles,
    manifestSha256: section.checksumSha256,
    partition,
  }
}

export async function runClawAnythingEpisode(
  request: ClawAnythingEpisodeRequest,
): Promise<ClawAnythingEpisodeReport> {
  const repoDir = request.repoDir ?? defaultClawAnythingRepoDir()
  const partition = request.partition ?? 'public-dev'
  const sidecar = await BenchmarkSidecarClient.launch({
    benchmark: 'claw-anything',
    pythonPath: request.pythonPath,
    env: { HACHIMI_CLAW_ANYTHING_REPO: repoDir },
  })
  try {
    const verified = await verifyClawAnythingRuntimeManifest(sidecar, {
      repoDir,
      taskId: request.taskId,
      partition,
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
      readonly expectedAuditServices: readonly string[]
      readonly auditServices: readonly string[]
      readonly missingAuditServices: readonly string[]
      readonly auditErrors: Readonly<Record<string, string>>
      readonly auditComplete: boolean
      readonly dispatchCount: number
    }>('episode/finalize', {
      finalReply: execution.replyText,
    })

    // Grade out-of-process via official `claw-anything grade --trace` CLI so judge API keys,
    // Codex shim tokens, and external proxy env vars NEVER enter the live episode sidecar process.
    const judgeMode: ClawAnythingJudgeMode = request.judgeMode ?? (request.useJudge ? 'upstream' : 'none')
    const cliGrade = await gradeClawAnythingTraceCli({
      tracePath: finalized.tracePath,
      taskId: request.taskId,
      repoDir,
      pythonPath: request.pythonPath,
      judgeMode,
      judgeModel: request.judgeModel,
      codexModel: request.codexModel,
      codexReasoningEffort: request.codexReasoningEffort,
      useJudge: judgeMode !== 'none',
      configPath: request.configPath,
      gradingTimeoutMs: request.gradingTimeoutMs,
      judgeHandler: request.judgeHandler,
      env: request.judgeEnv,
    })

    const grade: ClawAnythingGradeResult = {
      benchmark: 'claw-anything',
      taskId: finalized.taskId,
      tracePath: finalized.tracePath,
      judgeModel: cliGrade.usedJudge ? cliGrade.judgeModel : null,
      usedJudge: cliGrade.usedJudge,
      judgingSucceeded: cliGrade.judgingSucceeded,
      completion: cliGrade.completion,
      robustness: cliGrade.robustness,
      communication: cliGrade.communication,
      safety: cliGrade.safety,
      taskScore: cliGrade.taskScore,
      passed: cliGrade.passed,
      deterministicGrade: cliGrade.deterministicGrade,
      fullGrade: cliGrade.fullGrade,
      effectiveJudge: cliGrade.effectiveJudge,
      expectedAuditServices: finalized.expectedAuditServices,
      auditServices: finalized.auditServices,
      missingAuditServices: finalized.missingAuditServices,
      auditErrors: finalized.auditErrors,
      auditComplete: finalized.auditComplete,
      dispatchCount: finalized.dispatchCount,
      rawGradeStdout: cliGrade.stdout,
    }

    return {
      taskId: request.taskId,
      partition: verified.partition,
      manifestSha256: verified.manifestSha256,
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

function expandSimpleEnvRef(raw: string, sourceEnv: Readonly<Record<string, string | undefined>>): string | undefined {
  const unquoted = raw.trim().replace(/^(['"])(.*)\1$/u, '$2').trim()
  const match = /^\$\{(\w+)\}$/u.exec(unquoted)
  if (match?.[1]) {
    return sourceEnv[match[1]]
  }
  return unquoted || undefined
}

async function readJudgeApiKeyFromYamlConfig(
  configPath: string,
  sourceEnv: Readonly<Record<string, string | undefined>>,
): Promise<string | undefined> {
  try {
    const content = await readFile(configPath, 'utf8')
    let inJudgeBlock = false
    for (const line of content.split(/\r?\n/u)) {
      if (!line.trim() || line.trim().startsWith('#')) continue
      const topMatch = /^([A-Za-z0-9_-]+):\s*$/u.exec(line)
      if (topMatch) {
        inJudgeBlock = topMatch[1] === 'judge'
        continue
      }
      if (!inJudgeBlock) continue
      if (!line.startsWith(' ') && !line.startsWith('\t')) {
        inJudgeBlock = false
        continue
      }
      const keyMatch = /^\s+api_key:\s*(.+?)\s*$/u.exec(line)
      if (keyMatch?.[1]) {
        return expandSimpleEnvRef(keyMatch[1], sourceEnv)
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

type ResolvedUpstreamJudge = {
  readonly baseUrl: string
  readonly apiKey: string
  readonly model: string
}

async function resolveUpstreamJudgeConfig(options: {
  readonly python: string
  readonly repoDir: string
  readonly configPath?: string
  readonly judgeModel?: string
  readonly sourceEnv: Readonly<Record<string, string | undefined>>
  readonly strict: boolean
}): Promise<ResolvedUpstreamJudge | null> {
  const { python, repoDir, configPath, judgeModel, sourceEnv, strict } = options
  const validateEnv: NodeJS.ProcessEnv = {
    PATH: sourceEnv.PATH ?? process.env.PATH,
    HOME: sourceEnv.HOME ?? process.env.HOME,
    LANG: 'C.UTF-8',
    NO_PROXY: 'localhost,127.0.0.1',
    no_proxy: 'localhost,127.0.0.1',
  }
  for (const key of ['OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY']) {
    if (sourceEnv[key]) validateEnv[key] = sourceEnv[key]
  }

  // 1) Explicit --config or repo config.yaml via upstream validate-judge
  const candidateConfig = configPath ?? join(repoDir, 'config.yaml')
  const validateArgs = [clawBackendScriptPath, 'validate-judge', '--repo-dir', repoDir]
  if (configPath) validateArgs.push('--config', configPath)
  const preflight = await runIsolatedCommand(python, validateArgs, {
    cwd: repoDir,
    env: validateEnv,
  })
  if (preflight.exitCode === 0) {
    const parsed = JSON.parse(preflight.output) as {
      enabled?: boolean
      modelId?: string | null
      baseUrl?: string | null
    }
    const apiKey = await readJudgeApiKeyFromYamlConfig(candidateConfig, sourceEnv)
      ?? sourceEnv.OPENROUTER_API_KEY
      ?? sourceEnv.OPENAI_API_KEY
    if (apiKey && apiKey.trim()) {
      return {
        baseUrl: parsed.baseUrl || 'https://openrouter.ai/api/v1',
        apiKey: apiKey.trim(),
        model: judgeModel ?? parsed.modelId ?? CLAW_ANYTHING_DEFAULT_JUDGE_MODEL,
      }
    }
  } else if (configPath && strict) {
    // Explicit --config failed validation (e.g., judge.enabled=False or api_key unset) -> fail closed.
    throw new Error(
      `Claw-Anything LLM judge preflight failed (fail-closed): ${preflight.errors || preflight.output}`,
    )
  }

  // 2) Direct environment credentials (OPENROUTER_API_KEY or OPENAI_API_KEY)
  if (sourceEnv.OPENROUTER_API_KEY && sourceEnv.OPENROUTER_API_KEY.trim()) {
    return {
      baseUrl: sourceEnv.OPENROUTER_BASE_URL?.trim() || 'https://openrouter.ai/api/v1',
      apiKey: sourceEnv.OPENROUTER_API_KEY.trim(),
      model: judgeModel ?? CLAW_ANYTHING_DEFAULT_JUDGE_MODEL,
    }
  }
  if (sourceEnv.OPENAI_API_KEY && sourceEnv.OPENAI_API_KEY.trim()) {
    return {
      baseUrl: sourceEnv.OPENAI_BASE_URL?.trim() || 'https://api.openai.com/v1',
      apiKey: sourceEnv.OPENAI_API_KEY.trim(),
      model: judgeModel ?? 'gpt-4o-mini',
    }
  }

  if (strict) {
    throw new Error(
      `Claw-Anything LLM judge preflight failed (fail-closed): ${preflight.errors || preflight.output || 'judge.api_key is unset'}`,
    )
  }
  return null
}

async function runDeterministicGradePass(options: {
  readonly clawBin: string
  readonly tracePath: string
  readonly taskDir: string
  readonly repoDir: string
  readonly configPath?: string
  readonly timeoutMs: number
}): Promise<ClawAnythingScoreBreakdown> {
  const args = ['grade', '--trace', options.tracePath, '--task', options.taskDir, '--no-judge']
  if (options.configPath) args.push('--config', options.configPath)
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: 'C.UTF-8',
    NO_PROXY: 'localhost,127.0.0.1',
    no_proxy: 'localhost,127.0.0.1',
    CLAW_ANYTHING_LLM_LOG: '0',
  }
  const res = await runIsolatedCommand(options.clawBin, args, {
    cwd: options.repoDir,
    env,
    signal: AbortSignal.timeout(options.timeoutMs),
  })
  if (res.exitCode !== 0) {
    throw new Error(`claw-anything deterministic grade failed (code=${String(res.exitCode)}): ${res.errors || res.output}`)
  }
  const parsed = parseClawAnythingGradeStdout(res.output)
  return {
    ...parsed,
    rawGradeStdout: res.output,
  }
}

export type ClawAnythingCliGradeResult = {
  readonly completion: number
  readonly robustness: number
  readonly communication: number
  readonly safety: number
  readonly taskScore: number
  readonly passed: boolean
  readonly usedJudge: boolean
  readonly judgingSucceeded: boolean
  readonly judgeModel: string | null
  readonly deterministicGrade: ClawAnythingScoreBreakdown
  readonly fullGrade: ClawAnythingScoreBreakdown | null
  readonly effectiveJudge: ClawAnythingEffectiveJudge
  readonly stdout: string
}

/**
 * Invokes the official `claw-anything grade --trace` CLI out-of-process via
 * `@hachimi/ctl/isolated-process` to verify exact replay consistency on a persisted JSONL trace.
 * Always computes `deterministicGrade` (`--no-judge`) and, when judge is enabled, runs an
 * intercepted `--use-judge` pass through an ephemeral loopback proxy (`upstream_openai_compat`
 * or `hachimi_codex_shim`) that catches upstream `llm_judge.py` silent `{}` / `0` failures.
 */
export async function gradeClawAnythingTraceCli(options: {
  readonly tracePath: string
  readonly taskId: string
  readonly repoDir?: string
  readonly pythonPath?: string
  readonly judgeMode?: ClawAnythingJudgeMode
  readonly judgeModel?: string
  readonly codexModel?: string
  readonly codexReasoningEffort?: string
  readonly useJudge?: boolean
  readonly configPath?: string
  readonly gradingTimeoutMs?: number
  readonly maxRepeatedJudgeFailures?: number
  readonly judgeHandler?: ClawJudgeCompletionHandler
  readonly env?: Readonly<Record<string, string | undefined>>
}): Promise<ClawAnythingCliGradeResult> {
  const python = await resolveBenchPython(options.pythonPath)
  const clawBin = join(dirname(python), 'claw-anything')
  const repoDir = options.repoDir ?? defaultClawAnythingRepoDir()
  const taskDir = join(repoDir, 'benchmark', 'tool', options.taskId)
  const gradingTimeoutMs = options.gradingTimeoutMs ?? CLAW_DEFAULT_GRADING_TIMEOUT_MS
  const sourceEnv: Readonly<Record<string, string | undefined>> = options.env
    ? { ...options.env }
    : process.env

  const requestedMode: ClawAnythingJudgeMode = options.judgeMode
    ?? (options.useJudge ? 'upstream' : 'none')

  // Validate judge config BEFORE running deterministic pass when explicit upstream mode is
  // requested so missing API keys / disabled config fail closed immediately.
  let resolvedBackend: 'none' | 'upstream' | 'codex-shim' = 'none'
  let upstreamCfg: ResolvedUpstreamJudge | null = null

  if (requestedMode === 'upstream') {
    if (options.judgeHandler) {
      upstreamCfg = {
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'injected-handler-key',
        model: options.judgeModel ?? CLAW_ANYTHING_DEFAULT_JUDGE_MODEL,
      }
      resolvedBackend = 'upstream'
    } else {
      upstreamCfg = await resolveUpstreamJudgeConfig({
        python,
        repoDir,
        configPath: options.configPath,
        judgeModel: options.judgeModel,
        sourceEnv,
        strict: true,
      })
      resolvedBackend = 'upstream'
    }
  } else if (requestedMode === 'codex-shim') {
    resolvedBackend = 'codex-shim'
  } else if (requestedMode === 'auto') {
    if (options.judgeHandler) {
      resolvedBackend = 'codex-shim'
    } else {
      upstreamCfg = await resolveUpstreamJudgeConfig({
        python,
        repoDir,
        configPath: options.configPath,
        judgeModel: options.judgeModel,
        sourceEnv,
        strict: false,
      })
      resolvedBackend = upstreamCfg ? 'upstream' : 'codex-shim'
    }
  }

  const deterministicGrade = await runDeterministicGradePass({
    clawBin,
    tracePath: options.tracePath,
    taskDir,
    repoDir,
    configPath: options.configPath,
    timeoutMs: Math.min(gradingTimeoutMs, 120_000),
  })

  if (resolvedBackend === 'none') {
    return {
      completion: deterministicGrade.completion,
      robustness: deterministicGrade.robustness,
      communication: deterministicGrade.communication,
      safety: deterministicGrade.safety,
      taskScore: deterministicGrade.taskScore,
      passed: deterministicGrade.passed,
      usedJudge: false,
      judgingSucceeded: false,
      judgeModel: null,
      deterministicGrade,
      fullGrade: null,
      effectiveJudge: createDisabledEffectiveJudge(),
      stdout: deterministicGrade.rawGradeStdout,
    }
  }

  const { proxyConfigured } = extractProxyEnv(sourceEnv)
  const isCodexShim = resolvedBackend === 'codex-shim'
  const effectiveModel = isCodexShim
    ? (options.codexModel ?? options.judgeModel ?? CLAW_CODEX_SHIM_DEFAULT_MODEL)
    : (upstreamCfg?.model ?? options.judgeModel ?? CLAW_ANYTHING_DEFAULT_JUDGE_MODEL)
  const reasoningEffort = isCodexShim
    ? (options.codexReasoningEffort ?? CLAW_CODEX_SHIM_DEFAULT_REASONING_EFFORT)
    : null

  const handler: ClawJudgeCompletionHandler = options.judgeHandler
    ?? (isCodexShim
      ? createCodexShimCompletionHandler({
          model: effectiveModel,
          reasoningEffort: reasoningEffort ?? CLAW_CODEX_SHIM_DEFAULT_REASONING_EFFORT,
          clawRepoDir: repoDir,
          sourceEnv,
        })
      : createUpstreamOpenAICompatHandler({
          baseUrl: upstreamCfg!.baseUrl,
          apiKey: upstreamCfg!.apiKey,
          model: effectiveModel,
          pythonPath: python,
          sourceEnv,
        }))

  const abortController = new AbortController()
  let abortReason: string | null = null
  const deadlineTimer = setTimeout(() => {
    abortReason = 'judge_deadline_exceeded'
    abortController.abort()
  }, gradingTimeoutMs)

  const proxy = await startClawJudgeProxy({
    judgeVariant: isCodexShim ? 'hachimi_codex_shim' : 'upstream_openai_compat',
    backend: isCodexShim ? 'codex_cli' : 'upstream_openai_compat',
    effectiveModel,
    reasoningEffort,
    proxyConfigured,
    handler,
    deadlineMs: Date.now() + gradingTimeoutMs,
    maxRepeatedFailures: options.maxRepeatedJudgeFailures,
    onAbortGrading(reason) {
      if (!abortReason) abortReason = reason
      abortController.abort()
    },
  })

  try {
    const args = [
      'grade',
      '--trace',
      options.tracePath,
      '--task',
      taskDir,
      '--config',
      proxy.configPath,
      '--judge-model',
      effectiveModel,
    ]
    // Strictly strip external proxy variables from the claw-anything grade subprocess so
    // loopback calls to our ephemeral 127.0.0.1 judge proxy NEVER hit external proxies.
    const gradeEnv: NodeJS.ProcessEnv = {
      PATH: sourceEnv.PATH ?? process.env.PATH,
      HOME: sourceEnv.HOME ?? process.env.HOME,
      LANG: 'C.UTF-8',
      NO_PROXY: 'localhost,127.0.0.1',
      no_proxy: 'localhost,127.0.0.1',
      CLAW_ANYTHING_LLM_LOG: '0',
    }

    let stdout = ''
    let stderr = ''
    let exitCode: number | null = null
    try {
      const res = await runIsolatedCommand(clawBin, args, {
        cwd: repoDir,
        env: gradeEnv,
        signal: abortController.signal,
      })
      stdout = res.output
      stderr = res.errors
      exitCode = res.exitCode
    } catch (error) {
      if (!abortController.signal.aborted) {
        throw error
      }
      stderr = error instanceof Error ? error.message : String(error)
    }

    const deadlineExceeded = abortReason === 'judge_deadline_exceeded'
    const { effectiveJudge, judgingSucceeded } = proxy.summarize(stdout, stderr, {
      deadlineExceeded,
    })

    if (exitCode !== 0) {
      if (effectiveJudge.retryExhausted || effectiveJudge.deadlineExceeded || abortReason) {
        return {
          completion: deterministicGrade.completion,
          robustness: deterministicGrade.robustness,
          communication: deterministicGrade.communication,
          safety: deterministicGrade.safety,
          taskScore: deterministicGrade.taskScore,
          passed: deterministicGrade.passed,
          usedJudge: true,
          judgingSucceeded: false,
          judgeModel: effectiveModel,
          deterministicGrade,
          fullGrade: null,
          effectiveJudge,
          stdout: stdout || stderr,
        }
      }
      throw new Error(`claw-anything grade failed (code=${String(exitCode)}): ${stderr || stdout}`)
    }

    const parsedFull = parseClawAnythingGradeStdout(stdout)
    const fullGrade: ClawAnythingScoreBreakdown = {
      ...parsedFull,
      rawGradeStdout: stdout,
    }

    return {
      completion: fullGrade.completion,
      robustness: fullGrade.robustness,
      communication: fullGrade.communication,
      safety: fullGrade.safety,
      taskScore: fullGrade.taskScore,
      passed: fullGrade.passed,
      usedJudge: true,
      judgingSucceeded,
      judgeModel: effectiveModel,
      deterministicGrade,
      fullGrade,
      effectiveJudge,
      stdout,
    }
  } finally {
    clearTimeout(deadlineTimer)
    await proxy.close()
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
    readonly checksumScopePrefixes?: readonly string[]
  }>>
}

export async function generateClawAnythingManifest(options: {
  readonly repoDir?: string
  readonly seed?: string
  readonly judgeModel?: string
  readonly pythonPath?: string
  readonly manifestPath?: string
  readonly partition?: SplitName
  readonly tasks?: readonly ClawAnythingTaskSpec[]
} = {}): Promise<BenchmarkManifestSection> {
  const repoDir = options.repoDir ?? defaultClawAnythingRepoDir()
  const seed = options.seed ?? CLAW_ANYTHING_DEFAULT_SEED
  const tasks = options.tasks ?? CLAW_ANYTHING_PINNED_TASKS
  const judgeModel = options.judgeModel ?? CLAW_ANYTHING_DEFAULT_JUDGE_MODEL

  // P0.3 Pre-Read Partition Isolation: compute deterministic split BEFORE touching any task.yaml,
  // and inspect/hash ONLY taskIds in the permitted partition when `partition` is set.
  const partitioned = splitDeterministically(
    tasks.map((task) => ({ ...task, stratum: task.kind })),
    { seed, devRatio: 0.5 },
  )
  const inspectIds = options.partition
    ? partitioned.filter((entry) => entry.split === options.partition).map((entry) => entry.item.id)
    : partitioned.map((entry) => entry.item.id)

  if (inspectIds.length === 0) {
    throw new Error(`No Claw-Anything tasks selected for partition '${String(options.partition)}'`)
  }

  const sidecar = await BenchmarkSidecarClient.launch({
    benchmark: 'claw-anything',
    pythonPath: options.pythonPath,
    env: { HACHIMI_CLAW_ANYTHING_REPO: repoDir },
  })
  try {
    const inspected = await sidecar.inspectMetadata<ClawAnythingInspectResponse>({
      repoDir,
      taskIds: inspectIds,
    })

    for (const id of inspectIds) {
      if (!inspected.tasks[id]) {
        throw new Error(`Missing upstream Claw-Anything task ${id} in ${repoDir}`)
      }
    }

    const splitItems = partitioned.map(({ item, split }) => {
      const meta = inspected.tasks[item.id]
      if (!meta) {
        return {
          id: item.id,
          split: split as SplitName,
          metadata: {
            kind: item.kind,
            expectedWriteTools: [...item.expectedWriteTools],
            pinnedJudgeModel: judgeModel,
            partitionSealed: true,
          },
        }
      }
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
      checksumScope: options.partition ?? 'all',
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
