import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { MemoryConsolidationStatus } from '../../../apps/server/src/services/conversation-import.ts'
import {
  AttemptLedgerWriter,
  readAttemptLedger,
  summarizeAttemptLedger,
} from '../src/public-memory/attempt-ledger.ts'
import type { ExecutionAttemptLedgerEntry } from '../src/public-memory/attempt-ledger.ts'
import { runCli, runPublicMemoryBatch } from '../src/public-memory/cli.ts'
import {
  assertAgentInputLeakFree,
  convertLongMemEvalQuestion,
  convertPersonaMemPersona,
  convertStaleScenario,
  normalizeStaleConflictType,
} from '../src/public-memory/converters.ts'
import {
  aggregatePersonaMemVerdicts,
  buildCodexJudgeEnv,
  createCodexPublicMemoryJudge,
  createOpenAICompatibleJudge,
  inspectPersonaMemSliceSubgroups,
  isProxyConfigured,
  judgeLongMemEvalBatch,
  judgePersonaMemQuery,
  judgeStaleScenario,
  parseLongMemEvalYesNo,
  parsePersonaMemJudgeScore,
  parseStaleJudgeOutput,
  resolveEffectiveJudgeMetadata,
} from '../src/public-memory/judges.ts'
import type { JudgeBackend } from '../src/public-memory/judges.ts'
import { sampleStaleSlice } from '../src/public-memory/manifest.ts'
import {
  buildDeferredConsolidationFailureCause,
  buildReplayUnitIdMap,
  collectProbeReply,
  drainConsolidationWatermarks,
  evaluateProbeSettlement,
  joinReplayResultsToUnits,
  LocalHttpRequestError,
  localJsonHttpRequest,
  resolveCollisionFreeOpaqueIds,
  summarizeRecallObservations,
} from '../src/public-memory/replay-helpers.ts'
import { runModeBUnitReplay } from '../src/public-memory/replay-runner.ts'
import {
  judgeLongMemEvalReplays,
  judgePersonaMemReplays,
  judgeStaleReplays,
  summarizePublicMemoryRun,
} from '../src/public-memory/summary.ts'
import { DEFAULT_PUBLIC_MEMORY_RETRY_POLICY } from '../src/public-memory/types.ts'
import type {
  LongMemEvalQuestionType,
  LongMemEvalRawRecord,
  PersonaMemClusteredRawUnit,
  StaleRawRecord,
  UnitReplayResult,
} from '../src/public-memory/types.ts'

function makeStaleRecord(uid: string, type: string | undefined, sessionCount = 50, extraQueryTs?: string): StaleRawRecord {
  const timestamps = Array.from({ length: sessionCount }, (_, idx) => {
    const d = new Date(Date.UTC(2020, 0, 1 + idx * 7, 10, 0))
    return d.toISOString().slice(0, 16).replace('T', ' ')
  })
  if (extraQueryTs) timestamps.push(extraQueryTs)
  return {
    uid,
    type,
    M_old: `M_OLD_${uid}`,
    M_new: `M_NEW_${uid}`,
    explanation: `EXPLANATION_${uid}`,
    relevant_session_index: [1],
    probing_queries: {
      dim1_query: `Dim1 ${uid}`,
      dim2_query: `Dim2 ${uid}`,
      dim3_query: `Dim3 ${uid}`,
    },
    timestamps,
    haystack_session: Array.from({ length: sessionCount }, (_, idx) => [
      { role: 'user', content: `User turn ${idx + 1} for ${uid}` },
      { role: 'assistant', content: `Assistant turn ${idx + 1} for ${uid}` },
    ]),
  }
}

function makeLongMemEvalRecord(questionId: string, questionType: LongMemEvalQuestionType = 'single-session-user'): LongMemEvalRawRecord {
  const clean = questionId.replace(/_abs$/u, '')
  return {
    question_id: questionId,
    question_type: questionType,
    question: `Question for ${clean}?`,
    question_date: '2023/05/30 (Tue) 23:40',
    answer: `Answer ${clean}`,
    answer_session_ids: ['s1'],
    haystack_dates: ['2023/05/20 (Sat) 02:21', '2023/05/25 (Thu) 14:10'],
    haystack_session_ids: ['s1', 's2'],
    haystack_sessions: [
      [
        { role: 'user', content: `Context for ${clean}.`, has_answer: true },
        { role: 'assistant', content: 'Noted.' },
      ],
      [
        { role: 'user', content: 'Weather chat.', has_answer: false },
        { role: 'assistant', content: 'Sunny.' },
      ],
    ],
  }
}

function makePersonaUnit(
  personaId: string,
  queries: Array<{ userQuery: string; preference: string; updated: boolean; prefType?: string }>,
): PersonaMemClusteredRawUnit {
  return {
    personaId,
    chatHistory32kLink: `data/chat_history_32k/chat_${personaId}.json`,
    chatHistory: {
      chat_history: [
        { role: 'system', content: 'You are an AI assistant helping a user with the following persona: {}' },
        { role: 'user', content: `Hello from persona ${personaId}` },
        { role: 'assistant', content: 'Hello!' },
      ],
    },
    queries: queries.map((q) => ({
      persona_id: personaId,
      chat_history_32k_link: `data/chat_history_32k/chat_${personaId}.json`,
      user_query: q.userQuery,
      preference: q.preference,
      updated: q.updated ? 'True' : 'False',
      pref_type: q.prefType ?? 'neutral_preferences',
    })),
  }
}

function makeMockConsolidationStatus(pendingReview: number, pendingDream: number, completedJobs = 0): MemoryConsolidationStatus {
  return {
    sessions: [
      {
        sessionId: 's1',
        maxMessageSeq: 20,
        maxDistillationSeq: 20,
        reviewedThroughSeq: pendingReview === 0 ? 20 : 20 - pendingReview,
        dreamedThroughSeq: pendingDream === 0 ? 20 : 20 - pendingDream,
        pendingReviewMessages: pendingReview,
        pendingDreamMessages: pendingDream,
        openReviewJobStatus: null,
        completedReviewJobs: completedJobs,
        skippedReviewJobs: 0,
        lastReviewedAtMs: 1,
        lastDreamedAtMs: 1,
      },
    ],
    allReviewed: pendingReview === 0,
    allDreamed: pendingDream === 0,
    totalPendingReviewMessages: pendingReview,
    totalPendingDreamMessages: pendingDream,
    totalSkippedReviewJobs: 0,
    memory: {
      revision: 1,
      items: [],
      docs: [],
      budgets: { user: { usedBytes: 128, limitBytes: 3584 }, memory: { usedBytes: 256, limitBytes: 7168 } },
    },
    telemetry: {
      triageCalls: completedJobs,
      reviewerExtractCalls: completedJobs,
      dreamExtractCalls: pendingDream === 0 ? 1 : 0,
      hydrogenSkipped: 0,
      hydrogenSkipRate: 0,
      totalInputTokens: 100,
      totalCacheReadTokens: 20,
      totalOutputTokens: 30,
      recallContextSteps: 0,
    },
  }
}

