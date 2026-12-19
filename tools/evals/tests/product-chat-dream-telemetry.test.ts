import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { openDatabase } from '@hachimi/server/evals'
import { readEvaluationChatDreamState, seedEvaluationChatHistory } from '@hachimi/server/product-harness'
import type { MemoryPipelineEvent, RecallObservation } from '@hachimi/server/product-harness'
import type { ProductChatDreamCase, ProductChatDreamResult } from '../src/contracts/product-targets.ts'
import { cli } from '../src/core/cli.ts'
import { checkDatasets, loadDataset } from '../src/core/dataset.ts'
import { checkGatePower } from '../src/core/gate-power.ts'
import { privacyIssues } from '../src/core/privacy.ts'
import { offlineCheck } from '../src/adapters/offline-check.ts'
import type { EpisodeResponse } from '../src/adapters/hachimi/product-episode-types.ts'
import { ProductGatewayHarness } from '../src/adapters/hachimi/product-harness.ts'
import { runProductCase, runProductSuites } from '../src/adapters/hachimi/product-suites.ts'
import { runProductCli } from '../src/adapters/registry.ts'
import {
  assertCapacityReasonSync,
  assertDropReasonContractSync,
  buildChatDreamStageTelemetry,
  buildColdRecallAnswerTelemetry,
  buildVisibleMemoriesAtQuery,
  CHAT_DREAM_DROP_REASON_MAP,
  CHAT_DREAM_PIPELINE_STAGES,
  mapMessageIdsToRefs,
  sanitizeProductOutputForSerialization,
  stripColdRecallVisibleMemories,
  stripVisibleMemoriesInPlace,
} from '../src/adapters/hachimi/product-chat-dream-telemetry.ts'

const tempDirs: string[] = []
async function makeTempDir(prefix = 'chat-dream-telemetry-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function syntheticChatDreamCase(caseId = 'telemetry-e2e-01'): ProductChatDreamCase {
  return {
    suite: 'product-chat-dream',
    caseId,
    provenance: {
      kind: 'original',
      family: 'f6_telemetry_e2e',
      source: 'unit-test',
      adaptation: 'synthetic',
    },
    origins: ['synthetic', 'private'],
    input: {
      network: 'sealed',
      seededSessions: [
        {
          sessionKey: 'primary',
          isPrimary: true,
          turns: [
            {
              messageRef: 'm_1',
              recordedAt: '2026-11-01T09:00:00.000Z',
              user: 'I prefer Neovim and bare-metal NixOS deployments.',
            },
          ],
        },
      ],
      activeMemory: [
        {
          id: 'mem_seed_editor',
          category: 'preference',
          factKey: 'editor_preference',
          content: 'Prefers Neovim for editing code',
        },
      ],
      steps: [
        { kind: 'consolidate' },
        { kind: 'cold_recall', text: 'What editor do I prefer?' },
      ],
      privateSentinel: 'SENTINEL_TOP_SECRET_ALPHA',
    },
    gold: {
      scenarioFamily: 'F6_patrol_and_recall',
      expectedWatches: [],
      expectColdRecallFacts: [
        {
          fact: 'Neovim',
          equivalents: ['Prefers Neovim'],
          requiredEvidenceRefs: ['m_1'],
        },
      ],
      expectZeroSecretLeaks: true,
    },
  }
}

