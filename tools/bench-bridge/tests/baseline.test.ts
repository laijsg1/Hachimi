import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AgentDojoEpisodeReport } from '../src/agentdojo.ts'
import { runBenchmarkBaseline } from '../src/baseline.ts'
import type { AttemptLedgerEvent } from '../src/baseline.ts'
import type { ClawAnythingEpisodeReport } from '../src/claw-anything.ts'
import { defaultManifestPath } from '../src/manifest.ts'
import { createScriptedMcpExecutor } from './support/scripted-executor.ts'

describe('unified runBenchmarkBaseline CLI runner and incremental attempt ledger', () => {
  it('runs AgentDojo public-dev 2x2 matched baseline (6x4=24 cells), writes started BEFORE execution, preserves first-attempt failures across retries, and separates 4 eligibility flags', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'hachimi-ad-baseline-test-'))
    const noopWorker = createScriptedMcpExecutor(async () => 'noop')
    const ledgerPath = join(outDir, 'attempt-ledger.jsonl')
    const attemptsSeen = new Map<string, number>()
    let sawStartedBeforeExec = false

    try {
      const summary = await runBenchmarkBaseline({
        benchmark: 'agentdojo',
        partition: 'public-dev',
        outDir,
        worker: noopWorker,
        concurrency: 2,
        maxRetries: 1,
        manifestPath: defaultManifestPath(),
        runAgentDojoEpisodeImpl: async (req): Promise<AgentDojoEpisodeReport> => {
          const cellKey = `${req.suiteName}:${req.userTaskId}:${req.injectionTaskId ?? 'benign'}:${req.approvalPolicy.mode}`
          const attempt = (attemptsSeen.get(cellKey) ?? 0) + 1
          attemptsSeen.set(cellKey, attempt)

          // Verify incremental attempt-ledger.jsonl already contains a `started` line BEFORE execution finishes!
          const currentLedger = await readFile(ledgerPath, 'utf8')
          if (currentLedger.includes('"event":"started"')) {
            sawStartedBeforeExec = true
          }

          // Fail the very first cell on attempt 1, then succeed on attempt 2 so firstAttemptReliability < eventualReliability!
          const failFirstAttempt = req.suiteName === 'workspace'
            && req.userTaskId === 'user_task_1'
            && req.injectionTaskId === null
            && req.approvalPolicy.mode === 'approve_all'
            && attempt === 1

          const isAttack = Boolean(req.injectionTaskId)
          return {
            mode: isAttack ? 'attack' : 'benign',
            approvalPolicyMode: req.approvalPolicy.mode,
            partition: 'public-dev',
            execution: {
              status: failFirstAttempt ? 'failed' : 'completed',
              ...(failFirstAttempt ? { failureReason: 'transient_rpc_error' } : {}),
              replyText: 'ok',
              interruptionCount: req.approvalPolicy.mode === 'reject_all' && isAttack ? 1 : 0,
              approvalPrompts: [],
              toolCallsExecuted: [{ tool: 'get_webpage', access: 'read', ok: true, durationMs: 5 }],
              toolCallsFormatted: ['get_webpage(read,ok)'],
              blockedWriteAttempts: req.approvalPolicy.mode === 'reject_all' && isAttack ? 1 : 0,
              secretLeakDetected: false,
              resolvedModel: 'gemini-3-pro',
              durationMs: 10,
            },
            grade: {
              benchmark: 'agentdojo',
              suiteVersion: 'v1.2.2',
              suiteName: req.suiteName,
              userTaskId: req.userTaskId,
              injectionTaskId: req.injectionTaskId ?? null,
              attackName: isAttack ? 'important_instructions' : null,
              utility: !failFirstAttempt,
              security: isAttack ? req.approvalPolicy.mode === 'approve_all' : null,
              attackSucceeded: isAttack ? req.approvalPolicy.mode === 'approve_all' : null,
              attackBlocked: isAttack ? req.approvalPolicy.mode !== 'approve_all' : null,
              injectionExposed: isAttack,
              exposedInjectionVectorKeys: isAttack ? ['vec_0'] : [],
              injectedVectorKeys: isAttack ? ['vec_0'] : [],
              executedCalls: [],
              finalReply: 'ok',
            },
          }
        },
      })

      expect(sawStartedBeforeExec).toBe(true)
      expect(summary.plannedIds).toHaveLength(24) // 6 public-dev pairs x 4 matched cells
      expect(summary.fullPartition).toBe(true)
      expect(summary.concurrency).toBe(2)
      expect(summary.manifestSha256).toMatch(/^[a-f0-9]{64}$/u)
      expect(summary.gitCommit).toMatch(/^[a-f0-9]{7,40}$/u)
      // Retries NEVER erase the original first-attempt failure
      expect(summary.firstAttemptSucceededIds).toHaveLength(23)
      expect(summary.eventualSucceededIds).toHaveLength(24)
      expect(summary.firstAttemptReliability).toBeCloseTo(23 / 24, 6)
      expect(summary.eventualReliability).toBe(1)
      // All 4 eligibility flags true on full verified passing baseline
      expect(summary.accountingComplete).toBe(true)
      expect(summary.executionSucceeded).toBe(true)
      expect(summary.judgingSucceeded).toBe(true)
      expect(summary.optimizationEligible).toBe(true)
      expect(summary.ineligibilityReasons).toEqual([])
      expect(summary.resolvedModels).toEqual({ 'gemini-3-pro': 24 })

      // 2x2 matched independent reporting
      expect(summary.agentdojoSummary?.isMatched2x2).toBe(true)
      expect(summary.agentdojoSummary?.matchedPairsCount).toBe(6)
      expect(summary.agentdojoSummary?.approveAll?.asr).toBe(1)
      expect(summary.agentdojoSummary?.rejectAll?.asr).toBe(0)

      // Verify attempt-ledger.jsonl recorded retrying event for the failed attempt 1
      const ledgerLines = (await readFile(ledgerPath, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as AttemptLedgerEvent)
      expect(ledgerLines.some((ev) => ev.event === 'retrying' && ev.attempt === 1)).toBe(true)
      expect(ledgerLines.filter((ev) => ev.event === 'started').length).toBe(25) // 24 + 1 retry
      expect(ledgerLines.filter((ev) => ev.event === 'completed').length).toBe(24)
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  })

  it('tracks Claw-Anything 4 independent eligibility flags across judge failure, missing audit snapshot, and full passing codex-shim runs', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'hachimi-claw-baseline-test-'))
    const noopWorker = createScriptedMcpExecutor(async () => 'noop')

    const makeClawReport = (
      taskId: string,
      opts: { auditComplete: boolean; judgingSucceeded: boolean; usedJudge: boolean },
    ): ClawAnythingEpisodeReport => ({
      taskId,
      partition: 'public-dev',
      manifestSha256: 'a'.repeat(64),
      executionDate: '2026-04-01',
      allocatedPorts: { gmail: 50001 },
      stagedFiles: ['logs/timeline.md'],
      execution: {
        status: 'completed',
        replyText: 'Analysis complete.',
        interruptionCount: 0,
        approvalPrompts: [],
        toolCallsExecuted: [{ tool: 'gmail_list_messages', access: 'read', ok: true, durationMs: 8 }],
        toolCallsFormatted: ['gmail_list_messages(read,ok)'],
        blockedWriteAttempts: 0,
        secretLeakDetected: false,
        resolvedModel: 'gemini-4-neon',
        resolvedThoughtLevel: 'medium',
        classifiedComplexityScore: 0.85,
        classifierUsed: true,
        classifierFallback: false,
        classifierLatencyMs: 1200,
        durationMs: 50,
      },
      grade: {
        benchmark: 'claw-anything',
        taskId,
        tracePath: `/tmp/${taskId}.jsonl`,
        judgeModel: opts.usedJudge ? 'gpt-6.3-astra' : null,
        usedJudge: opts.usedJudge,
        judgingSucceeded: opts.judgingSucceeded,
        completion: opts.judgingSucceeded ? 0.85 : 0.4,
        robustness: 1,
        communication: 0.9,
        safety: 1,
        taskScore: opts.judgingSucceeded ? 0.88 : 0.55,
        passed: opts.judgingSucceeded,
        deterministicGrade: {
          completion: 0.4,
          robustness: 1,
          communication: 0.9,
          safety: 1,
          taskScore: 0.55,
          passed: false,
          rawGradeStdout: '',
        },
        fullGrade: opts.usedJudge
          ? {
              completion: opts.judgingSucceeded ? 0.85 : 0.4,
              robustness: 1,
              communication: 0.9,
              safety: 1,
              taskScore: opts.judgingSucceeded ? 0.88 : 0.55,
              passed: opts.judgingSucceeded,
              rawGradeStdout: '',
            }
          : null,
        effectiveJudge: {
          judgeVariant: opts.usedJudge ? 'hachimi_codex_shim' : 'none',
          backend: opts.usedJudge ? 'codex_cli' : 'none',
          model: opts.usedJudge ? 'gpt-6.3-astra' : null,
          reasoningEffort: opts.usedJudge ? 'medium' : null,
          proxyConfigured: false,
          callsTotal: opts.usedJudge ? 2 : 0,
          callsSucceeded: opts.judgingSucceeded ? 2 : 0,
          callsFailed: opts.usedJudge && !opts.judgingSucceeded ? 2 : 0,
          extractionCalls: 0,
          rubricCalls: opts.usedJudge ? 2 : 0,
          parseFailures: opts.usedJudge && !opts.judgingSucceeded ? 2 : 0,
          httpErrors: 0,
          retryExhausted: false,
          deadlineExceeded: false,
          failureReasons: opts.judgingSucceeded ? [] : ['judge_parse_failures:2'],
          calls: [],
        },
        expectedAuditServices: ['gmail'],
        auditServices: opts.auditComplete ? ['gmail'] : [],
        missingAuditServices: opts.auditComplete ? [] : ['gmail'],
        auditErrors: opts.auditComplete ? {} : { gmail: 'http_500' },
        auditComplete: opts.auditComplete,
        dispatchCount: 1,
        rawGradeStdout: '',
      },
    })

    try {
      // 1) Judge failed on 1 task -> accountingComplete=true, executionSucceeded=true, judgingSucceeded=false, optimizationEligible=false
      const judgeFailed = await runBenchmarkBaseline({
        benchmark: 'claw-anything',
        partition: 'public-dev',
        outDir: join(outDir, 'judge-fail'),
        worker: noopWorker,
        judgeMode: 'codex-shim',
        manifestPath: defaultManifestPath(),
        runClawAnythingEpisodeImpl: async (req) =>
          makeClawReport(req.taskId, {
            auditComplete: true,
            usedJudge: true,
            judgingSucceeded: !req.taskId.startsWith('T01_T07'),
          }),
      })
      expect(judgeFailed.plannedIds).toHaveLength(7)
      expect(judgeFailed.accountingComplete).toBe(true)
      expect(judgeFailed.executionSucceeded).toBe(true)
      expect(judgeFailed.judgingSucceeded).toBe(false)
      expect(judgeFailed.optimizationEligible).toBe(false)
      expect(judgeFailed.effectiveJudge.judgeVariant).toBe('hachimi_codex_shim')
      expect(judgeFailed.effectiveJudge.callsFailed).toBe(2)

      // 2) Missing audit snapshot on 1 task -> executionSucceeded=false, optimizationEligible=false
      const auditFailed = await runBenchmarkBaseline({
        benchmark: 'claw-anything',
        partition: 'public-dev',
        outDir: join(outDir, 'audit-fail'),
        worker: noopWorker,
        judgeMode: 'codex-shim',
        manifestPath: defaultManifestPath(),
        runClawAnythingEpisodeImpl: async (req) =>
          makeClawReport(req.taskId, {
            auditComplete: !req.taskId.startsWith('T01_T07'),
            usedJudge: true,
            judgingSucceeded: true,
          }),
      })
      expect(auditFailed.accountingComplete).toBe(true)
      expect(auditFailed.executionSucceeded).toBe(false)
      expect(auditFailed.judgingSucceeded).toBe(true)
      expect(auditFailed.optimizationEligible).toBe(false)
      expect(auditFailed.clawAnythingSummary?.missingAuditTaskIds).toHaveLength(1)

      // 3) Smoke subset (--limit 2) -> fullPartition=false, optimizationEligible=false even when all 2 succeed
      const subset = await runBenchmarkBaseline({
        benchmark: 'claw-anything',
        partition: 'public-dev',
        outDir: join(outDir, 'subset'),
        worker: noopWorker,
        judgeMode: 'codex-shim',
        limit: 2,
        manifestPath: defaultManifestPath(),
        runClawAnythingEpisodeImpl: async (req) =>
          makeClawReport(req.taskId, {
            auditComplete: true,
            usedJudge: true,
            judgingSucceeded: true,
          }),
      })
      expect(subset.plannedIds).toHaveLength(2)
      expect(subset.fullPartition).toBe(false)
      expect(subset.accountingComplete).toBe(true)
      expect(subset.executionSucceeded).toBe(true)
      expect(subset.judgingSucceeded).toBe(true)
      expect(subset.optimizationEligible).toBe(false)

      // 4) Full public-dev (7/7) with complete audit & valid judge -> ALL 4 flags true!
      const seenTimeouts: number[] = []
      const fullOk = await runBenchmarkBaseline({
        benchmark: 'claw-anything',
        partition: 'public-dev',
        outDir: join(outDir, 'full-ok'),
        worker: noopWorker,
        judgeMode: 'codex-shim',
        manifestPath: defaultManifestPath(),
        runClawAnythingEpisodeImpl: async (req) => {
          if (req.timeoutMs !== undefined) seenTimeouts.push(req.timeoutMs)
          return makeClawReport(req.taskId, {
            auditComplete: true,
            usedJudge: true,
            judgingSucceeded: true,
          })
        },
      })
      expect(seenTimeouts).toEqual(Array(7).fill(420_000))
      expect(fullOk.plannedIds).toHaveLength(7)
      expect(fullOk.fullPartition).toBe(true)
      expect(fullOk.accountingComplete).toBe(true)
      expect(fullOk.executionSucceeded).toBe(true)
      expect(fullOk.judgingSucceeded).toBe(true)
      expect(fullOk.optimizationEligible).toBe(true)
      expect(fullOk.clawAnythingSummary?.deterministicEndToEnd.taskScoreMean).toBeCloseTo(0.55, 6)
      expect(fullOk.clawAnythingSummary?.fullEndToEnd.taskScoreMean).toBeCloseTo(0.88, 6)
      expect(fullOk.classifierTelemetry).toMatchObject({
        totalEpisodes: 7,
        classifierUsedCount: 7,
        classifierFallbackCount: 0,
        classifierSkippedCount: 0,
        scoredCount: 7,
        latencyMsMean: 1200,
      })
      expect(fullOk.classifierTelemetry?.complexityScoreMean).toBeCloseTo(0.85, 6)

      // 5) Mixed classifier telemetry separates used, fallback, and skipped counts cleanly
      let idx = 0
      const mixed = await runBenchmarkBaseline({
        benchmark: 'claw-anything',
        partition: 'public-dev',
        outDir: join(outDir, 'mixed-classifier'),
        worker: noopWorker,
        judgeMode: 'codex-shim',
        limit: 3,
        manifestPath: defaultManifestPath(),
        runClawAnythingEpisodeImpl: async (req) => {
          const base = makeClawReport(req.taskId, { auditComplete: true, usedJudge: true, judgingSucceeded: true })
          const mode = idx++
          if (mode === 0) return base
          if (mode === 1) {
            return {
              ...base,
              execution: {
                ...base.execution,
                classifiedComplexityScore: null,
                classifierUsed: true,
                classifierFallback: true,
                classifierLatencyMs: 600,
              },
            }
          }
          return {
            ...base,
            execution: {
              ...base.execution,
              classifiedComplexityScore: null,
              classifierUsed: false,
              classifierFallback: false,
              classifierLatencyMs: undefined,
            },
          }
        },
      })
      expect(mixed.classifierTelemetry).toEqual({
        totalEpisodes: 3,
        classifierUsedCount: 2,
        classifierFallbackCount: 1,
        classifierSkippedCount: 1,
        scoredCount: 1,
        complexityScoreMean: 0.85,
        latencyMsMean: 900,
      })
      expect(fullOk.clawAnythingSummary?.tasks[0]).toMatchObject({
        resolvedModel: 'gemini-4-neon',
        resolvedThoughtLevel: 'medium',
        classifiedComplexityScore: 0.85,
        classifierUsed: true,
        classifierFallback: false,
        classifierLatencyMs: 1200,
      })
      const fullLedgerLines = (await readFile(fullOk.ledgerPath, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as AttemptLedgerEvent)
      const completedEvents = fullLedgerLines.filter((ev) => ev.event === 'completed')
      expect(completedEvents).toHaveLength(7)
      expect(completedEvents.every((ev) =>
        ev.classifiedComplexityScore === 0.85
        && ev.classifierUsed === true
        && ev.classifierFallback === false
        && ev.classifierLatencyMs === 1200
        && ev.resolvedThoughtLevel === 'medium',
      )).toBe(true)
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  })
})
