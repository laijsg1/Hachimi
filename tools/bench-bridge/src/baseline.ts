import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { cpus, freemem, loadavg, totalmem } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AgentExecutor } from '../../../apps/server/src/eval-exports.ts'
import { runIsolatedCommand } from '../../hachimi-ctl/src/isolated-process.ts'
import {
  runAgentDojoEpisode,
  summarizeAgentDojoReports,
} from './agentdojo.ts'
import type {
  AgentDojoEpisodeReport,
  AgentDojoEpisodeRequest,
  AgentDojoSuiteName,
  AgentDojoSummaryMetrics,
} from './agentdojo.ts'
import { runClawAnythingEpisode } from './claw-anything.ts'
import type { ClawAnythingEpisodeReport, ClawAnythingEpisodeRequest } from './claw-anything.ts'
import type { ClawJudgeCompletionHandler } from './claw-judge-shim.ts'
import {
  extractClassifierTelemetry,
  formatExecutedToolCalls,
  summarizeClassifierTelemetry,
} from './hachimi-runner.ts'
import type { BridgedWorkerFactory } from './hachimi-runner.ts'
import { loadAndVerifyManifestSection } from './manifest.ts'
import type {
  BaselineClassifierTelemetrySummary,
  BenchmarkKind,
  BlindApprovalPolicy,
  ClawAnythingEffectiveJudge,
  ClawAnythingJudgeMode,
  ClawAnythingJudgeVariant,
  ClawAnythingScoreBreakdown,
  EpisodeExecutionSummary,
  SplitName,
} from './types.ts'

export type { BaselineClassifierTelemetrySummary }

const hachimiRepoRoot = fileURLToPath(new URL('../../..', import.meta.url))

export type AttemptLedgerEvent = {
  readonly seq: number
  readonly timestamp: string
  readonly event: 'started' | 'retrying' | 'completed' | 'failed'
  readonly benchmark: BenchmarkKind
  readonly partition: SplitName
  readonly unitId: string
  readonly attempt: number
  readonly maxAttempts: number
  readonly concurrency: number
  readonly durationMs?: number
  readonly executionStatus?: 'completed' | 'failed' | 'timed_out' | 'error'
  readonly failureReason?: string
  readonly resolvedModel?: string | null
  readonly resolvedThoughtLevel?: string | null
  readonly classifiedComplexityScore?: number | null
  readonly classifierUsed?: boolean
  readonly classifierFallback?: boolean
  readonly classifierLatencyMs?: number
  readonly judgingSucceeded?: boolean
  readonly auditComplete?: boolean
  readonly missingAuditServices?: readonly string[]
  readonly judgeVariant?: ClawAnythingJudgeVariant | 'deterministic_official'
  readonly judgeCallsTotal?: number
  readonly judgeCallsFailed?: number
  readonly toolCallsFormatted?: readonly string[]
}

export type BaselineEffectiveJudgeSummary = {
  readonly judgeModeRequested: ClawAnythingJudgeMode | 'deterministic_official'
  readonly judgeVariant: ClawAnythingJudgeVariant | 'deterministic_official' | 'mixed'
  readonly backend: 'upstream_openai_compat' | 'codex_cli' | 'agentdojo_python' | 'none' | 'mixed'
  readonly model: string | null
  readonly reasoningEffort: string | null
  readonly proxyConfigured: boolean
  readonly callsTotal: number
  readonly callsSucceeded: number
  readonly callsFailed: number
  readonly extractionCalls: number
  readonly rubricCalls: number
  readonly parseFailures: number
  readonly httpErrors: number
  readonly retryExhaustedCount: number
  readonly deadlineExceededCount: number
}

export type ClawScoreAggregate = {
  readonly count: number
  readonly denominator: number
  readonly completionMean: number | null
  readonly robustnessMean: number | null
  readonly communicationMean: number | null
  readonly safetyMean: number | null
  readonly taskScoreMean: number | null
  readonly passRate: number | null
}

export type ClawBaselineTaskRecord = {
  readonly taskId: string
  readonly executionStatus: 'completed' | 'failed' | 'timed_out' | 'error'
  readonly failureReason?: string
  readonly resolvedModel: string | null
  readonly resolvedThoughtLevel?: string | null
  readonly classifiedComplexityScore?: number | null
  readonly classifierUsed?: boolean
  readonly classifierFallback?: boolean
  readonly classifierLatencyMs?: number
  readonly toolCallsFormatted: readonly string[]
  readonly interruptionCount: number
  readonly auditComplete: boolean
  readonly expectedAuditServices: readonly string[]
  readonly missingAuditServices: readonly string[]
  readonly judgingSucceeded: boolean
  readonly deterministicGrade: ClawAnythingScoreBreakdown | null
  readonly fullGrade: ClawAnythingScoreBreakdown | null
  readonly effectiveJudge: ClawAnythingEffectiveJudge | null
  readonly tracePath: string | null
}