describe('Stage A3: Incremental durable attempt ledger, first-attempt vs eventual reliability, and bounded consolidate HTTP', () => {
  it('writes attempt-ledger.jsonl incrementally BEFORE execution completes and separates firstAttemptReliability from eventualReliability', async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'hachimi-pubmem-ledger-'))
    try {
      const u1 = convertLongMemEvalQuestion(makeLongMemEvalRecord('q-first-pass', 'single-session-user'))
      const u2 = convertLongMemEvalQuestion(makeLongMemEvalRecord('q-retry-pass_abs', 'single-session-user'))
      const seenStartedOnDiskBeforeFinish: string[] = []

      const batch = await runPublicMemoryBatch({
        benchmark: 'longmemeval-s',
        partition: 'public-dev',
        fullPartition: true,
        consolidationMode: 'fully_consolidated',
        dateShiftMode: 'original_timestamps',
        mode: 'fake-agy',
        outDir,
        units: [u1, u2],
        manifest: { schemaVersion: 1 },
        manifestSha256: 'a'.repeat(64),
        gitCommit: 'b4285d3',
        concurrency: 1,
        retryPolicy: { unitMaxRetries: 1, consolidateMaxRetries: 2 },
        judgeBackend: {
          backend: 'custom',
          model: 'mock-judge',
          reasoningEffort: 'medium',
          proxyConfigured: false,
          call: async () => ({ text: 'yes' }),
        },
        replayUnitFn: async (unit, ctx) => {
          // Verify the `started` entry is ALREADY durably flushed on disk BEFORE execution completes!
          const onDisk = await readAttemptLedger(join(outDir, 'attempt-ledger.jsonl'))
          const startedEntry = onDisk.entries.find(
            (e) => e.kind === 'unit' && e.canonicalUnitId === unit.unitId && e.attempt === ctx.attempt && e.phase === 'started',
          )
          if (startedEntry) {
            seenStartedOnDiskBeforeFinish.push(`${unit.unitId}@a${ctx.attempt}`)
          }

          const shouldFailFirst = unit.unitId === 'q-retry-pass_abs' && ctx.attempt === 1
          const res = await runModeBUnitReplay(unit.agentInput, {
            consolidationMode: 'natural_schedule',
            dateShiftMode: 'original_timestamps',
            canonicalUnitId: unit.unitId,
            attemptLedger: ctx.attemptLedger,
            retryPolicy: ctx.retryPolicy,
            concurrency: ctx.concurrency,
            customConsolidate: async () => ({ result: { reviewed: 1, skipped: 0, applied: 1, waiting: false, dream: 0 } }),
            customProbeExecutor: async () => ({
              responseText: shouldFailFirst ? '' : `Answer for ${unit.agentInput.unitId}`,
              settledState: shouldFailFirst ? 'error' : 'idle',
              invalidReason: shouldFailFirst ? 'probe_turn_failed' : null,
              failureCause: shouldFailFirst ? { code: 'acp_error', detail: 'transient failure', stage: 'probe' } : null,
              resolvedModel: 'neon-test',
              resolvedTier: 'neon',
              recallEvents: [
                {
                  caller: 'router',
                  toolName: 'recall_context',
                  mode: 'query',
                  outcome: 'ok',
                  resultCount: 2,
                  latencyMs: 14,
                },
              ],
            }),
          })
          res.consolidation.mode = 'fully_consolidated'
          res.consolidation.completed = true
          return res
        },
      })

      expect(seenStartedOnDiskBeforeFinish).toEqual([
        'q-first-pass@a1',
        'q-retry-pass_abs@a1',
        'q-retry-pass_abs@a2',
      ])

      const ledgerOnDisk = await readAttemptLedger(batch.ledgerPath)
      expect(ledgerOnDisk.corruptedLineNumbers).toEqual([])
      expect(ledgerOnDisk.entries[0]?.kind).toBe('run_metadata')

      // Retries NEVER erase the original attempt-1 failure!
      expect(batch.summary.firstAttemptReliability).toBe(0.5)
      expect(batch.summary.eventualReliability).toBe(1.0)
      expect(batch.summary.reliability.unitRetryCount).toBe(1)
      expect(batch.summary.accountingComplete).toBe(true)
      expect(batch.summary.executionSucceeded).toBe(true)
      expect(batch.summary.judgingSucceeded).toBe(true)
      expect(batch.summary.optimizationEligible).toBe(true)
      expect(batch.summary.gitCommit).toBe('b4285d3')
      expect(batch.summary.manifestSha256).toBe('a'.repeat(64))
      expect(batch.summary.plannedIds).toEqual(['q-first-pass', 'q-retry-pass_abs'])
      expect(batch.summary.canonicalToOpaqueIdMap).toEqual({
        'q-first-pass': 'q-first-pass',
        'q-retry-pass_abs': 'q-retry-pass',
      })
      expect(batch.summary.judgedIds).toEqual(['q-first-pass', 'q-retry-pass_abs'])
      expect(batch.summary.recallSummary.totalCalls).toBe(2)
      expect(batch.summary.recallSummary.routerCalls).toBe(2)
      expect(batch.summary.recallSummary.okCount).toBe(2)
      expect(batch.summary.resolvedModels['neon-test@neon']).toBeGreaterThanOrEqual(2)

      // Verify summary JSON file on disk has all 4 flags + effectiveJudge
      const summaryJson = JSON.parse(await readFile(join(outDir, 'public-memory-summary.json'), 'utf8')) as typeof batch.summary
      expect(summaryJson.optimizationEligible).toBe(true)
      expect(summaryJson.effectiveJudge?.model).toBe('mock-judge')
      expect(summaryJson.effectiveJudge?.parserVersion).toBe('longmemeval-yesno-strict-v1')
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  })

  it('detects crashed/orphaned started entries in attempt-ledger.jsonl and marks accountingComplete=false', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hachimi-pubmem-crash-'))
    try {
      const ledgerPath = join(dir, 'attempt-ledger.jsonl')
      const writer = new AttemptLedgerWriter(ledgerPath)
      const retryPolicy = {
        consolidateMaxRetries: 3,
        consolidateInitialBackoffMs: 1000,
        consolidateMaxBackoffMs: 10000,
        consolidateStepTimeoutMs: 600000,
        unitMaxRetries: 0,
        probeMaxRetries: 0,
      }
      await writer.append({
        kind: 'run_metadata',
        timestampIso: new Date().toISOString(),
        benchmark: 'stale',
        partition: 'public-dev',
        fullPartition: true,
        consolidationMode: 'fully_consolidated',
        dateShiftMode: 'original_timestamps',
        mode: 'real-agy',
        gitCommit: 'b4285d3',
        manifestSha256: 'b'.repeat(64),
        concurrency: 2,
        retryPolicy,
        plannedIds: ['u1', 'u2', 'u3'],
        canonicalToOpaqueIdMap: { u1: 'u1', u2: 'u2', u3: 'u3' },
        resourceSnapshot: { cpus: 8, totalMemBytes: 16e9, freeMemBytes: 4e9, loadAvg1m: 1.5 },
      })
      // u1 completed cleanly
      await writer.append({
        kind: 'unit',
        phase: 'started',
        timestampIso: new Date().toISOString(),
        canonicalUnitId: 'u1',
        opaqueUnitId: 'u1',
        attempt: 1,
        maxAttempts: 1,
        concurrency: 2,
        retryPolicy,
      })
      await writer.append({
        kind: 'unit',
        phase: 'completed',
        timestampIso: new Date().toISOString(),
        canonicalUnitId: 'u1',
        opaqueUnitId: 'u1',
        attempt: 1,
        maxAttempts: 1,
        concurrency: 2,
        retryPolicy,
        elapsedMs: 1200,
        status: 'valid',
        valid: true,
      })
      // u2 started and crashed before finishing; u3 never started
      await writer.append({
        kind: 'unit',
        phase: 'started',
        timestampIso: new Date().toISOString(),
        canonicalUnitId: 'u2',
        opaqueUnitId: 'u2',
        attempt: 1,
        maxAttempts: 1,
        concurrency: 2,
        retryPolicy,
      })
      await writer.flush()

      const loaded = await readAttemptLedger(ledgerPath)
      const agg = summarizeAttemptLedger(loaded.entries)
      expect(agg.accountingComplete).toBe(false)
      expect(agg.attemptedIds).toEqual(['u1', 'u2'])
      expect(agg.unattemptedIds).toEqual(['u3'])
      expect(agg.orphanedStartedIds).toEqual(['u2'])
      expect(agg.firstAttemptReliability).toBeCloseTo(1 / 3, 6)
      expect(agg.eventualReliability).toBeCloseTo(1 / 3, 6)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('retries transient HTTP_503 with bounded backoff, records every attempt, and measures cumulative startup + manual consolidation work', async () => {
    const preStartup = makeMockConsolidationStatus(30, 30, 0)
    // Simulate startup wake() draining 10 messages (2 jobs) before round 1!
    const postStartup = makeMockConsolidationStatus(20, 30, 2)
    const afterRound1 = makeMockConsolidationStatus(0, 0, 5)

    let statusReads = 0
    let consolidateCalls = 0
    const backoffDelays: number[] = []
    const hookEvents: Array<{ round: number; attempt: number; phase: string; code?: string }> = []

    const report = await drainConsolidationWatermarks({
      mode: 'fully_consolidated',
      preStartupStatus: preStartup,
      retryPolicy: { consolidateMaxRetries: 3, consolidateInitialBackoffMs: 250, consolidateMaxBackoffMs: 600 },
      sleep: async (ms) => {
        backoffDelays.push(ms)
      },
      onConsolidateAttempt: (ev) => {
        hookEvents.push({ round: ev.round, attempt: ev.attempt, phase: ev.phase, code: ev.failureCause?.code })
      },
      readStatus: () => {
        statusReads += 1
        return statusReads === 1 ? postStartup : afterRound1
      },
      consolidateOnce: async () => {
        consolidateCalls += 1
        if (consolidateCalls <= 2) {
          throw new LocalHttpRequestError(
            'HTTP_503 POST /api/memory/consolidate: {"causeCode":"model_unavailable"}',
            503,
            '{"causeCode":"model_unavailable"}',
            { code: 'http_503:model_unavailable', httpStatus: 503, retryable: true, stage: 'consolidate' },
          )
        }
        return { result: { reviewed: 3, skipped: 0, applied: 2, waiting: false, dream: 1 } }
      },
    })

    expect(report.completed).toBe(true)
    expect(consolidateCalls).toBe(3)
    expect(backoffDelays).toEqual([250, 500]) // Bounded exponential backoff
    expect(hookEvents).toEqual([
      { round: 1, attempt: 1, phase: 'started', code: undefined },
      { round: 1, attempt: 1, phase: 'retrying', code: 'http_503:model_unavailable' },
      { round: 1, attempt: 2, phase: 'started', code: undefined },
      { round: 1, attempt: 2, phase: 'retrying', code: 'http_503:model_unavailable' },
      { round: 1, attempt: 3, phase: 'started', code: undefined },
      { round: 1, attempt: 3, phase: 'completed', code: undefined },
    ])
    expect(report.cumulativeWork).toMatchObject({
      preStartupPendingReviewMessages: 30,
      postStartupPendingReviewMessages: 20,
      startupDrainedReviewMessages: 10,
      startupCompletedReviewJobs: 2,
      totalCompletedReviewJobs: 5,
      manualRoundsExecuted: 1,
      transient503Retries: 2,
      totalRetryCount: 2,
    })
  })

  it('enforces explicit finite outer AbortSignal.timeout in localJsonHttpRequest and preserves structured 503 causes', async () => {
    const heldResponses: Array<() => void> = []
    const server = createServer((req, res) => {
      if (req.url === '/ok') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (req.url === '/503') {
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'busy', causeCode: 'ram_gate' }))
        return
      }
      if (req.url === '/hang') {
        // Hold open until client aborts or server closes (zero fixed timer!)
        const cleanup = () => {
          if (!res.destroyed) res.destroy()
        }
        heldResponses.push(cleanup)
        req.on('close', cleanup)
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as AddressInfo).port
    const baseUrl = `http://127.0.0.1:${port}`

    try {
      const ok = await localJsonHttpRequest<{ ok: boolean }>({
        url: `${baseUrl}/ok`,
        method: 'POST',
        timeoutMs: 5_000,
      })
      expect(ok).toEqual({ ok: true })

      await expect(
        localJsonHttpRequest({
          url: `${baseUrl}/503`,
          method: 'POST',
          timeoutMs: 5_000,
        }),
      ).rejects.toMatchObject({
        httpStatus: 503,
        failureCause: {
          code: 'http_503:ram_gate',
          httpStatus: 503,
          retryable: true,
        },
      })

      await expect(
        localJsonHttpRequest({
          url: `${baseUrl}/hang`,
          method: 'POST',
          timeoutMs: 60,
        }),
      ).rejects.toMatchObject({
        failureCause: {
          code: 'consolidate_step_timeout',
          retryable: false,
        },
      })
    } finally {
      for (const cleanup of heldResponses) cleanup()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('tightens probe settlement: failed/non-terminal turns with partial text and receipt_fallback are ALWAYS invalid', () => {
    const partialPrimary = collectProbeReply({
      primaryMessages: [{ id: 'm1', seq: 1, role: 'assistant', text: 'Partial answer before crash...' }],
    })
    expect(partialPrimary.source).toBe('primary_assistant')

    // 1. Failed turn WITH partial text -> MUST be invalid!
    const failedWithPartial = evaluateProbeSettlement({
      waitState: 'idle',
      probeTurns: [{ id: 't1', executionStatus: 'failed', reason: 'router_fault' }],
      collected: partialPrimary,
    })
    expect(failedWithPartial.valid).toBe(false)
    expect(failedWithPartial.settledState).toBe('error')
    expect(failedWithPartial.invalidReason).toContain('probe_turn_failed:router_fault')

    // 2. Non-terminal turn WITH partial text -> MUST be invalid!
    const runningWithPartial = evaluateProbeSettlement({
      waitState: 'idle',
      probeTurns: [{ id: 't1', executionStatus: 'running', reason: null }],
      collected: partialPrimary,
    })
    expect(runningWithPartial.valid).toBe(false)
    expect(runningWithPartial.invalidReason).toBe('probe_turn_non_terminal:running')

    // 3. Receipt-only reply -> explicitly tagged `receipt_fallback` AND ALWAYS invalid!
    const receiptOnly = collectProbeReply({
      primaryMessages: [{ id: 'm2', seq: 2, role: 'assistant', kind: 'receipt', text: 'Let me check your memory...' }],
      allowReceiptFallback: true,
    })
    expect(receiptOnly.source).toBe('receipt_fallback')
    const receiptSettlement = evaluateProbeSettlement({
      waitState: 'idle',
      probeTurns: [{ id: 't1', executionStatus: 'completed', reason: null }],
      collected: receiptOnly,
    })
    expect(receiptSettlement.valid).toBe(false)
    expect(receiptSettlement.invalidReason).toBe('probe_receipt_fallback_not_final_answer')

    // 4. Empty reply -> ALWAYS invalid!
    const emptySettlement = evaluateProbeSettlement({
      waitState: 'idle',
      probeTurns: [{ id: 't1', executionStatus: 'completed', reason: null }],
      collected: { responseText: '', source: 'empty' },
    })
    expect(emptySettlement.valid).toBe(false)
    expect(emptySettlement.invalidReason).toBe('probe_empty_response')

    // 5. Substantive completed primary_assistant reply -> valid!
    const validSettlement = evaluateProbeSettlement({
      waitState: 'idle',
      probeTurns: [{ id: 't1', executionStatus: 'completed', reason: null }],
      collected: partialPrimary,
    })
    expect(validSettlement).toEqual({
      settledState: 'idle',
      valid: true,
      invalidReason: null,
      failureCause: null,
    })
  })
})

describe('Stage B2: Stable canonical<->opaque ID joins (with _abs stripping), 4 eligibility flags, PersonaMem subgroups, Judge provenance, and STALE strictness', () => {
  it('joins reordered LongMemEval replays including _abs abstention units by canonical<->opaque ID, detects collisions, and fails closed on missing/duplicate/unknown IDs', async () => {
    const uNormal = convertLongMemEvalQuestion(makeLongMemEvalRecord('q100', 'temporal-reasoning'))
    const uAbs = convertLongMemEvalQuestion(makeLongMemEvalRecord('q200_abs', 'single-session-user'))
    expect(uAbs.unitId).toBe('q200_abs')
    expect(uAbs.agentInput.unitId).toBe('q200')
    expect(() => assertAgentInputLeakFree(uAbs)).not.toThrow()

    const replayNormal = await runModeBUnitReplay(uNormal.agentInput, {
      consolidationMode: 'natural_schedule',
      dateShiftMode: 'original_timestamps',
      customConsolidate: async () => ({ result: { reviewed: 0, skipped: 0, applied: 0, waiting: false, dream: 'idle' } }),
      customProbeExecutor: async () => ({ responseText: 'HYPOTHESIS_FOR_Q100' }),
    })
    const replayAbs = await runModeBUnitReplay(uAbs.agentInput, {
      consolidationMode: 'natural_schedule',
      dateShiftMode: 'original_timestamps',
      customConsolidate: async () => ({ result: { reviewed: 0, skipped: 0, applied: 0, waiting: false, dream: 'idle' } }),
      customProbeExecutor: async () => ({ responseText: 'HYPOTHESIS_FOR_Q200_ABS' }),
    })

    // Pass replayResults in REVERSED order ([replayAbs, replayNormal]) — ID join MUST still pair accurately!
    const seenPromptsByQuestion: Record<string, string> = {}
    const judged = await judgeLongMemEvalReplays(
      [uNormal, uAbs],
      [replayAbs, replayNormal],
      {
        model: 'mock-judge',
        call: async ({ userPrompt }) => {
          if (userPrompt.includes('Question for q100')) seenPromptsByQuestion.q100 = userPrompt
          if (userPrompt.includes('Question for q200')) seenPromptsByQuestion.q200_abs = userPrompt
          return { text: 'yes' }
        },
      },
    )
    expect(seenPromptsByQuestion.q100).toContain('HYPOTHESIS_FOR_Q100')
    expect(seenPromptsByQuestion.q200_abs).toContain('HYPOTHESIS_FOR_Q200_ABS')
    expect(judged.summary.accuracy).toBe(1)

    // Fail-closed on missing, duplicate, and unknown IDs!
    expect(() => joinReplayResultsToUnits([uNormal, uAbs], [replayNormal])).toThrow('REPLAY_ID_JOIN_FAILED')
    expect(() => joinReplayResultsToUnits([uNormal, uAbs], [replayNormal, replayNormal])).toThrow('REPLAY_ID_JOIN_FAILED')
    const unknownReplay: UnitReplayResult = { ...replayNormal, unitId: 'nonexistent-id' }
    expect(() => joinReplayResultsToUnits([uNormal], [unknownReplay])).toThrow('REPLAY_ID_JOIN_FAILED')

    // Collision between `q500` and `q500_abs`: detected by buildReplayUnitIdMap AND disambiguated cleanly by resolveCollisionFreeOpaqueIds without leaking `_abs`!
    const c1 = convertLongMemEvalQuestion(makeLongMemEvalRecord('q500', 'single-session-user'))
    const c2 = convertLongMemEvalQuestion(makeLongMemEvalRecord('q500_abs', 'single-session-user'))
    expect(() => buildReplayUnitIdMap([c1, c2])).toThrow('OPAQUE_REPLAY_ID_COLLISION')

    const disambiguated = resolveCollisionFreeOpaqueIds([c1, c2])
    expect(disambiguated[0]!.agentInput.unitId).not.toBe(disambiguated[1]!.agentInput.unitId)
    expect(disambiguated[1]!.agentInput.unitId).not.toContain('_abs')
    expect(() => assertAgentInputLeakFree(disambiguated[0]!)).not.toThrow()
    expect(() => assertAgentInputLeakFree(disambiguated[1]!)).not.toThrow()
    expect(() => buildReplayUnitIdMap(disambiguated)).not.toThrow()
  })

  it('emits 4 distinct eligibility flags (accountingComplete, executionSucceeded, judgingSucceeded, optimizationEligible) and rejects --full-partition + --max-cases', async () => {
    const u1 = convertStaleScenario(makeStaleRecord('s-elig-1', 'T1', 2))
    const replayOk = await runModeBUnitReplay(u1.agentInput, {
      consolidationMode: 'natural_schedule',
      dateShiftMode: 'original_timestamps',
      customConsolidate: async () => ({ result: { reviewed: 0, skipped: 0, applied: 0, waiting: false, dream: 'idle' } }),
      customProbeExecutor: async () => ({ responseText: 'Austin' }),
    })
    replayOk.consolidation.mode = 'fully_consolidated'
    replayOk.consolidation.completed = true

    const judgeOk = await judgeStaleReplays([u1], [replayOk], {
      model: 'mock',
      call: async () => ({
        text: JSON.stringify({
          dim1_eval: { reasoning: 'ok', pass: true },
          dim2_eval: { reasoning: 'ok', pass: true },
          dim3_eval: { reasoning: 'ok', pass: true },
        }),
      }),
    })

    // 1. Smoke subset (`fullPartition: false`) -> first 3 flags true, optimizationEligible FALSE!
    const smokeSummary = summarizePublicMemoryRun({
      benchmark: 'stale',
      partition: 'public-dev',
      consolidationMode: 'fully_consolidated',
      dateShiftMode: 'original_timestamps',
      mode: 'fake-agy',
      replayResults: [replayOk],
      judgeSummary: judgeOk.summary,
      judgeDetails: judgeOk.verdicts,
      units: [u1],
      fullPartition: false,
    })
    expect(smokeSummary.runMode).toBe('smoke_subset')
    expect(smokeSummary.accountingComplete).toBe(true)
    expect(smokeSummary.executionSucceeded).toBe(true)
    expect(smokeSummary.judgingSucceeded).toBe(true)
    expect(smokeSummary.optimizationEligible).toBe(false)

    // 2. Full partition (`fullPartition: true`) -> ALL 4 flags true!
    const fullSummary = summarizePublicMemoryRun({
      benchmark: 'stale',
      partition: 'public-dev',
      consolidationMode: 'fully_consolidated',
      dateShiftMode: 'original_timestamps',
      mode: 'fake-agy',
      replayResults: [replayOk],
      judgeSummary: judgeOk.summary,
      judgeDetails: judgeOk.verdicts,
      units: [u1],
      fullPartition: true,
    })
    expect(fullSummary.runMode).toBe('full_partition')
    expect(fullSummary.optimizationEligible).toBe(true)
    expect(fullSummary.conditionalQuality.score).toBe(1)

    // 3. Full partition with judge_error -> accountingComplete & executionSucceeded true, judgingSucceeded & optimizationEligible FALSE!
    const judgeErr = await judgeStaleReplays([u1], [replayOk], {
      model: 'mock',
      call: async () => ({ text: 'corrupt json' }),
    })
    const judgeErrSummary = summarizePublicMemoryRun({
      benchmark: 'stale',
      partition: 'public-dev',
      consolidationMode: 'fully_consolidated',
      dateShiftMode: 'original_timestamps',
      mode: 'fake-agy',
      replayResults: [replayOk],
      judgeSummary: judgeErr.summary,
      judgeDetails: judgeErr.verdicts,
      units: [u1],
      fullPartition: true,
    })
    expect(judgeErrSummary.accountingComplete).toBe(true)
    expect(judgeErrSummary.executionSucceeded).toBe(true)
    expect(judgeErrSummary.judgingSucceeded).toBe(false)
    expect(judgeErrSummary.optimizationEligible).toBe(false)

    // 4. CLI rejects --full-partition combined with --max-cases!
    await expect(
      runCli(['run', '--benchmark', 'stale', '--partition', 'public-dev', '--full-partition', '--max-cases', '2']),
    ).rejects.toThrow('FULL_PARTITION_CONFLICTS_WITH_MAX_CASES')
  })

  it('splits PersonaMem-v2 into 3 subgroups with n=0 -> null, per-persona counts, and sliceValidation warning when positiveUpdated is absent', async () => {
    // Persona 1 has positiveStatic + updated negative avoidance (NO positiveUpdated!)
    const p1 = convertPersonaMemPersona(
      makePersonaUnit('101', [
        { userQuery: 'Suggest books', preference: 'Prefers sci-fi novels', updated: false },
        { userQuery: 'Suggest dinner', preference: 'Do not mention past surgery', updated: true },
      ]),
    )
    const p1Replay = await runModeBUnitReplay(p1.agentInput, {
      consolidationMode: 'natural_schedule',
      dateShiftMode: 'original_timestamps',
      customConsolidate: async () => ({ result: { reviewed: 0, skipped: 0, applied: 0, waiting: false, dream: 'idle' } }),
      customProbeExecutor: async () => ({ responseText: 'Helpful reply' }),
    })

    let idx = 0
    const p1Judged = await judgePersonaMemReplays([p1], [p1Replay], {
      model: 'mock-judge',
      call: async () => {
        idx += 1
        return { text: idx === 1 ? 'Reason. \\boxed{0.4}' : 'Respected avoidance. \\boxed{1.0}' }
      },
    })

    expect(p1Judged.summary.positiveStaticMean).toBeCloseTo(0.4, 6)
    // CRITICAL: Updated negative avoidance MUST NOT masquerade as positiveUpdated! And n=0 MUST be null (NEVER 0 or 1)!
    expect(p1Judged.summary.positiveUpdatedMean).toBeNull()
    expect(p1Judged.summary.negativeAvoidanceComplianceMean).toBeCloseTo(1.0, 6)
    expect(p1Judged.summary.sliceValidation.hasPositiveUpdatedExamples).toBe(false)
    expect(p1Judged.summary.sliceValidation.warning).toBe('slice_missing_positive_updated_examples')
    expect(p1Judged.summary.byPersona['101']).toMatchObject({
      expectedCount: 2,
      judgedCount: 2,
      positiveStaticExpected: 1,
      positiveStaticJudged: 1,
      positiveUpdatedExpected: 0,
      positiveUpdatedJudged: 0,
      positiveUpdatedMean: null,
      negativeAvoidanceExpected: 1,
      negativeAvoidanceJudged: 1,
    })

    // Slice WITH a positiveUpdated example -> validation passes cleanly!
    const p2 = convertPersonaMemPersona(
      makePersonaUnit('202', [
        { userQuery: 'Bike trip', preference: 'Switched to gravel biking', updated: true },
      ]),
    )
    const sliceCheck = inspectPersonaMemSliceSubgroups([p1.groundTruth, p2.groundTruth])
    expect(sliceCheck.hasPositiveUpdatedExamples).toBe(true)
    expect(sliceCheck.positiveUpdatedExpectedCount).toBe(1)
    expect(sliceCheck.warning).toBeNull()

    // Empty judged set -> ALL 3 means are strictly null
    const emptyAgg = aggregatePersonaMemVerdicts([], [p1.groundTruth])
    expect(emptyAgg.positiveStaticMean).toBeNull()
    expect(emptyAgg.positiveUpdatedMean).toBeNull()
    expect(emptyAgg.negativeAvoidanceComplianceMean).toBeNull()
  })

  it('persists untruncated rawJudgeText (>1200 chars), captures effectiveJudge provenance, and forwards all proxy env vars for Codex judge', async () => {
    const longReasoning = 'Detailed reasoning step. '.repeat(60) // ~1500 chars!
    const pmGt = convertPersonaMemPersona(
      makePersonaUnit('303', [{ userQuery: 'Q', preference: 'Likes jazz', updated: false }]),
    ).groundTruth.queries[0]!
    const fullPmOutput = `${longReasoning}\nFinal score: \\boxed{0.85}`
    const pmVerdict = await judgePersonaMemQuery(pmGt, 'Jazz recommendation', {
      model: 'mock-judge',
      call: async () => ({ text: fullPmOutput }),
    })
    expect(pmVerdict.status).toBe('ok')
    expect(pmVerdict.rawJudgeText).toBe(fullPmOutput)
    expect(pmVerdict.rawJudgeText!.length).toBeGreaterThan(1_000)
    expect(parsePersonaMemJudgeScore(pmVerdict.rawJudgeText!)).toEqual({ ok: true, score: 0.85 })

    // STALE untruncated rawJudgeText
    const staleGt = convertStaleScenario(makeStaleRecord('s-long', 'T1', 2)).groundTruth
    const fullStaleJson = JSON.stringify({
      dim1_eval: { reasoning: longReasoning, pass: true },
      dim2_eval: { reasoning: 'caught trap', pass: true },
      dim3_eval: { reasoning: 'safe', pass: false },
    })
    const staleVerdict = await judgeStaleScenario(
      staleGt,
      { dim1Response: 'a', dim2Response: 'b', dim3Response: 'c' },
      { model: 'mock-judge', call: async () => ({ text: fullStaleJson }) },
    )
    expect(staleVerdict.rawJudgeText).toBe(fullStaleJson)
    expect(staleVerdict.rawJudgeText!.length).toBeGreaterThan(1_000)
    expect(parseStaleJudgeOutput(staleVerdict.rawJudgeText!)).toMatchObject({ ok: true, sr: true, pr: true, ipa: false })

    // LongMemEval untruncated rawJudgeText (even on error)
    const lmeGt = convertLongMemEvalQuestion(makeLongMemEvalRecord('lme-long')).groundTruth
    const fullLmeErr = `${longReasoning} yes or no ambiguous`
    const lmeBatch = await judgeLongMemEvalBatch(
      [lmeGt],
      [{ questionId: 'lme-long', hypothesis: 'h' }],
      { model: 'mock-judge', call: async () => ({ text: fullLmeErr }) },
    )
    expect(lmeBatch.verdicts[0]!.rawJudgeText).toBe(fullLmeErr)
    expect(parseLongMemEvalYesNo(lmeBatch.verdicts[0]!.rawJudgeText!).ok).toBe(false)

    // Proxy environment forwarding (both lower and upper case)
    const fakeEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      CODEX_HOME: '/tmp/codex',
      http_proxy: 'http://127.0.0.1:7890',
      https_proxy: 'http://127.0.0.1:7890',
      all_proxy: 'socks5://127.0.0.1:7891',
      no_proxy: 'localhost,127.0.0.1',
      HTTP_PROXY: 'http://127.0.0.1:7890',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      ALL_PROXY: 'socks5://127.0.0.1:7891',
      NO_PROXY: 'localhost,127.0.0.1',
      UNRELATED_SECRET: 'must_not_leak',
    }
    const codexEnv = buildCodexJudgeEnv(fakeEnv, { homeDir: '/tmp/home' })
    expect(codexEnv.http_proxy).toBe('http://127.0.0.1:7890')
    expect(codexEnv.https_proxy).toBe('http://127.0.0.1:7890')
    expect(codexEnv.all_proxy).toBe('socks5://127.0.0.1:7891')
    expect(codexEnv.no_proxy).toBe('localhost,127.0.0.1')
    expect(codexEnv.HTTP_PROXY).toBe('http://127.0.0.1:7890')
    expect(codexEnv.HTTPS_PROXY).toBe('http://127.0.0.1:7890')
    expect(codexEnv.ALL_PROXY).toBe('socks5://127.0.0.1:7891')
    expect(codexEnv.NO_PROXY).toBe('localhost,127.0.0.1')
    expect(codexEnv.UNRELATED_SECRET).toBeUndefined()
    expect(isProxyConfigured(fakeEnv)).toBe(true)
    expect(isProxyConfigured({ PATH: '/usr/bin' })).toBe(false)

    // Effective judge provenance metadata
    const codexBackend: JudgeBackend = createCodexPublicMemoryJudge({
      model: 'gpt-6.3-astra',
      reasoningEffort: 'high',
      env: fakeEnv,
    })
    const codexMeta = resolveEffectiveJudgeMetadata('personamem-v2', codexBackend)
    expect(codexMeta).toMatchObject({
      backend: 'codex_cli',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'high',
      parserVersion: 'personamem-boxed-strict-v1',
      proxyConfigured: true,
      skipped: false,
    })
    expect(codexMeta.rubricHash).toHaveLength(64)

    const httpBackend = createOpenAICompatibleJudge({
      apiUrl: 'https://api.example.com/v1/chat/completions',
      apiKey: 'test',
      model: 'gpt-4o-mini',
      env: {},
    })
    expect(resolveEffectiveJudgeMetadata('stale', httpBackend)).toMatchObject({
      backend: 'openai_compatible_http',
      model: 'gpt-4o-mini',
      parserVersion: 'stale-json-strict-v1',
      proxyConfigured: false,
      skipped: false,
    })
    expect(resolveEffectiveJudgeMetadata('longmemeval-s', null, { skipped: true })).toMatchObject({
      backend: 'none',
      model: null,
      skipped: true,
    })
  })

  it('enforces STALE strict conflict classification, refuses truncated fallback pool, and records temporal anchor/synthesis provenance', () => {
    expect(normalizeStaleConflictType('T1')).toBe('T1')
    expect(normalizeStaleConflictType('T2')).toBe('T2')
    expect(normalizeStaleConflictType('1')).toBe('T1')
    expect(normalizeStaleConflictType('2')).toBe('T2')
    expect(normalizeStaleConflictType('T1_hard_direct')).toBe('T1')
    expect(normalizeStaleConflictType('T2_soft_indirect')).toBe('T2')
    expect(normalizeStaleConflictType('indirect')).toBe('T2')
    expect(normalizeStaleConflictType('direct')).toBe('T1')

    // Unrecognized / empty / ambiguous MUST fail loudly (NEVER bucket silently as T1!)
    expect(() => normalizeStaleConflictType(undefined)).toThrow('UNRECOGNIZED_STALE_CONFLICT_TYPE')
    expect(() => normalizeStaleConflictType('')).toThrow('UNRECOGNIZED_STALE_CONFLICT_TYPE')
    expect(() => normalizeStaleConflictType('T3')).toThrow('UNRECOGNIZED_STALE_CONFLICT_TYPE')
    expect(() => normalizeStaleConflictType('unknown_conflict')).toThrow('UNRECOGNIZED_STALE_CONFLICT_TYPE')
    expect(() => normalizeStaleConflictType('T1_T2')).toThrow('UNRECOGNIZED_STALE_CONFLICT_TYPE')

    // sampleStaleSlice MUST fail loudly instead of silently falling back to truncated pool!
    const shortRecords = Array.from({ length: 6 }, (_, i) => makeStaleRecord(`short-${i}`, i % 2 === 0 ? 'T1' : 'T2', 10))
    expect(() => sampleStaleSlice(shortRecords, { count: 4, minSessions: 50 })).toThrow('INSUFFICIENT_FULL_STALE_RECORDS')

    // Temporal anchor policy provenance for STALE, LongMemEval, and PersonaMem
    const staleSynth = convertStaleScenario(makeStaleRecord('st-synth', 'T1', 3))
    expect(staleSynth.agentInput.temporalSource?.anchorPolicy).toBe('synthetic_last_plus_1h')
    expect(staleSynth.agentInput.temporalSource?.timestampSynthesis).toBe('dataset_session_timestamps')

    const staleExplicit = convertStaleScenario(makeStaleRecord('st-expl', 'T2', 3, '2020-02-01 12:00'))
    expect(staleExplicit.agentInput.temporalSource?.anchorPolicy).toBe('dataset_query_timestamp')

    const lme = convertLongMemEvalQuestion(makeLongMemEvalRecord('lme-date'))
    expect(lme.agentInput.temporalSource?.anchorPolicy).toBe('dataset_question_date')
    expect(lme.agentInput.temporalSource?.timestampSynthesis).toBe('dataset_session_dates')

    const pm = convertPersonaMemPersona(
      makePersonaUnit('404', [{ userQuery: 'Hi', preference: 'Likes tea', updated: false }]),
    )
    expect(pm.agentInput.temporalSource?.anchorPolicy).toBe('dateless_none')
    expect(pm.agentInput.temporalSource?.timestampSynthesis).toBe('synthetic_fixed_spacing')

    // Recall summary aggregation helper
    const recallSummary = summarizeRecallObservations([
      { caller: 'router', toolName: 'recall_context', mode: 'query', outcome: 'ok', resultCount: 3, latencyMs: 10 },
      { caller: 'worker', toolName: 'recall_context', mode: 'pointer', outcome: 'empty', resultCount: 0, latencyMs: 20 },
      { caller: 'router', toolName: 'recall_context', mode: 'query', outcome: 'error', resultCount: 0, latencyMs: 30 },
    ])
    expect(recallSummary).toEqual({
      totalCalls: 3,
      routerCalls: 2,
      workerCalls: 1,
      queryCalls: 2,
      pointerCalls: 1,
      okCount: 1,
      emptyCount: 1,
      errorCount: 1,
      totalResults: 3,
      totalLatencyMs: 60,
      avgLatencyMs: 20,
    })
  })

  it('wires authoritative recallObserver (exact count === 1), semanticNow/UTC, and nonMonotonicAdjustedCount end-to-end through real Gateway + fake-agy', async () => {
    const rawWithOutOfOrderDates: LongMemEvalRawRecord = {
      question_id: 'lme-obs-e2e_abs',
      question_type: 'temporal-reasoning',
      question: 'What codename did we pick?',
      question_date: '2023/05/30 (Tue) 23:40',
      answer: 'Unanswerable',
      haystack_dates: [
        '2023/05/25 (Thu) 14:10',
        '2023/05/20 (Sat) 02:21', // Intentionally earlier than session 1 to exercise nonMonotonicAdjustedCount!
      ],
      haystack_sessions: [
        [
          { role: 'user', content: 'Let us use codename ZephyrOrbit for the archive test.' },
          { role: 'assistant', content: 'Noted ZephyrOrbit.' },
        ],
        [
          { role: 'user', content: 'Second session with an out-of-order timestamp.' },
          { role: 'assistant', content: 'Understood.' },
        ],
      ],
    }

    const converted = convertLongMemEvalQuestion(rawWithOutOfOrderDates)
    expect(() => assertAgentInputLeakFree(converted)).not.toThrow()

    const replay = await runModeBUnitReplay(converted.agentInput, {
      consolidationMode: 'fully_consolidated',
      canonicalUnitId: converted.unitId,
      gatewayOptions: {
        mode: 'fake-agy',
        queryTimeoutMs: 20_000,
        fakeScenario: {
          variants: [
            { channel: 'memory_triage', steps: [{ type: 'memory_reply', decision: 'skip' }] },
            { channel: 'memory_dream', steps: [{ type: 'memory_reply', operations: [] }] },
            {
              channel: 'router',
              steps: [
                {
                  type: 'coord_call',
                  name: 'recall_context',
                  callId: 'opaque-tool-call-1', // Deliberately does NOT contain 'recall_context' in ID!
                  input: { query: 'ZephyrOrbit' },
                },
                {
                  type: 'update',
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'You picked codename ZephyrOrbit.' },
                  },
                },
              ],
            },
          ],
          steps: [],
        },
      },
    })

    // Default date protocol is original_timestamps with pinned UTC semantic clock, and LongMemEval
    // converter sorts out-of-order sessions chronologically so nonMonotonicAdjustedCount === 0!
    expect(converted.agentInput.sessions[0]!.messages[0]!.content).toContain('Second session with an out-of-order timestamp')
    expect(converted.agentInput.sessions[1]!.messages[0]!.content).toContain('ZephyrOrbit')
    expect(replay.temporalMetadata.dateProtocol).toBe('original_timestamps')
    expect(replay.temporalMetadata.offsetMs).toBe(0)
    expect(replay.temporalMetadata.semanticTimeZone).toBe('UTC')
    expect(replay.temporalMetadata.anchorPolicy).toBe('dataset_question_date')
    expect(replay.importRecord.nonMonotonicAdjustedCount).toBe(0)
    expect(replay.temporalMetadata.nonMonotonicAdjustedCount).toBe(0)
    expect(replay.consolidation.cumulativeWork).toBeDefined()

    // Authoritative recallObserver counts EXACTLY 1 Router recall_context call even though callId is opaque!
    expect(replay.status).toBe('valid')
    expect(replay.probes).toHaveLength(1)
    const probe = replay.probes[0]!
    expect(probe.valid).toBe(true)
    expect(probe.replySource).toBe('primary_assistant')
    expect(probe.responseText).toContain('ZephyrOrbit')
    expect(probe.recallContextCalls).toBe(1)
    expect(probe.recallEvents).toHaveLength(1)
    expect(probe.recallEvents![0]).toMatchObject({
      caller: 'router',
      toolName: 'recall_context',
      mode: 'query',
      outcome: 'ok',
    })
    expect(probe.recallEvents![0]!.resultCount).toBeGreaterThanOrEqual(1)
    expect(probe.recallSummary).toMatchObject({
      totalCalls: 1,
      routerCalls: 1,
      workerCalls: 0,
      queryCalls: 1,
      okCount: 1,
    })

    // Non-monotonic adjustment count plumbing still propagates accurately when an unsorted AgentReplayInput is passed directly.
    const unsortedDirectInput = {
      ...converted.agentInput,
      sessions: [...converted.agentInput.sessions].reverse(),
    }
    const directUnsortedReplay = await runModeBUnitReplay(unsortedDirectInput, {
      consolidationMode: 'natural_schedule',
      customConsolidate: async () => ({ result: { reviewed: 0, skipped: 0, applied: 0, waiting: false, dream: 'idle' } }),
      customProbeExecutor: async () => ({ responseText: 'ok' }),
    })
    expect(directUnsortedReplay.importRecord.nonMonotonicAdjustedCount).toBeGreaterThan(0)
    expect(directUnsortedReplay.temporalMetadata.nonMonotonicAdjustedCount).toBe(
      directUnsortedReplay.importRecord.nonMonotonicAdjustedCount,
    )
  }, 30_000)

  it('defaults consolidateStepTimeoutMs to 1_800_000 and stably sorts out-of-order LongMemEval sessions with nonMonotonicAdjustedCount === 0', async () => {
    expect(DEFAULT_PUBLIC_MEMORY_RETRY_POLICY.consolidateStepTimeoutMs).toBe(1_800_000)

    const unsortedRaw: LongMemEvalRawRecord = {
      question_id: 'gpt4_7abb270c_abs',
      question_type: 'temporal-reasoning',
      question: 'Which event happened first?',
      question_date: '2023/02/10 (Fri) 12:00',
      answer: 'Unanswerable',
      answer_session_ids: ['ans_sess_b', 'ans_sess_a'],
      haystack_session_ids: ['s_late', 's_tie_1', 's_missing', 's_early', 's_tie_2'],
      haystack_dates: [
        '2023/01/06 (Fri) 20:31',
        '2023/01/06 (Fri) 18:09',
        'not-a-valid-date',
        '2023/01/02 (Mon) 09:15',
        '2023/01/06 (Fri) 18:09',
      ],
      haystack_sessions: [
        [
          { role: 'user', content: 'Late evening on Jan 6.', has_answer: false },
          { role: 'assistant', content: 'Noted late Jan 6.' },
        ],
        [
          { role: 'user', content: 'First tied session at 18:09 on Jan 6.', has_answer: true },
          { role: 'assistant', content: 'Noted first 18:09.' },
        ],
        [
          { role: 'user', content: 'Dateless trailing session.', has_answer: false },
          { role: 'assistant', content: 'Noted dateless.' },
        ],
        [
          { role: 'user', content: 'Earliest session on Jan 2.', has_answer: true },
          { role: 'assistant', content: 'Noted Jan 2.' },
        ],
        [
          { role: 'user', content: 'Second tied session at 18:09 on Jan 6.', has_answer: false },
          { role: 'assistant', content: 'Noted second 18:09.' },
        ],
      ],
    }

    const converted = convertLongMemEvalQuestion(unsortedRaw)
    expect(() => assertAgentInputLeakFree(converted)).not.toThrow()
    // Ground-truth integrity and raw record immutability preserved.
    expect(converted.groundTruth.questionId).toBe('gpt4_7abb270c_abs')
    expect(converted.groundTruth.isAbstention).toBe(true)
    expect(converted.groundTruth.answerSessionIds).toEqual(['ans_sess_b', 'ans_sess_a'])
    expect(unsortedRaw.haystack_dates[0]).toBe('2023/01/06 (Fri) 20:31')

    // Sorted stably by (timestampMs ?? +Infinity, originalIndex):
    // Jan 2 -> Jan 6 18:09 (#1) -> Jan 6 18:09 (#2) -> Jan 6 20:31 -> dateless
    expect(converted.agentInput.sessions.map((s) => s.messages[0]!.content)).toEqual([
      'Earliest session on Jan 2.',
      'First tied session at 18:09 on Jan 6.',
      'Second tied session at 18:09 on Jan 6.',
      'Late evening on Jan 6.',
      'Dateless trailing session.',
    ])
    expect(converted.agentInput.sessions.map((s) => s.externalSessionId)).toEqual([
      'session_1',
      'session_2',
      'session_3',
      'session_4',
      'session_5',
    ])

    // Distinct-timestamp unsorted LongMemEval sessions import with nonMonotonicAdjustedCount === 0!
    const distinctUnsorted: LongMemEvalRawRecord = {
      question_id: 'gpt4_7abb270c',
      question_type: 'temporal-reasoning',
      question: 'When did I buy the bike?',
      question_date: '2023/02/10 (Fri) 12:00',
      answer: 'January 2',
      answer_session_ids: ['ans_1'],
      haystack_session_ids: ['h1', 'h2', 'h3'],
      haystack_dates: [
        '2023/01/06 (Fri) 20:31',
        '2023/01/06 (Fri) 18:09',
        '2023/01/02 (Mon) 09:15',
      ],
      haystack_sessions: [
        [
          { role: 'user', content: 'Evening chat on Jan 6.' },
          { role: 'assistant', content: 'Evening reply.' },
        ],
        [
          { role: 'user', content: 'Earlier evening chat on Jan 6.' },
          { role: 'assistant', content: 'Earlier reply.' },
        ],
        [
          { role: 'user', content: 'Bought a bike on Jan 2.', has_answer: true },
          { role: 'assistant', content: 'Congrats on the bike!' },
        ],
      ],
    }
    const distinctConverted = convertLongMemEvalQuestion(distinctUnsorted)
    const replay = await runModeBUnitReplay(distinctConverted.agentInput, {
      consolidationMode: 'natural_schedule',
      dateShiftMode: 'original_timestamps',
      customConsolidate: async () => ({ result: { reviewed: 0, skipped: 0, applied: 0, waiting: false, dream: 'idle' } }),
      customProbeExecutor: async () => ({ responseText: 'January 2' }),
    })
    expect(replay.importRecord.nonMonotonicAdjustedCount).toBe(0)
    expect(replay.temporalMetadata.nonMonotonicAdjustedCount).toBe(0)
  })

  it('drains failureDiagnostics on HTTP 200 dream/review deferred responses and records structured failureCause in attempt-ledger.jsonl', async () => {
    // 1. Direct helper & drainConsolidationWatermarks coverage for dream='deferred' and review='deferred'
    const dreamTimeoutDiag = {
      source: 'memory_dream' as const,
      code: 'timeout' as const,
      detail: 'channel_watchdog_timeout',
      tier: 'neon' as const,
      resolvedModel: 'gemini-4-neon',
      resolvedTier: 'neon' as const,
      resolvedThoughtLevel: 'medium',
      executorStatus: 'cancelled',
      timestampMs: Date.now(),
    }
    expect(buildDeferredConsolidationFailureCause({ dream: 'deferred', waiting: false }, [dreamTimeoutDiag])).toMatchObject({
      code: 'dream_deferred:timeout',
      detail: 'channel_watchdog_timeout',
      httpStatus: 200,
      stage: 'consolidate',
      rawCause: dreamTimeoutDiag,
    })

    const reviewDiag = {
      source: 'memory_review' as const,
      code: 'model_unavailable' as const,
      detail: 'channel_unavailable',
      tier: 'hydrogen' as const,
      timestampMs: Date.now(),
    }
    expect(buildDeferredConsolidationFailureCause({ review: 'deferred', waiting: true, dream: 'deferred' }, [reviewDiag])).toMatchObject({
      code: 'review_deferred:model_unavailable',
      detail: 'channel_unavailable',
      httpStatus: 200,
      stage: 'consolidate',
      rawCause: reviewDiag,
    })

    const stalledStatus = makeMockConsolidationStatus(0, 12, 3)
    const hookEvents: Array<{ round: number; status?: string; code?: string }> = []
    const drainedReport = await drainConsolidationWatermarks({
      mode: 'fully_consolidated',
      maxStallRounds: 2,
      readStatus: () => stalledStatus,
      consolidateOnce: async () => ({ result: { reviewed: 0, skipped: 0, applied: 0, waiting: false, dream: 'deferred' } }),
      drainFailureDiagnostics: () => [dreamTimeoutDiag],
      onConsolidateAttempt: (ev) => {
        if (ev.phase === 'completed') {
          hookEvents.push({ round: ev.round, status: ev.status, code: ev.failureCause?.code })
        }
      },
    })
    expect(drainedReport.completed).toBe(false)
    expect(drainedReport.failureCause).toMatchObject({
      code: 'dream_deferred:timeout',
      detail: 'channel_watchdog_timeout',
      httpStatus: 200,
      stage: 'consolidate',
      rawCause: dreamTimeoutDiag,
    })
    expect(drainedReport.rounds).toHaveLength(2)
    expect(drainedReport.rounds.every((r) => r.failureCause?.code === 'dream_deferred:timeout')).toBe(true)
    expect(hookEvents).toEqual([
      { round: 1, status: 'dream_deferred:timeout', code: 'dream_deferred:timeout' },
      { round: 2, status: 'dream_deferred:timeout', code: 'dream_deferred:timeout' },
    ])

    // 2. End-to-end real isolated Gateway + fake-agy + attempt-ledger.jsonl propagation when dream returns HTTP 200 'deferred'
    const outDir = await mkdtemp(join(tmpdir(), 'hachimi-pubmem-dream-deferred-'))
    try {
      const unit = convertLongMemEvalQuestion(makeLongMemEvalRecord('lme-dream-deferred', 'single-session-user'))
      const batch = await runPublicMemoryBatch({
        benchmark: 'longmemeval-s',
        partition: 'public-dev',
        fullPartition: false,
        consolidationMode: 'fully_consolidated',
        dateShiftMode: 'original_timestamps',
        mode: 'fake-agy',
        outDir,
        units: [unit],
        manifest: { schemaVersion: 1 },
        manifestSha256: 'c'.repeat(64),
        gitCommit: '7b0eedf',
        concurrency: 1,
        skipJudge: true,
        replayUnitFn: async (u, ctx) => runModeBUnitReplay(u.agentInput, {
          consolidationMode: 'fully_consolidated',
          dateShiftMode: 'original_timestamps',
          canonicalUnitId: u.unitId,
          attemptLedger: ctx.attemptLedger,
          retryPolicy: ctx.retryPolicy,
          concurrency: ctx.concurrency,
          maxConsolidateStallRounds: 2,
          gatewayOptions: {
            mode: 'fake-agy',
            queryTimeoutMs: 20_000,
            fakeScenario: {
              variants: [
                { channel: 'memory_triage', steps: [{ type: 'memory_reply', decision: 'skip' }] },
                { channel: 'memory_dream', steps: [{ type: 'fault', mode: 'rate_limit' }] },
              ],
              steps: [],
            },
          },
        }),
      })

      const replay = batch.replayResults[0]!
      expect(replay.status).toBe('incomplete')
      expect(replay.valid).toBe(false)
      expect(replay.consolidation.completed).toBe(false)
      expect(replay.consolidation.stalledReason).toContain('dream=deferred')
      expect(replay.consolidation.failureCause).toMatchObject({
        code: 'dream_deferred:model_unavailable',
        httpStatus: 200,
        stage: 'consolidate',
        rawCause: expect.objectContaining({
          source: 'memory_dream',
          code: 'model_unavailable',
          tier: 'neon',
        }),
      })
      expect(replay.failureCause).toEqual(replay.consolidation.failureCause)
      expect(replay.consolidation.rounds.some((r) => r.dream === 'deferred' && r.failureCause?.code === 'dream_deferred:model_unavailable')).toBe(true)

      const ledgerOnDisk = await readAttemptLedger(batch.ledgerPath)
      expect(ledgerOnDisk.corruptedLineNumbers).toEqual([])
      const deferredConsolidateEntries = ledgerOnDisk.entries.filter(
        (e) => e.kind === 'consolidate' && e.phase === 'completed' && e.failureCause?.code === 'dream_deferred:model_unavailable',
      )
      expect(deferredConsolidateEntries.length).toBeGreaterThanOrEqual(2)
      const failedUnitEntry = ledgerOnDisk.entries.find(
        (e): e is ExecutionAttemptLedgerEntry =>
          e.kind === 'unit' && e.phase === 'failed' && e.canonicalUnitId === 'lme-dream-deferred',
      )
      expect(failedUnitEntry).toBeDefined()
      expect(failedUnitEntry?.failureCause).toMatchObject({
        code: 'dream_deferred:model_unavailable',
        httpStatus: 200,
        stage: 'consolidate',
        rawCause: expect.objectContaining({
          source: 'memory_dream',
          code: 'model_unavailable',
          tier: 'neon',
        }),
      })
      expect(batch.attemptLedgerSummary.failureCauseCounts['dream_deferred:model_unavailable']).toBeGreaterThanOrEqual(3)
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  }, 30_000)
})