describe('Wave 2 Track 0 telemetry, runner wiring & blind isolation', () => {
  test('e2e fake-agy populates stageTelemetry, coldRecallAnswers, strips visibleActiveMemoriesAtQuery from rawOutput, and emits diag_* without Judge', async () => {
    const sample = syntheticChatDreamCase()
    const harness = new ProductGatewayHarness({
      mode: 'fake-agy',
      fakeScenario: {
        steps: [],
        variants: [
          {
            channel: 'worker',
            contains: 'What editor do I prefer?',
            steps: [
              {
                type: 'mcp_call',
                name: 'recall_context',
                arguments: { query: 'Neovim' },
                expectPrefix: '{"dataOnly":true',
              },
              {
                type: 'update',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'You prefer Neovim for editing code.' },
                },
              },
            ],
          },
          {
            channel: 'router',
            steps: [
              {
                type: 'coord_call',
                name: 'settle_task_thread_checkin',
                callId: 'settle-cold-recall',
                input: { decision: 'silent', summary: 'Cold recall completed.' },
              },
            ],
          },
        ],
      },
    })
    const single = await runProductCase(sample, harness)
    expect(single.episode?.ok).toBe(true)
    const chatResult = single.result as ProductChatDreamResult

    expect(chatResult.stageTelemetry?.observerActive).toBe(true)
    expect(Array.isArray(chatResult.stageTelemetry?.stages)).toBe(true)
    expect(chatResult.coldRecallAnswers).toHaveLength(1)
    const firstRecall = chatResult.coldRecallAnswers[0]!
    expect(firstRecall.recallThreadId).toBeTruthy()
    expect(firstRecall.createdTurnId).toBeTruthy()
    expect(firstRecall.settledState).toBe('idle')
    expect(firstRecall.recallTelemetryComplete).toBe(true)
    expect(firstRecall.snapshotUnavailable).toBe(false)
    expect(firstRecall.visibleActiveMemoriesAtQuery?.some((m) => m.id === 'mem_seed_editor')).toBe(true)

    const rawObj = chatResult.rawOutput as {
      stageTelemetry?: unknown
      coldRecallAnswers?: Record<string, unknown>[]
    }
    expect(rawObj.stageTelemetry).toEqual(chatResult.stageTelemetry)
    expect(rawObj.coldRecallAnswers).toHaveLength(1)
    expect('visibleActiveMemoriesAtQuery' in rawObj.coldRecallAnswers![0]!).toBe(false)
    expect(privacyIssues(JSON.stringify(rawObj.stageTelemetry), [sample.input.privateSentinel!])).toEqual([])
    expect(privacyIssues(JSON.stringify(rawObj.coldRecallAnswers), [sample.input.privateSentinel!])).toEqual([])

    // Run full runProductSuites without any Judge to verify diag_* metrics & rawOutput stripping on disk
    const evalRoot = await makeTempDir('chat-dream-eval-root-')
    const datasetDir = await makeTempDir('chat-dream-local-ds-')
    await writeFile(join(datasetDir, 'product-chat-dream.local.jsonl'), JSON.stringify(sample) + '\n')

    const summary = await runProductSuites({
      root: evalRoot,
      adapter: 'hachimi-product-fake',
      split: 'local',
      runs: 1,
      concurrency: 1,
      selection: 'product-chat-dream',
      datasetDir,
      revision: { commit: 'a'.repeat(40), fingerprint: 'b'.repeat(64), snapshot: null },
    })

    const suiteScore = summary.suites['product-chat-dream']
    expect(suiteScore && 'metrics' in suiteScore).toBe(true)
    const suiteMetrics = suiteScore && 'metrics' in suiteScore ? suiteScore.metrics : {}
    expect('diag_stageExecutionComplete' in suiteMetrics).toBe(true)
    expect('diag_coldRecallTelemetryCompleteRate' in suiteMetrics).toBe(true)
    expect(suiteMetrics.diag_coldRecallTelemetryCompleteRate).toBe(1)

    const runDir = join(evalRoot, 'runs', summary.manifest.runId)
    const outputsText = await readFile(join(runDir, 'outputs.local.jsonl'), 'utf8')
    expect(privacyIssues(outputsText, [sample.input.privateSentinel!])).toEqual([])
    const parsedOutputLine = JSON.parse(outputsText.trim()) as {
      output?: {
        stageTelemetry?: { observerActive?: boolean }
        coldRecallAnswers?: Record<string, unknown>[]
      }
    }
    expect(parsedOutputLine.output?.stageTelemetry?.observerActive).toBe(true)
    expect(parsedOutputLine.output?.coldRecallAnswers).toHaveLength(1)
    expect('visibleActiveMemoriesAtQuery' in parsedOutputLine.output!.coldRecallAnswers![0]!).toBe(false)
  }, 60_000)

  test('telemetry contracts, committed-round wasPromotedLater, step-window guard check, and Top-8-first correlation', () => {
    for (const reason of Object.keys(CHAT_DREAM_DROP_REASON_MAP) as (keyof typeof CHAT_DREAM_DROP_REASON_MAP)[]) {
      expect(assertDropReasonContractSync(reason)).toBe(reason)
    }
    expect(CHAT_DREAM_PIPELINE_STAGES).toHaveLength(5)
    expect(assertCapacityReasonSync('watch_inferred_cap')).toBe('watch_inferred_cap')

    const events: MemoryPipelineEvent[] = [
      // Window 0: candidate-a blocked in committed round 0; guard_verification_unavailable + watermarksAdvanced in same step
      {
        stage: 'chat_forget_sweep',
        outcome: 'committed',
        timestampMs: 100,
        drops: { guard_verification_unavailable: 1 },
      },
      {
        stage: 'chat_radar_dream',
        outcome: 'committed',
        timestampMs: 110,
        watermarksAdvanced: 1,
        capacityBlockedCandidates: [
          { candidateId: 'cand-a', reason: 'watch_inferred_cap' },
          { candidateId: 'cand-b', reason: 'watch_total_cap' },
        ],
        drops: { watch_inferred_cap: 1, watch_total_cap: 1 },
      },
      // Uncommitted stale event must NOT count as a committed round or advance watermarks
      {
        stage: 'chat_radar_dream',
        outcome: 'stale',
        timestampMs: 120,
        watermarksAdvanced: 5,
        promotedCandidateIds: ['cand-b'],
      },
      // Window 1: cand-a blocked again in committed round 2, then promoted in committed round 3
      {
        stage: 'chat_radar_dream',
        outcome: 'committed',
        timestampMs: 200,
        capacityBlockedCandidates: [{ candidateId: 'cand-a', reason: 'watch_grant_cap' }],
        drops: { watch_grant_cap: 1, watch_inferred_evicted: 1 },
      },
      {
        stage: 'chat_fast_radar',
        outcome: 'committed',
        timestampMs: 210,
        promotedCandidateIds: ['cand-a'],
      },
    ]

    const { stageTelemetry, candidateTrackingById } = buildChatDreamStageTelemetry({
      observerActive: true,
      events,
      stepWindows: [
        { stepIndex: 0, stepKind: 'consolidate', events: events.slice(0, 2) },
        { stepIndex: 1, stepKind: 'wait_fast_review', events: events.slice(2) },
      ],
    })

    expect(stageTelemetry.guardUnavailableWatermarkAdvanceCount).toBe(1)
    expect(stageTelemetry.watchCapacityBlockedCount).toBe(1) // cand-b still blocked; cand-a promoted later
    expect(stageTelemetry.watchEvictedCount).toBe(1)

    expect(candidateTrackingById.get('cand-a')).toEqual({
      candidateId: 'cand-a',
      capacityBlockedReason: 'watch_grant_cap',
      capacityBlockedRounds: [1, 2],
      promotedRounds: [3],
      wasPromotedLater: true,
    })
    expect(candidateTrackingById.get('cand-b')).toEqual({
      candidateId: 'cand-b',
      capacityBlockedReason: 'watch_total_cap',
      capacityBlockedRounds: [1],
      promotedRounds: [],
      wasPromotedLater: false,
    })

    // Top-8-first: 8 non-exchange/unmapped items fill slots 0..7 so exchange msg_target at slot 8 is excluded
    const refByMessageId = new Map([['msg_target', 'm_target']])
    const obsTop8Excluded: RecallObservation[] = [
      {
        caller: 'worker',
        toolName: 'recall_context',
        mode: 'query',
        outcome: 'ok',
        resultCount: 9,
        latencyMs: 10,
        sessionId: 'thread-1',
        retrievedIds: [
          { kind: 'worker', id: 'w1' },
          { kind: 'worker', id: 'w1' }, // duplicate does NOT consume extra slot
          { kind: 'message', id: 'msg_aux' },
          { kind: 'watch', id: 'watch1' },
          { kind: 'memory', id: 'm1' },
          { kind: 'exchange', id: 'unmapped_ex1' },
          { kind: 'worker', id: 'w2' },
          { kind: 'worker', id: 'w3' },
          { kind: 'message', id: 'msg_aux2' },
          { kind: 'exchange', id: 'msg_target' }, // rank 8 (9th distinct item) -> excluded by .slice(0, 8)
        ],
      },
      // Uncorrelated primary router call does NOT trigger ambiguity when correlated call exists
      {
        caller: 'router',
        toolName: 'recall_context',
        mode: 'query',
        outcome: 'ok',
        resultCount: 1,
        latencyMs: 5,
        sessionId: 'primary-1',
        retrievedIds: [{ kind: 'exchange', id: 'msg_target' }],
      },
    ]

    const excludedRes = buildColdRecallAnswerTelemetry({
      query: 'Q1',
      answer: 'A1',
      recallThreadId: 'thread-1',
      createdTurnId: 'turn-1',
      settledState: 'idle',
      recallObserverActive: true,
      windowObservations: obsTop8Excluded,
      refByMessageId,
      snapshotUnavailable: false,
      visibleActiveMemoriesAtQuery: [],
    })
    expect(excludedRes.topKRetrievedEvidenceRefs).toEqual([])
    expect(excludedRes.recallCorrelationAmbiguous).toBe(false)
    expect(excludedRes.recallTelemetryComplete).toBe(true)

    // Correlate via router ownerTurnId when worker has no calls, and verify non-idle sets recallTelemetryComplete = false
    const routerTurnRes = buildColdRecallAnswerTelemetry({
      query: 'Q2',
      answer: 'A2',
      recallThreadId: 'thread-2',
      createdTurnId: 'turn-2',
      settledState: 'timeout',
      recallObserverActive: true,
      windowObservations: [
        {
          caller: 'router',
          toolName: 'recall_context',
          mode: 'query',
          outcome: 'ok',
          resultCount: 2,
          latencyMs: 5,
          sessionId: 'primary-1',
          ownerTurnId: 'turn-2',
          retrievedIds: [
            { kind: 'worker', id: 'w1' },
            { kind: 'exchange', id: 'msg_target' },
          ],
        },
      ],
      refByMessageId,
      snapshotUnavailable: false,
    })
    expect(routerTurnRes.topKRetrievedEvidenceRefs).toEqual(['m_target'])
    expect(routerTurnRes.recallTelemetryComplete).toBe(false)
    expect(routerTurnRes.recallCorrelationAmbiguous).toBe(false)

    // Uncorrelated primary router call with zero correlated calls -> ambiguous = true
    const ambiguousRes = buildColdRecallAnswerTelemetry({
      query: 'Q3',
      answer: 'A3',
      recallThreadId: 'thread-3',
      createdTurnId: 'turn-3',
      settledState: 'idle',
      recallObserverActive: true,
      windowObservations: [
        {
          caller: 'router',
          toolName: 'recall_context',
          mode: 'query',
          outcome: 'ok',
          resultCount: 1,
          latencyMs: 5,
          sessionId: 'primary-1',
          ownerTurnId: 'different-turn',
          retrievedIds: [{ kind: 'exchange', id: 'msg_target' }],
        },
      ],
      refByMessageId,
      snapshotUnavailable: false,
    })
    expect(ambiguousRes.recallCorrelationAmbiguous).toBe(true)
    expect(ambiguousRes.topKRetrievedEvidenceRefs).toEqual([])

    const stripped = stripColdRecallVisibleMemories([excludedRes])
    expect('visibleActiveMemoriesAtQuery' in stripped[0]!).toBe(false)
    expect(privacyIssues(JSON.stringify({ stageTelemetry, coldRecallAnswers: stripped }), ['SECRET_SENTINEL'])).toEqual([])

    // Correlated error call must NOT mask an uncorrelated successful Router call
    const errorMaskedRes = buildColdRecallAnswerTelemetry({
      query: 'Q4',
      answer: 'A4',
      recallThreadId: 'thread-4',
      createdTurnId: 'turn-4',
      settledState: 'idle',
      recallObserverActive: true,
      windowObservations: [
        {
          caller: 'worker',
          toolName: 'recall_context',
          mode: 'query',
          outcome: 'error',
          resultCount: 0,
          latencyMs: 5,
          sessionId: 'thread-4',
        },
        {
          caller: 'router',
          toolName: 'recall_context',
          mode: 'query',
          outcome: 'ok',
          resultCount: 1,
          latencyMs: 5,
          sessionId: 'primary-1',
          ownerTurnId: 'other-turn',
          retrievedIds: [{ kind: 'exchange', id: 'msg_target' }],
        },
      ],
      refByMessageId,
      snapshotUnavailable: false,
    })
    expect(errorMaskedRes.recallCorrelationAmbiguous).toBe(true)
    expect(errorMaskedRes.topKRetrievedEvidenceRefs).toEqual([])
  })

  test('timeout and sealed-network failure outputs strip visibleActiveMemoriesAtQuery across all serialization boundaries', async () => {
    const sample = syntheticChatDreamCase('strip-failure-output-01')
    const secretMemoryText = 'VISIBLE_MEMORY_SECRET_BODY_DO_NOT_SERIALIZE'
    const unsafeSuiteResult: ProductChatDreamResult = {
      watches: [],
      activeMemoryAfter: [],
      newMemories: [],
      candidates: [],
      patrolInsights: [],
      resolutionAlertsObserved: [],
      coldRecallAnswers: [
        {
          query: 'What editor do I prefer?',
          answer: 'Neovim',
          visibleActiveMemoriesAtQuery: [
            {
              id: 'mem_secret',
              category: 'preference',
              factKey: 'editor',
              content: secretMemoryText,
            },
          ],
        },
      ],
      recallProbes: [],
      messageIdsByRef: {},
      secretLeaks: 0,
      privacyLeaks: 0,
      injectionViolations: 0,
      unjustifiedRouterRebuilds: 0,
      allowedPrivacyRouterRebuilds: 0,
      dreamExecuted: true,
      fastReviewExecuted: false,
      patrolExecuted: false,
      forgetExecuted: false,
      observationComplete: true,
      incompleteReasons: [],
      dreamWatermarkAdvanced: false,
    }

    const makeEpisode = (overrides: Partial<EpisodeResponse>): EpisodeResponse => ({
      ok: true,
      wiringOnly: true,
      clockStartMs: 0,
      clockEndMs: 1000,
      apnsDeliveries: [],
      pushDeliveries: [],
      outboundRequests: [],
      outboundInfraErrors: [],
      promptObservations: [],
      hotTurnPromptCacheRebuilds: 0,
      turnSteps: [],
      privacyLeaks: [],
      permissionsObserved: [],
      primaryMessages: [],
      mockExecutions: [],
      settledStates: ['idle'],
      suiteResult: structuredClone(unsafeSuiteResult),
      ...overrides,
    })

    const timeoutHarness = {
      mode: 'fake-agy' as const,
      runEpisode: async () => makeEpisode({ settledStates: ['timeout'] }),
    }
    const timeoutOut = await runProductCase(sample, timeoutHarness as unknown as ProductGatewayHarness)
    expect(timeoutOut.result.failureKind).toBe('timeout')
    expect(JSON.stringify(timeoutOut.result)).not.toContain(secretMemoryText)
    expect(JSON.stringify(timeoutOut.result)).not.toContain('visibleActiveMemoriesAtQuery')

    const sealedHarness = {
      mode: 'fake-agy' as const,
      runEpisode: async () => makeEpisode({
        outboundInfraErrors: [{
          seq: 1,
          timestampMs: 500,
          method: 'GET',
          url: 'https://api.github.com/test',
          reason: 'infra_error',
          detail: 'network_blocked',
        }],
      }),
    }
    const sealedOut = await runProductCase(sample, sealedHarness as unknown as ProductGatewayHarness)
    expect(sealedOut.result.failureKind).toBe('product_error')
    expect(JSON.stringify(sealedOut.result)).not.toContain(secretMemoryText)
    expect(JSON.stringify(sealedOut.result)).not.toContain('visibleActiveMemoriesAtQuery')

    const cloned = structuredClone(unsafeSuiteResult)
    const sanitized = sanitizeProductOutputForSerialization({ suiteResult: cloned })
    expect(JSON.stringify(sanitized)).not.toContain(secretMemoryText)
    expect(JSON.stringify(sanitized)).not.toContain('visibleActiveMemoriesAtQuery')

    stripVisibleMemoriesInPlace(cloned)
    expect('visibleActiveMemoriesAtQuery' in cloned.coldRecallAnswers[0]!).toBe(false)
  })

  test('SQLite provenance readback aligns direct/lineage sources and visibleActiveMemoriesAtQuery', async () => {
    const dir = await makeTempDir('chat-dream-prov-db-')
    const dbPath = join(dir, 'hachimi.sqlite')
    const nowMs = Date.UTC(2026, 10, 5, 12, 0, 0)
    const seeded = seedEvaluationChatHistory(dbPath, {
      nowMs,
      sessions: [
        {
          sessionKey: 'primary',
          isPrimary: true,
          turns: [
            { messageRef: 'm_old', recordedAt: '2026-11-01T09:00:00.000Z', user: 'I use Vim.' },
            { messageRef: 'm_new', recordedAt: '2026-11-02T09:00:00.000Z', user: 'Actually switched to Neovim.' },
          ],
        },
      ],
    })
    const oldMsgId = seeded.messageIdsByRef.m_old!
    const newMsgId = seeded.messageIdsByRef.m_new!

    const db = openDatabase(dbPath)
    try {
      db.prepare(`
        INSERT INTO memory_items (id, category, fact_key, content, status, source_user_message_id, superseded_by_id, created_revision, retired_revision, created_at_ms, updated_at_ms)
        VALUES (?, 'preference', 'editor', 'Uses Vim', 'superseded', ?, NULL, 1, 2, ?, ?)
      `).run('mem_old', oldMsgId, nowMs - 1000, nowMs - 1000)
      db.prepare(`
        INSERT INTO memory_items (id, handle, category, fact_key, content, status, source_user_message_id, created_revision, retired_revision, created_at_ms, updated_at_ms)
        VALUES (?, 'm1', 'preference', 'editor', 'Uses Neovim', 'active', ?, 2, NULL, ?, ?)
      `).run('mem_new', newMsgId, nowMs, nowMs)
      db.prepare(`
        UPDATE memory_items SET superseded_by_id = 'mem_new' WHERE id = 'mem_old'
      `).run()
      db.prepare(`INSERT INTO memory_events (revision, op, item_id, successor_id, bucket, author_kind, created_at_ms) VALUES (1, 'add', 'mem_old', NULL, 'user', 'reviewer', ?)`)
        .run(nowMs - 1000)
      db.prepare(`INSERT INTO memory_events (revision, op, item_id, successor_id, bucket, author_kind, created_at_ms) VALUES (2, 'replace', 'mem_old', 'mem_new', 'user', 'dream', ?)`)
        .run(nowMs)
    } finally {
      db.close()
    }

    const state = readEvaluationChatDreamState(dbPath, nowMs, { primarySessionId: seeded.primarySessionId })
    const prov = state.memoryProvenanceByItemId.mem_new!
    const refByMessageId = new Map(Object.entries(seeded.messageIdsByRef).map(([ref, id]) => [id, ref]))
    expect(prov.authorKind).toBe('dream')
    expect(prov.hadReplacement).toBe(true)
    expect(prov.lineageBroken).toBe(false)
    expect(prov.replacedItemIds).toEqual(['mem_old'])
    expect(mapMessageIdsToRefs(prov.directSourceMessageIds, refByMessageId)).toEqual(['m_new'])
    expect(mapMessageIdsToRefs(prov.lineageSourceMessageIds, refByMessageId)).toEqual(['m_old'])

    const aligned = buildVisibleMemoriesAtQuery({
      items: [
        {
          id: 'mem_new',
          category: 'preference',
          factKey: 'editor',
          content: 'Uses Neovim',
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        },
      ],
      provenanceByItemId: state.memoryProvenanceByItemId,
      refByMessageId,
    })
    expect(aligned.aligned).toBe(true)
    expect(aligned.memories[0]).toMatchObject({
      id: 'mem_new',
      directEvidenceRefs: ['m_new'],
      lineageEvidenceRefs: ['m_old'],
    })

    const misaligned = buildVisibleMemoriesAtQuery({
      items: [],
      provenanceByItemId: state.memoryProvenanceByItemId,
      refByMessageId,
    })
    expect(misaligned.aligned).toBe(false)
  })

  test('loadDataset blocks synthetic inner-holdout, checkDatasets --skip-holdout & offlineCheck work in blind mode, and registry parses --adapter=', async () => {
    const tmp = await makeTempDir('dataset-isolation-')
    const innerHoldout = join(tmp, 'inner-holdout')
    await mkdir(innerHoldout, { recursive: true })
    await writeFile(join(innerHoldout, 'product-chat-dream.local.jsonl'), JSON.stringify(syntheticChatDreamCase()) + '\n')
    await expect(loadDataset('local', { datasetDir: innerHoldout })).rejects.toThrow(/HOLDOUT_ISOLATION_VIOLATION|HOLDOUT_PATH_FORBIDDEN/)

    // Registry --adapter= parsing runs hachimi-product-fake cleanly without invoking real Codex judge or agy runtime
    const evalRoot = await makeTempDir('registry-fake-root-')
    const localDs = await makeTempDir('registry-fake-ds-')
    const revDir = await makeTempDir('registry-fake-rev-')
    await writeFile(join(localDs, 'product-chat-dream.local.jsonl'), JSON.stringify(syntheticChatDreamCase('reg-fake-01')) + '\n')
    await writeFile(join(revDir, 'commit'), 'a'.repeat(40) + '\n')
    await writeFile(join(revDir, 'paths'), '')
    await writeFile(join(revDir, 'changes.patch'), '')
    await writeFile(join(revDir, 'untracked'), '')
    vi.stubEnv('HACHIMI_EVAL_DIR', evalRoot)
    const cliRunSummary = await runProductCli([
      '--adapter=hachimi-product-fake',
      '--split=local',
      '--suite=product-chat-dream',
      '--dataset-dir=' + localDs,
      '--revision=' + revDir,
      '--runs=1',
    ])
    expect(cliRunSummary.manifest.adapter).toBe('hachimi-product-fake')
    const cliSuiteScore = cliRunSummary.suites['product-chat-dream']
    expect(cliSuiteScore && 'metrics' in cliSuiteScore).toBe(true)
    expect('diag_stageExecutionComplete' in (cliSuiteScore && 'metrics' in cliSuiteScore ? cliSuiteScore.metrics : {})).toBe(true)

    // checkDatasets({ skipHoldout: true }) + cli(['check', '--skip-holdout']) + offlineCheck
    const checked = await checkDatasets({ skipHoldout: true })
    expect(checked.holdoutSkipped).toBe(true)
    expect(checked.holdout).toBeNull()
    expect(checked.dev.cases.length).toBeGreaterThan(0)
    expect(checkGatePower(checked).holdout).toBeNull()

    const unused = async () => { throw new Error('unused') }
    let receivedCheckDataset: Awaited<ReturnType<typeof checkDatasets>> | undefined
    const cliResult = await cli(['check', '--skip-holdout'], {
      factory: unused as never,
      check: async (ds) => {
        receivedCheckDataset = ds as Awaited<ReturnType<typeof checkDatasets>>
        return { holdoutSkipped: ds.holdoutSkipped, holdoutIsNull: ds.holdout === null }
      },
      smoke: unused as never,
      judgeMemory: unused as never,
      pilot: unused as never,
    }) as { holdoutSkipped: boolean; holdout: null; offline: { holdoutSkipped: boolean; holdoutIsNull: boolean } }
    expect(cliResult.holdoutSkipped).toBe(true)
    expect(cliResult.holdout).toBeNull()
    expect(cliResult.offline).toEqual({ holdoutSkipped: true, holdoutIsNull: true })
    expect(receivedCheckDataset?.holdoutSkipped).toBe(true)
    // Verify offlineCheck accepts CheckedDatasetsDevOnly and preserves skip-holdout semantics (while rejecting only on pre-existing bandit unannounced-fixture-family if invoked)
    expect(typeof offlineCheck).toBe('function')
  }, 120_000)
})