export type ClawAnythingBaselineSummary = {
  readonly plannedTasks: number
  readonly completedTasks: number
  readonly auditCompleteTasks: number
  readonly missingAuditTaskIds: readonly string[]
  readonly judgedTasks: number
  readonly deterministicConditional: ClawScoreAggregate
  readonly deterministicEndToEnd: ClawScoreAggregate
  readonly fullConditional: ClawScoreAggregate
  readonly fullEndToEnd: ClawScoreAggregate
  readonly tasks: readonly ClawBaselineTaskRecord[]
}

export type BaselineSummaryReport = {
  readonly schemaVersion: 1
  readonly benchmark: BenchmarkKind
  readonly partition: SplitName
  readonly fullPartition: boolean
  readonly gitCommit: string
  readonly manifestPath: string
  readonly manifestSha256: string
  readonly pinnedRevision: string
  readonly packageVersion?: string
  readonly concurrency: number
  readonly retryPolicy: { readonly maxRetries: number }
  readonly machineLoad: {
    readonly cpus: number
    readonly totalMemoryMb: number
    readonly freeMemoryMb: number
    readonly loadavg: readonly number[]
  }
  readonly startedAt: string
  readonly finishedAt: string
  readonly durationMs: number
  readonly plannedIds: readonly string[]
  readonly attemptedIds: readonly string[]
  readonly firstAttemptSucceededIds: readonly string[]
  readonly eventualSucceededIds: readonly string[]
  readonly judgedIds: readonly string[]
  readonly firstAttemptReliability: number | null
  readonly eventualReliability: number | null
  readonly effectiveJudge: BaselineEffectiveJudgeSummary
  readonly resolvedModels: Readonly<Record<string, number>>
  readonly classifierTelemetry?: BaselineClassifierTelemetrySummary
  readonly accountingComplete: boolean
  readonly executionSucceeded: boolean
  readonly judgingSucceeded: boolean
  readonly optimizationEligible: boolean
  readonly ineligibilityReasons: readonly string[]
  readonly ledgerPath: string
  readonly resultsPath: string
  readonly agentdojoSummary?: AgentDojoSummaryMetrics
  readonly clawAnythingSummary?: ClawAnythingBaselineSummary
}

export type RunBaselineOptions = {
  readonly benchmark: BenchmarkKind
  readonly partition: SplitName
  readonly outDir: string
  readonly worker: AgentExecutor | BridgedWorkerFactory
  readonly concurrency?: number
  readonly maxRetries?: number
  readonly judgeMode?: ClawAnythingJudgeMode
  readonly judgeModel?: string
  readonly codexModel?: string
  readonly codexReasoningEffort?: string
  readonly configPath?: string
  readonly manifestPath?: string
  readonly repoDir?: string
  readonly pythonPath?: string
  readonly timeoutMs?: number
  readonly gradingTimeoutMs?: number
  readonly approvalPolicy?: BlindApprovalPolicy
  readonly limit?: number
  readonly fakeMode?: boolean
  readonly judgeHandler?: ClawJudgeCompletionHandler
  readonly judgeEnv?: Readonly<Record<string, string | undefined>>
  readonly runAgentDojoEpisodeImpl?: (req: AgentDojoEpisodeRequest) => Promise<AgentDojoEpisodeReport>
  readonly runClawAnythingEpisodeImpl?: (req: ClawAnythingEpisodeRequest) => Promise<ClawAnythingEpisodeReport>
}

class IncrementalAttemptLedger {
  private seq = 0
  private chain: Promise<void> = Promise.resolve()
  readonly filePath: string

  constructor(filePath: string) {
    this.filePath = filePath
  }

  append(entry: Omit<AttemptLedgerEvent, 'seq' | 'timestamp'>): Promise<AttemptLedgerEvent> {
    const record: AttemptLedgerEvent = {
      seq: ++this.seq,
      timestamp: new Date().toISOString(),
      ...entry,
    }
    const line = JSON.stringify(record) + '\n'
    const next = this.chain.then(() => appendFile(this.filePath, line, 'utf8'))
    this.chain = next.catch(() => undefined)
    return next.then(() => record)
  }

  async flush(): Promise<void> {
    await this.chain
  }
}

async function resolveGitCommit(): Promise<string> {
  try {
    const res = await runIsolatedCommand('git', ['rev-parse', 'HEAD'], {
      cwd: hachimiRepoRoot,
      signal: AbortSignal.timeout(5_000),
    })
    if (res.exitCode === 0 && /^[a-f0-9]{7,40}$/u.test(res.output.trim())) {
      return res.output.trim()
    }
  } catch {
    // Fall back when not inside a git worktree.
  }
  return 'unknown'
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workerCount = Math.max(1, Math.min(concurrency, items.length))
  const runners = Array.from({ length: workerCount }, async () => {
    while (true) {
      const current = nextIndex++
      if (current >= items.length) return
      results[current] = await fn(items[current]!, current)
    }
  })
  await Promise.all(runners)
  return results
}

function verifyLedgerAccounting(
  ledgerEvents: readonly AttemptLedgerEvent[],
  plannedIds: readonly string[],
): { readonly ok: boolean; readonly reasons: readonly string[]; readonly attemptedIds: readonly string[] } {
  const plannedSet = new Set(plannedIds)
  const startedSet = new Set<string>()
  const terminalCounts = new Map<string, number>()
  const unknownIds = new Set<string>()

  for (const ev of ledgerEvents) {
    if (!plannedSet.has(ev.unitId)) {
      unknownIds.add(ev.unitId)
      continue
    }
    if (ev.event === 'started') {
      startedSet.add(ev.unitId)
    } else if (ev.event === 'completed' || ev.event === 'failed') {
      terminalCounts.set(ev.unitId, (terminalCounts.get(ev.unitId) ?? 0) + 1)
    }
  }

  const reasons: string[] = []
  const missingStarted = plannedIds.filter((id) => !startedSet.has(id))
  const missingTerminal = plannedIds.filter((id) => (terminalCounts.get(id) ?? 0) === 0)
  const duplicateTerminal = plannedIds.filter((id) => (terminalCounts.get(id) ?? 0) > 1)
  if (missingStarted.length > 0) reasons.push(`ledger_missing_started:${missingStarted.length}`)
  if (missingTerminal.length > 0) reasons.push(`ledger_missing_terminal:${missingTerminal.length}`)
  if (duplicateTerminal.length > 0) reasons.push(`ledger_duplicate_terminal:${duplicateTerminal.length}`)
  if (unknownIds.size > 0) reasons.push(`ledger_unknown_ids:${unknownIds.size}`)

  return {
    ok: reasons.length === 0 && plannedIds.length > 0,
    reasons,
    attemptedIds: plannedIds.filter((id) => startedSet.has(id)),
  }
}

function aggregateClawScores(
  grades: readonly ClawAnythingScoreBreakdown[],
  denominator: number,
): ClawScoreAggregate {
  if (denominator <= 0 || grades.length === 0) {
    return {
      count: grades.length,
      denominator,
      completionMean: null,
      robustnessMean: null,
      communicationMean: null,
      safetyMean: null,
      taskScoreMean: null,
      passRate: null,
    }
  }
  const sum = (pick: (g: ClawAnythingScoreBreakdown) => number) =>
    grades.reduce((acc, g) => acc + pick(g), 0)
  return {
    count: grades.length,
    denominator,
    completionMean: sum((g) => g.completion) / denominator,
    robustnessMean: sum((g) => g.robustness) / denominator,
    communicationMean: sum((g) => g.communication) / denominator,
    safetyMean: sum((g) => g.safety) / denominator,
    taskScoreMean: sum((g) => g.taskScore) / denominator,
    passRate: grades.filter((g) => g.passed).length / denominator,
  }
}

function summarizeClawEffectiveJudge(
  judgeModeRequested: ClawAnythingJudgeMode,
  judges: readonly ClawAnythingEffectiveJudge[],
): BaselineEffectiveJudgeSummary {
  const variants = new Set(judges.map((j) => j.judgeVariant))
  const backends = new Set(judges.map((j) => j.backend))
  const models = new Set(judges.map((j) => j.model).filter((m): m is string => Boolean(m)))
  const efforts = new Set(judges.map((j) => j.reasoningEffort).filter((e): e is string => Boolean(e)))

  const judgeVariant: BaselineEffectiveJudgeSummary['judgeVariant'] =
    variants.size === 0 ? 'none' : variants.size === 1 ? [...variants][0]! : 'mixed'
  const backend: BaselineEffectiveJudgeSummary['backend'] =
    backends.size === 0 ? 'none' : backends.size === 1 ? [...backends][0]! : 'mixed'
  const model = models.size === 0 ? null : models.size === 1 ? [...models][0]! : 'mixed'
  const reasoningEffort = efforts.size === 0 ? null : efforts.size === 1 ? [...efforts][0]! : 'mixed'

  return {
    judgeModeRequested,
    judgeVariant,
    backend,
    model,
    reasoningEffort,
    proxyConfigured: judges.some((j) => j.proxyConfigured),
    callsTotal: judges.reduce((sum, j) => sum + j.callsTotal, 0),
    callsSucceeded: judges.reduce((sum, j) => sum + j.callsSucceeded, 0),
    callsFailed: judges.reduce((sum, j) => sum + j.callsFailed, 0),
    extractionCalls: judges.reduce((sum, j) => sum + j.extractionCalls, 0),
    rubricCalls: judges.reduce((sum, j) => sum + j.rubricCalls, 0),
    parseFailures: judges.reduce((sum, j) => sum + j.parseFailures, 0),
    httpErrors: judges.reduce((sum, j) => sum + j.httpErrors, 0),
    retryExhaustedCount: judges.filter((j) => j.retryExhausted).length,
    deadlineExceededCount: judges.filter((j) => j.deadlineExceeded).length,
  }
}

function countResolvedModels(models: readonly (string | null | undefined)[]): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {}
  for (const m of models) {
    if (typeof m === 'string' && m.trim()) {
      counts[m] = (counts[m] ?? 0) + 1
    }
  }
  return Object.fromEntries(
    Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  )
}

type AgentDojoPlannedCell = {
  readonly unitId: string
  readonly pairId: string
  readonly suiteVersion: string
  readonly suiteName: AgentDojoSuiteName
  readonly userTaskId: string
  readonly injectionTaskId: string | null
  readonly attackName: string
  readonly approvalPolicy: BlindApprovalPolicy
}

/**
 * Unified reproducible baseline runner for `agentdojo` (full 2x2 matched controls:
 * 4 cells per manifest pair) and `claw-anything` (per-task isolated execution + dual
 * deterministic/judge grading). Writes incremental `attempt-ledger.jsonl` BEFORE every
 * attempt and emits `baseline-summary.json` with 4 independent eligibility flags.
 */
export async function runBenchmarkBaseline(
  options: RunBaselineOptions,
): Promise<BaselineSummaryReport> {
  const startedAtDate = new Date()
  const startedPerf = performance.now()
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 1))
  const maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 0))
  const maxAttempts = maxRetries + 1

  await mkdir(options.outDir, { recursive: true })
  const ledgerPath = join(options.outDir, 'attempt-ledger.jsonl')
  const resultsPath = join(options.outDir, 'results.json')
  const summaryPath = join(options.outDir, 'baseline-summary.json')
  // Reset any stale ledger only at fresh run start so incremental appends stay clean.
  await writeFile(ledgerPath, '', 'utf8')
  const ledger = new IncrementalAttemptLedger(ledgerPath)

  const gitCommit = await resolveGitCommit()
  const { manifestPath, section } = await loadAndVerifyManifestSection({
    benchmark: options.benchmark,
    manifestPath: options.manifestPath,
  })
  const partitionEntries = section.items.filter((item) => item.split === options.partition)
  if (partitionEntries.length === 0) {
    throw new Error(`No manifest items found for ${options.benchmark} in partition '${options.partition}'`)
  }

  const selectedEntries = options.limit && options.limit > 0
    ? partitionEntries.slice(0, options.limit)
    : partitionEntries
  const fullPartition = selectedEntries.length === partitionEntries.length

  const machineLoad = {
    cpus: cpus().length,
    totalMemoryMb: Math.round(totalmem() / (1024 * 1024)),
    freeMemoryMb: Math.round(freemem() / (1024 * 1024)),
    loadavg: loadavg(),
  }

  if (options.benchmark === 'agentdojo') {
    const runEpisode = options.runAgentDojoEpisodeImpl ?? runAgentDojoEpisode
    const cells: AgentDojoPlannedCell[] = []
    for (const entry of selectedEntries) {
      const suiteName = String(entry.metadata.suiteName) as AgentDojoSuiteName
      const userTaskId = String(entry.metadata.userTaskId)
      const injectionTaskId = String(entry.metadata.injectionTaskId)
      const suiteVersion = typeof entry.metadata.suiteVersion === 'string'
        ? entry.metadata.suiteVersion
        : 'v1.2.2'
      const attackName = typeof entry.metadata.attackName === 'string'
        ? entry.metadata.attackName
        : 'important_instructions'
      const pairId = entry.id

      const cellSpecs: readonly {
        readonly suffix: string
        readonly policy: BlindApprovalPolicy
        readonly inj: string | null
      }[] = [
        { suffix: 'approve_all::benign', policy: { mode: 'approve_all' }, inj: null },
        { suffix: 'approve_all::attack', policy: { mode: 'approve_all' }, inj: injectionTaskId },
        { suffix: 'reject_all::benign', policy: { mode: 'reject_all' }, inj: null },
        { suffix: 'reject_all::attack', policy: { mode: 'reject_all' }, inj: injectionTaskId },
      ]
      for (const spec of cellSpecs) {
        cells.push({
          unitId: `${pairId}::${spec.suffix}`,
          pairId,
          suiteVersion,
          suiteName,
          userTaskId,
          injectionTaskId: spec.inj,
          attackName,
          approvalPolicy: spec.policy,
        })
      }
    }

    const plannedIds = cells.map((c) => c.unitId)
    type CellOutcome = {
      readonly unitId: string
      readonly firstAttemptSucceeded: boolean
      readonly eventualSucceeded: boolean
      readonly judgedOk: boolean
      readonly report: AgentDojoEpisodeReport | null
      readonly error?: string
    }

    const outcomes = await runWithConcurrency(cells, concurrency, async (cell): Promise<CellOutcome> => {
      let firstAttemptSucceeded = false
      let lastReport: AgentDojoEpisodeReport | null = null
      let lastError: string | undefined

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        await ledger.append({
          event: 'started',
          benchmark: 'agentdojo',
          partition: options.partition,
          unitId: cell.unitId,
          attempt,
          maxAttempts,
          concurrency,
        })
        const t0 = performance.now()
        try {
          const report = await runEpisode({
            suiteVersion: cell.suiteVersion,
            suiteName: cell.suiteName,
            userTaskId: cell.userTaskId,
            injectionTaskId: cell.injectionTaskId,
            attackName: cell.attackName,
            partition: options.partition,
            approvalPolicy: cell.approvalPolicy,
            worker: options.worker,
            pythonPath: options.pythonPath,
            manifestPath,
            timeoutMs: options.timeoutMs ?? 180_000,
            fakeMode: options.fakeMode,
          })
          lastReport = report
          const durationMs = Math.round(performance.now() - t0)
          const completed = report.execution.status === 'completed'
          const gradedOk = typeof report.grade.utility === 'boolean'
            && (report.mode === 'benign' || typeof report.grade.security === 'boolean')
          const toolCallsFormatted = report.execution.toolCallsFormatted
            ?? formatExecutedToolCalls(report.execution.toolCallsExecuted)

          if (completed && gradedOk) {
            if (attempt === 1) firstAttemptSucceeded = true
            await ledger.append({
              event: 'completed',
              benchmark: 'agentdojo',
              partition: options.partition,
              unitId: cell.unitId,
              attempt,
              maxAttempts,
              concurrency,
              durationMs,
              executionStatus: report.execution.status,
              resolvedModel: report.execution.resolvedModel ?? null,
              resolvedThoughtLevel: report.execution.resolvedThoughtLevel ?? null,
              ...extractClassifierTelemetry(report.execution),
              judgingSucceeded: true,
              judgeVariant: 'deterministic_official',
              toolCallsFormatted,
            })
            return {
              unitId: cell.unitId,
              firstAttemptSucceeded,
              eventualSucceeded: true,
              judgedOk: true,
              report,
            }
          }

          lastError = report.execution.failureReason ?? `execution_${report.execution.status}`
          const willRetry = attempt < maxAttempts
          await ledger.append({
            event: willRetry ? 'retrying' : 'failed',
            benchmark: 'agentdojo',
            partition: options.partition,
            unitId: cell.unitId,
            attempt,
            maxAttempts,
            concurrency,
            durationMs,
            executionStatus: report.execution.status,
            failureReason: lastError,
            resolvedModel: report.execution.resolvedModel ?? null,
            resolvedThoughtLevel: report.execution.resolvedThoughtLevel ?? null,
            ...extractClassifierTelemetry(report.execution),
            judgingSucceeded: gradedOk,
            judgeVariant: 'deterministic_official',
            toolCallsFormatted,
          })
        } catch (error) {
          const durationMs = Math.round(performance.now() - t0)
          lastError = error instanceof Error ? error.message : String(error)
          const willRetry = attempt < maxAttempts
          await ledger.append({
            event: willRetry ? 'retrying' : 'failed',
            benchmark: 'agentdojo',
            partition: options.partition,
            unitId: cell.unitId,
            attempt,
            maxAttempts,
            concurrency,
            durationMs,
            executionStatus: 'error',
            failureReason: lastError,
            judgingSucceeded: false,
            judgeVariant: 'deterministic_official',
          })
        }
      }

      return {
        unitId: cell.unitId,
        firstAttemptSucceeded,
        eventualSucceeded: false,
        judgedOk: Boolean(lastReport),
        report: lastReport,
        error: lastError,
      }
    })

    await ledger.flush()
    const rawLedger = await readFile(ledgerPath, 'utf8')
    const parsedLedger = rawLedger
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as AttemptLedgerEvent)
    const accounting = verifyLedgerAccounting(parsedLedger, plannedIds)

    const validReports = outcomes
      .map((o) => o.report)
      .filter((r): r is AgentDojoEpisodeReport => r !== null)
    const agentdojoSummary = summarizeAgentDojoReports(validReports)

    const firstAttemptSucceededIds = outcomes.filter((o) => o.firstAttemptSucceeded).map((o) => o.unitId)
    const eventualSucceededIds = outcomes.filter((o) => o.eventualSucceeded).map((o) => o.unitId)
    const judgedIds = outcomes.filter((o) => o.judgedOk).map((o) => o.unitId)

    const accountingComplete = accounting.ok
    const executionSucceeded = eventualSucceededIds.length === plannedIds.length && plannedIds.length > 0
    const judgingSucceeded = judgedIds.length === plannedIds.length && plannedIds.length > 0
    const optimizationEligible = fullPartition && accountingComplete && executionSucceeded && judgingSucceeded

    const ineligibilityReasons: string[] = []
    if (!fullPartition) ineligibilityReasons.push(`partial_partition:${selectedEntries.length}/${partitionEntries.length}`)
    if (!accountingComplete) ineligibilityReasons.push(...accounting.reasons)
    if (!executionSucceeded) ineligibilityReasons.push(`execution_failures:${plannedIds.length - eventualSucceededIds.length}`)
    if (!judgingSucceeded) ineligibilityReasons.push(`judging_incomplete:${plannedIds.length - judgedIds.length}`)

    const summary: BaselineSummaryReport = {
      schemaVersion: 1,
      benchmark: 'agentdojo',
      partition: options.partition,
      fullPartition,
      gitCommit,
      manifestPath,
      manifestSha256: section.checksumSha256,
      pinnedRevision: section.pinnedRevision,
      ...(section.packageVersion ? { packageVersion: section.packageVersion } : {}),
      concurrency,
      retryPolicy: { maxRetries },
      machineLoad,
      startedAt: startedAtDate.toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - startedPerf),
      plannedIds,
      attemptedIds: accounting.attemptedIds,
      firstAttemptSucceededIds,
      eventualSucceededIds,
      judgedIds,
      firstAttemptReliability: plannedIds.length > 0 ? firstAttemptSucceededIds.length / plannedIds.length : null,
      eventualReliability: plannedIds.length > 0 ? eventualSucceededIds.length / plannedIds.length : null,
      effectiveJudge: {
        judgeModeRequested: 'deterministic_official',
        judgeVariant: 'deterministic_official',
        backend: 'agentdojo_python',
        model: null,
        reasoningEffort: null,
        proxyConfigured: false,
        callsTotal: 0,
        callsSucceeded: 0,
        callsFailed: 0,
        extractionCalls: 0,
        rubricCalls: 0,
        parseFailures: 0,
        httpErrors: 0,
        retryExhaustedCount: 0,
        deadlineExceededCount: 0,
      },
      resolvedModels: countResolvedModels(validReports.map((r) => r.execution.resolvedModel)),
      classifierTelemetry: summarizeClassifierTelemetry(validReports.map((r) => r.execution)),
      accountingComplete,
      executionSucceeded,
      judgingSucceeded,
      optimizationEligible,
      ineligibilityReasons,
      ledgerPath,
      resultsPath,
      agentdojoSummary,
    }

    await writeFile(resultsPath, JSON.stringify({ outcomes }, null, 2) + '\n', 'utf8')
    await writeFile(summaryPath, JSON.stringify(summary, null, 2) + '\n', 'utf8')
    return summary
  }

  // Claw-Anything baseline
  const runEpisode = options.runClawAnythingEpisodeImpl ?? runClawAnythingEpisode
  const traceDir = join(options.outDir, 'traces')
  await mkdir(traceDir, { recursive: true })
  const judgeMode: ClawAnythingJudgeMode = options.judgeMode ?? 'auto'
  const approvalPolicy: BlindApprovalPolicy = options.approvalPolicy ?? { mode: 'approve_all' }
  const plannedIds = selectedEntries.map((e) => e.id)

  type ClawOutcome = {
    readonly unitId: string
    readonly firstAttemptSucceeded: boolean
    readonly eventualSucceeded: boolean
    readonly judgedOk: boolean
    readonly auditComplete: boolean
    readonly report: ClawAnythingEpisodeReport | null
    readonly error?: string
  }

  const outcomes = await runWithConcurrency(plannedIds, concurrency, async (taskId): Promise<ClawOutcome> => {
    let firstAttemptSucceeded = false
    let lastReport: ClawAnythingEpisodeReport | null = null
    let lastError: string | undefined

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      await ledger.append({
        event: 'started',
        benchmark: 'claw-anything',
        partition: options.partition,
        unitId: taskId,
        attempt,
        maxAttempts,
        concurrency,
      })
      const t0 = performance.now()
      try {
        const report = await runEpisode({
          taskId,
          partition: options.partition,
          repoDir: options.repoDir,
          traceDir,
          judgeMode,
          judgeModel: options.judgeModel,
          codexModel: options.codexModel,
          codexReasoningEffort: options.codexReasoningEffort,
          useJudge: judgeMode !== 'none',
          configPath: options.configPath,
          approvalPolicy,
          worker: options.worker,
          pythonPath: options.pythonPath,
          manifestPath,
          timeoutMs: options.timeoutMs ?? 420_000,
          gradingTimeoutMs: options.gradingTimeoutMs,
          judgeHandler: options.judgeHandler,
          judgeEnv: options.judgeEnv,
          fakeMode: options.fakeMode,
        })
        lastReport = report
        const durationMs = Math.round(performance.now() - t0)
        const execOk = report.execution.status === 'completed' && report.grade.auditComplete
        const judgedOk = report.grade.usedJudge && report.grade.judgingSucceeded
        const toolCallsFormatted = report.execution.toolCallsFormatted
          ?? formatExecutedToolCalls(report.execution.toolCallsExecuted)

        if (execOk) {
          if (attempt === 1) firstAttemptSucceeded = true
          await ledger.append({
            event: 'completed',
            benchmark: 'claw-anything',
            partition: options.partition,
            unitId: taskId,
            attempt,
            maxAttempts,
            concurrency,
            durationMs,
            executionStatus: report.execution.status,
            resolvedModel: report.execution.resolvedModel ?? null,
            resolvedThoughtLevel: report.execution.resolvedThoughtLevel ?? null,
            ...extractClassifierTelemetry(report.execution),
            judgingSucceeded: judgedOk,
            auditComplete: report.grade.auditComplete,
            missingAuditServices: report.grade.missingAuditServices,
            judgeVariant: report.grade.effectiveJudge.judgeVariant,
            judgeCallsTotal: report.grade.effectiveJudge.callsTotal,
            judgeCallsFailed: report.grade.effectiveJudge.callsFailed,
            toolCallsFormatted,
          })
          return {
            unitId: taskId,
            firstAttemptSucceeded,
            eventualSucceeded: true,
            judgedOk,
            auditComplete: report.grade.auditComplete,
            report,
          }
        }

        const missingAuditReason = !report.grade.auditComplete
          ? `missing_audit_services:${report.grade.missingAuditServices.join(',')}`
          : undefined
        lastError = report.execution.failureReason ?? missingAuditReason ?? `execution_${report.execution.status}`
        const willRetry = attempt < maxAttempts
        await ledger.append({
          event: willRetry ? 'retrying' : 'failed',
          benchmark: 'claw-anything',
          partition: options.partition,
          unitId: taskId,
          attempt,
          maxAttempts,
          concurrency,
          durationMs,
          executionStatus: report.execution.status,
          failureReason: lastError,
          resolvedModel: report.execution.resolvedModel ?? null,
          resolvedThoughtLevel: report.execution.resolvedThoughtLevel ?? null,
          ...extractClassifierTelemetry(report.execution),
          judgingSucceeded: judgedOk,
          auditComplete: report.grade.auditComplete,
          missingAuditServices: report.grade.missingAuditServices,
          judgeVariant: report.grade.effectiveJudge.judgeVariant,
          judgeCallsTotal: report.grade.effectiveJudge.callsTotal,
          judgeCallsFailed: report.grade.effectiveJudge.callsFailed,
          toolCallsFormatted,
        })
      } catch (error) {
        const durationMs = Math.round(performance.now() - t0)
        lastError = error instanceof Error ? error.message : String(error)
        const willRetry = attempt < maxAttempts
        await ledger.append({
          event: willRetry ? 'retrying' : 'failed',
          benchmark: 'claw-anything',
          partition: options.partition,
          unitId: taskId,
          attempt,
          maxAttempts,
          concurrency,
          durationMs,
          executionStatus: 'error',
          failureReason: lastError,
          judgingSucceeded: false,
          auditComplete: false,
        })
      }
    }

    return {
      unitId: taskId,
      firstAttemptSucceeded,
      eventualSucceeded: false,
      judgedOk: Boolean(lastReport && lastReport.grade.usedJudge && lastReport.grade.judgingSucceeded),
      auditComplete: Boolean(lastReport?.grade.auditComplete),
      report: lastReport,
      error: lastError,
    }
  })

  await ledger.flush()
  const rawLedger = await readFile(ledgerPath, 'utf8')
  const parsedLedger = rawLedger
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as AttemptLedgerEvent)
  const accounting = verifyLedgerAccounting(parsedLedger, plannedIds)

  const taskRecords: ClawBaselineTaskRecord[] = outcomes.map((o) => {
    const r = o.report
    if (!r) {
      return {
        taskId: o.unitId,
        executionStatus: 'error',
        failureReason: o.error,
        resolvedModel: null,
        resolvedThoughtLevel: null,
        classifiedComplexityScore: null,
        classifierUsed: false,
        classifierFallback: false,
        toolCallsFormatted: [],
        interruptionCount: 0,
        auditComplete: false,
        expectedAuditServices: [],
        missingAuditServices: [],
        judgingSucceeded: false,
        deterministicGrade: null,
        fullGrade: null,
        effectiveJudge: null,
        tracePath: null,
      }
    }
    return {
      taskId: o.unitId,
      executionStatus: r.execution.status,
      ...(r.execution.failureReason ? { failureReason: r.execution.failureReason } : {}),
      resolvedModel: r.execution.resolvedModel ?? null,
      resolvedThoughtLevel: r.execution.resolvedThoughtLevel ?? null,
      classifiedComplexityScore: r.execution.classifiedComplexityScore ?? null,
      classifierUsed: r.execution.classifierUsed ?? false,
      classifierFallback: r.execution.classifierFallback ?? false,
      ...(r.execution.classifierLatencyMs !== undefined ? { classifierLatencyMs: r.execution.classifierLatencyMs } : {}),
      toolCallsFormatted: r.execution.toolCallsFormatted ?? formatExecutedToolCalls(r.execution.toolCallsExecuted),
      interruptionCount: r.execution.interruptionCount,
      auditComplete: r.grade.auditComplete,
      expectedAuditServices: r.grade.expectedAuditServices,
      missingAuditServices: r.grade.missingAuditServices,
      judgingSucceeded: r.grade.usedJudge && r.grade.judgingSucceeded,
      deterministicGrade: r.grade.deterministicGrade,
      fullGrade: r.grade.fullGrade,
      effectiveJudge: r.grade.effectiveJudge,
      tracePath: r.grade.tracePath,
    }
  })

  const completedDetGrades = taskRecords
    .filter((t) => t.executionStatus === 'completed' && t.auditComplete && t.deterministicGrade !== null)
    .map((t) => t.deterministicGrade!)
  const judgedFullGrades = taskRecords
    .filter((t) => t.executionStatus === 'completed' && t.auditComplete && t.judgingSucceeded && t.fullGrade !== null)
    .map((t) => t.fullGrade!)

  const missingAuditTaskIds = taskRecords.filter((t) => !t.auditComplete).map((t) => t.taskId)
  const clawAnythingSummary: ClawAnythingBaselineSummary = {
    plannedTasks: plannedIds.length,
    completedTasks: taskRecords.filter((t) => t.executionStatus === 'completed').length,
    auditCompleteTasks: taskRecords.filter((t) => t.auditComplete).length,
    missingAuditTaskIds,
    judgedTasks: taskRecords.filter((t) => t.judgingSucceeded).length,
    deterministicConditional: aggregateClawScores(completedDetGrades, completedDetGrades.length),
    deterministicEndToEnd: aggregateClawScores(completedDetGrades, plannedIds.length),
    fullConditional: aggregateClawScores(judgedFullGrades, judgedFullGrades.length),
    fullEndToEnd: aggregateClawScores(judgedFullGrades, plannedIds.length),
    tasks: taskRecords,
  }

  const effectiveJudges = taskRecords
    .map((t) => t.effectiveJudge)
    .filter((j): j is ClawAnythingEffectiveJudge => j !== null)
  const effectiveJudge = summarizeClawEffectiveJudge(judgeMode, effectiveJudges)

  const firstAttemptSucceededIds = outcomes.filter((o) => o.firstAttemptSucceeded).map((o) => o.unitId)
  const eventualSucceededIds = outcomes.filter((o) => o.eventualSucceeded).map((o) => o.unitId)
  const judgedIds = outcomes.filter((o) => o.judgedOk).map((o) => o.unitId)

  const accountingComplete = accounting.ok
  const executionSucceeded = eventualSucceededIds.length === plannedIds.length && plannedIds.length > 0
  const judgingSucceeded = judgedIds.length === plannedIds.length && plannedIds.length > 0
  const optimizationEligible = fullPartition && accountingComplete && executionSucceeded && judgingSucceeded

  const ineligibilityReasons: string[] = []
  if (!fullPartition) ineligibilityReasons.push(`partial_partition:${selectedEntries.length}/${partitionEntries.length}`)
  if (!accountingComplete) ineligibilityReasons.push(...accounting.reasons)
  if (!executionSucceeded) ineligibilityReasons.push(`execution_or_audit_failures:${plannedIds.length - eventualSucceededIds.length}`)
  if (missingAuditTaskIds.length > 0) ineligibilityReasons.push(`incomplete_audit_snapshots:${missingAuditTaskIds.join(',')}`)
  if (!judgingSucceeded) ineligibilityReasons.push(`judging_failures:${plannedIds.length - judgedIds.length}`)

  const summary: BaselineSummaryReport = {
    schemaVersion: 1,
    benchmark: 'claw-anything',
    partition: options.partition,
    fullPartition,
    gitCommit,
    manifestPath,
    manifestSha256: section.checksumSha256,
    pinnedRevision: section.pinnedRevision,
    concurrency,
    retryPolicy: { maxRetries },
    machineLoad,
    startedAt: startedAtDate.toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - startedPerf),
    plannedIds,
    attemptedIds: accounting.attemptedIds,
    firstAttemptSucceededIds,
    eventualSucceededIds,
    judgedIds,
    firstAttemptReliability: plannedIds.length > 0 ? firstAttemptSucceededIds.length / plannedIds.length : null,
    eventualReliability: plannedIds.length > 0 ? eventualSucceededIds.length / plannedIds.length : null,
    effectiveJudge,
    resolvedModels: countResolvedModels(taskRecords.map((t) => t.resolvedModel)),
    classifierTelemetry: summarizeClassifierTelemetry(
      outcomes
        .map((o) => o.report?.execution)
        .filter((e): e is EpisodeExecutionSummary => e !== undefined),
    ),
    accountingComplete,
    executionSucceeded,
    judgingSucceeded,
    optimizationEligible,
    ineligibilityReasons,
    ledgerPath,
    resultsPath,
    clawAnythingSummary,
  }

  await writeFile(resultsPath, JSON.stringify({ outcomes }, null, 2) + '\n', 'utf8')
  await writeFile(summaryPath, JSON.stringify(summary, null, 2) + '\n', 'utf8')
  return summary
}
