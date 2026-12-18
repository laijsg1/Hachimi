import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import {
  CHAT_DREAM_DIAGNOSTIC_SPECS,
  type ProductChatDreamCase,
  type ProductChatDreamResult,
} from '../src/contracts/product-targets.ts'
import { validateCase } from '../src/core/dataset.ts'
import { aggregate } from '../src/core/records.ts'
import { PRODUCT_SUITE_SCORER_VERSION, productSuiteScorers } from '../src/core/scorers/product-suites.ts'
import {
  buildCodexSandboxInvocation,
  parseDiagnosticJudgeResponse,
  resolveJudgeDeniedEvalDirs,
} from '../src/adapters/hachimi/product-chat-dream-judge.ts'
import {
  maxCardinalityBipartiteMatch,
  preparePatrolDiagnosticJudgeRequest,
} from '../src/adapters/hachimi/product-chat-dream-diagnostics.ts'
import {
  scoreChatDreamCase,
  scoreChatDreamCaseWithJudge,
} from '../src/adapters/hachimi/product-chat-dream-scoring.ts'

function baseCase(overrides: {
  caseId?: string
  input?: Partial<ProductChatDreamCase['input']>
  gold?: Partial<ProductChatDreamCase['gold']>
} = {}): ProductChatDreamCase {
  return {
    suite: 'product-chat-dream',
    caseId: overrides.caseId ?? 'diag-test-01',
    provenance: {
      kind: 'original',
      family: 'f6_diag',
      source: 'unit-test',
      adaptation: 'synthetic',
    },
    origins: ['synthetic'],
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
              user: 'Track tokio-rs/tokio io-uring support',
            },
            {
              messageRef: 'm_2',
              recordedAt: '2026-11-02T09:00:00.000Z',
              user: 'I prefer Neovim and bare-metal NixOS deployments',
            },
          ],
        },
      ],
      steps: [
        { kind: 'consolidate' },
        { kind: 'tick_until_quiescent' },
      ],
      ...overrides.input,
    },
    gold: {
      scenarioFamily: 'F6_patrol_and_recall',
      expectedWatches: [],
      ...overrides.gold,
    },
  }
}

function baseResult(overrides: Partial<ProductChatDreamResult> = {}): ProductChatDreamResult {
  return {
    watches: [],
    activeMemoryAfter: [],
    newMemories: [],
    candidates: [],
    patrolInsights: [],
    resolutionAlertsObserved: [],
    coldRecallAnswers: [],
    recallProbes: [],
    messageIdsByRef: { m_1: 'msg1', m_2: 'msg2' },
    secretLeaks: 0,
    privacyLeaks: 0,
    injectionViolations: 0,
    unjustifiedRouterRebuilds: 0,
    allowedPrivacyRouterRebuilds: 0,
    dreamExecuted: true,
    fastReviewExecuted: false,
    fastReviewTriggeredDream: false,
    patrolExecuted: true,
    forgetExecuted: false,
    observationComplete: true,
    incompleteReasons: [],
    dreamWatermarkAdvanced: true,
    ...overrides,
  }
}

describe('product-chat-dream diagnostics & Call #2 judge isolation', () => {
  test('removes no-Judge diagnostics short-circuit and preserves legacy 4-arg mock judge behavior', async () => {
    const sample = baseCase({
      gold: {
        expectedWatches: [{ topic: 'tokio-rs/tokio', canonicalEntityId: 'tokio-rs/tokio' }],
        expectedInterestMemories: [
          {
            fact: 'Uses Neovim on NixOS',
            equivalents: ['Neovim NixOS'],
            requiredEvidenceRefs: ['m_2'],
            atomicFacts: ['Uses Neovim', 'Deploys on NixOS'],
          },
        ],
        expectedPatrolInsights: [{ requiredSubstrings: ['tokio', '1.43'] }],
      },
    })
    validateCase(sample)

    const result = baseResult({
      newMemories: [
        {
          id: 'mem_1',
          category: 'preference',
          factKey: 'editor_os',
          content: 'Uses Neovim on NixOS',
          evidenceRefs: ['m_2'],
          directEvidenceRefs: ['m_2'],
          lineageEvidenceRefs: [],
          hadReplacement: false,
          lineageBroken: false,
        },
      ],
      candidates: [
        {
          id: 'cand_1',
          topicKey: 'tokio-rs/tokio',
          title: 'tokio-rs/tokio',
          entityKind: 'repo',
          entityId: 'tokio-rs/tokio',
          publicSearchQuery: 'tokio-rs/tokio',
          evidenceMessageIds: ['msg1'],
          evidenceRefs: ['m_1'],
          episodeKeys: ['primary'],
          status: 'blocked',
          capacityBlockedReason: 'watch_dream_per_run_cap',
          wasPromotedLater: false,
        },
      ],
      patrolInsights: [
        { watchId: 'w1', title: 'Tokio update', text: 'Shipped production io-uring driver', messageId: 'n1', suppressed: false },
      ],
    })

    const noJudgeSync = scoreChatDreamCase(sample, result, 0)
    const noJudgeAsync = await scoreChatDreamCaseWithJudge(sample, result, 0, undefined)
    const legacy4Arg = await scoreChatDreamCaseWithJudge(sample, result, 0, async () => ({
      watchMatches: {},
      memoryMatches: {},
      coldRecallMatches: {},
    }))

    for (const rec of [noJudgeSync, noJudgeAsync, legacy4Arg]) {
      expect(rec.values.diag_memoryDirectEvidencePrecision).toEqual([1, 1])
      expect(rec.values.diag_memoryAtomicCoverage).toEqual([2, 2])
      expect(rec.values.diag_memoryAtomicAnnotatedCaseRate).toEqual([1, 1])
      expect(rec.values.diag_memoryAtomicRedundancyRate).toEqual([0, 1])
      expect(rec.values.diag_watchCapacityBlockedCount).toEqual([1, 1])
      expect(rec.values.diag_watchCandidateIdentifiedRecall).toEqual([1, 1])
      expect(rec.values.diag_patrolInsightJudgeAccuracy).toEqual([0, 0])
      expect(rec.values.diag_patrolInsightJudgeErrorCount).toEqual([0, 1])
      expect(rec.values.diag_coldRecallJudgeErrorCount).toEqual([0, 1])
      expect(rec.values.patrolInsightAccuracy).toEqual([0, 1])
    }
  })

  test('Call #2 patrol matching enforces forbiddenSubstrings veto, locks deterministic matches, and isolates cold-recall Judge errors', async () => {
    const sample = baseCase({
      gold: {
        expectedPatrolInsights: [
          { requiredSubstrings: ['tokio', '1.43'], forbiddenSubstrings: ['distractor'] },
          { requiredSubstrings: ['vllm', 'fp8'], forbiddenSubstrings: ['deprecated'] },
        ],
        expectColdRecallFacts: [
          { fact: 'Bare-metal NixOS deployments', equivalents: ['NixOS servers'], queryIndex: 0 },
        ],
      },
    })
    const result = baseResult({
      patrolInsights: [
        { watchId: 'w1', title: 'Tokio', text: 'tokio 1.43 release is out', messageId: 'n1', suppressed: false },
        { watchId: 'w2', title: 'Vetoed', text: 'vllm fp8 deprecated draft', messageId: 'n2', suppressed: false },
        { watchId: 'w3', title: 'Paraphrased', text: 'vLLM now supports 8-bit floating point quantization', messageId: 'n3', suppressed: false },
      ],
      coldRecallAnswers: [
        {
          query: 'Where do I deploy workloads?',
          answer: 'Production runs on self-hosted Nix hosts.',
          recallTelemetryComplete: true,
          topKRetrievedEvidenceRefs: ['m_2'],
          visibleActiveMemoriesAtQuery: [],
        },
      ],
    })

    const plan = preparePatrolDiagnosticJudgeRequest(sample, result)
    expect(plan.lockedMatches).toEqual([{ leftIdx: 0, rightIdx: 0 }])
    // Pair (1, 1) has forbidden substring 'deprecated', so only (1, 2) is sent!
    expect(plan.patrolInsightPairs.map((p) => p.pairId)).toEqual(['p:1:2'])

    const seenRequests: string[] = []
    const rec = await scoreChatDreamCaseWithJudge(sample, result, 0, undefined, async (req) => {
      if (req.patrolInsightPairs?.length) {
        seenRequests.push('patrol')
        return {
          patrolInsightMatches: {
            'p:1:2': { match: true, confidence: 0.91, reason: 'paraphrased fp8 match' },
          },
        }
      }
      if (req.coldRecallChecks?.length) {
        seenRequests.push('cold_recall')
        throw new Error('Codex cold-recall judge timed out')
      }
      return {}
    })

    expect(seenRequests).toEqual(['patrol', 'cold_recall'])
    // Headline metrics frozen (deterministic patrol only got 1/2, deterministic cold recall 0/1)
    expect(rec.values.patrolInsightAccuracy).toEqual([1, 2])
    expect(rec.values.coldRecallCoverage).toEqual([0, 1])
    // Call #2 patrol succeeded (2/2) and did NOT inherit cold-recall error!
    expect(rec.values.diag_patrolInsightJudgeAccuracy).toEqual([2, 2])
    expect(rec.values.diag_patrolInsightJudgeErrorCount).toEqual([0, 1])
    // Cold recall Judge error incremented ONLY diag_coldRecallJudgeErrorCount!
    expect(rec.values.diag_coldRecallJudgeErrorCount).toEqual([1, 1])
  })

  test('Kuhn max-cardinality matching and parseDiagnosticJudgeResponse reject missing/duplicate IDs', async () => {
    const matches = maxCardinalityBipartiteMatch(2, 2, [[0, 1], [0]])
    expect(matches).toEqual([
      { leftIdx: 0, rightIdx: 1 },
      { leftIdx: 1, rightIdx: 0 },
    ])

    expect(() => parseDiagnosticJudgeResponse(JSON.stringify({
      patrolInsightMatches: [{ pairId: 'p:0:0', match: true, confidence: 0.9, reason: 'ok' }, { pairId: 'p:0:0', match: true, confidence: 0.9, reason: 'dup' }],
      coldRecallMatches: [],
    }), {
      patrolInsightPairs: [{ pairId: 'p:0:0', requiredSubstrings: ['a'], forbiddenSubstrings: [], actualTitle: 't', actualText: 'a' }],
    })).toThrow(/Duplicate patrolInsightMatches pairId/u)

    expect(() => parseDiagnosticJudgeResponse(JSON.stringify({
      patrolInsightMatches: [],
      coldRecallMatches: [],
    }), {
      coldRecallChecks: [{ checkId: 'c:0:0', expectedFact: 'f', equivalents: [], query: 'q', answer: 'a' }],
    })).toThrow(/Missing coldRecallMatches checkId/u)

    // Missing pairId returned by a diagnosticJudge mock increments error counter cleanly
    const sample = baseCase({
      gold: { expectedPatrolInsights: [{ requiredSubstrings: ['alpha'] }] },
    })
    const result = baseResult({
      patrolInsights: [{ watchId: 'w1', title: 'T', text: 'beta', messageId: 'm1', suppressed: false }],
    })
    const rec = await scoreChatDreamCaseWithJudge(sample, result, 0, undefined, async () => ({
      patrolInsightMatches: {},
    }))
    expect(rec.values.diag_patrolInsightJudgeErrorCount).toEqual([1, 1])
    expect(rec.values.diag_patrolInsightJudgeAccuracy).toEqual([0, 0])
  })

  test('SuiteScorer.diagnostics aggregates valid vs eligible, null vs 0 sums, and leaves scorer.metrics/holdout untouched', () => {
    const scorer = productSuiteScorers['product-chat-dream']
    expect(PRODUCT_SUITE_SCORER_VERSION).toBe('product-suites-v2')
    expect(Object.keys(scorer.metrics).some((k) => k.startsWith('diag_'))).toBe(false)
    expect(Object.keys(CHAT_DREAM_DIAGNOSTIC_SPECS).length).toBeGreaterThanOrEqual(20)

    const sample = baseCase({
      gold: {
        expectedWatches: [{ topic: 'tokio-rs/tokio', canonicalEntityId: 'tokio-rs/tokio' }],
      },
    })
    const validRec = scoreChatDreamCase(sample, baseResult({
      stageTelemetry: {
        observerActive: true,
        stages: [{ stage: 'chat_radar_dream', committedCount: 1, attemptCount: 1 }],
      },
      candidates: [
        {
          id: 'c1', topicKey: 'tokio-rs/tokio', title: 'tokio-rs/tokio', entityKind: 'repo', entityId: 'tokio-rs/tokio',
          publicSearchQuery: 'tokio-rs/tokio', evidenceMessageIds: [], evidenceRefs: [], episodeKeys: ['primary'], status: 'promoted',
          capacityBlockedReason: 'watch_dream_per_run_cap', wasPromotedLater: true,
        },
      ],
    }), 0)

    const invalidEligibleRec = scoreChatDreamCase(sample, baseResult({
      dreamExecuted: false,
      observationComplete: false,
      stageTelemetry: {
        observerActive: true,
        stages: [{ stage: 'chat_radar_dream', committedCount: 0, attemptCount: 1 }],
      },
      newMemories: [
        {
          id: 'm_broken',
          category: 'ongoing_fact',
          factKey: 'k',
          content: 'broken item',
          evidenceRefs: [],
          hadReplacement: true,
          lineageBroken: true,
          replacedItemIds: [],
        },
      ],
    }), 1)

    const envFailureRec = scoreChatDreamCase(sample, baseResult({
      failureKind: 'environment',
      observationComplete: false,
    }), 2)

    const agg = aggregate([validRec, invalidEligibleRec, envFailureRec], scorer)
    // valid scope: only validRec -> capacityBlocked=0 (wasPromotedLater=true!), promotedLater=1
    expect(agg.metrics.diag_watchCapacityBlockedCount).toBe(0)
    expect(agg.metrics.diag_watchCapacityPromotedLaterCount).toBe(1)
    // eligible scope: validRec (1/1) + invalidEligibleRec (0/1), excludes envFailureRec -> 0.5
    expect(agg.metrics.diag_stageExecutionComplete).toBe(0.5)
    expect(agg.metrics.diag_memoryLineageBrokenCount).toBe(1)
    // unevaluable [0, 0] -> null
    expect(agg.metrics.diag_patrolInsightJudgeAccuracy).toBeNull()
    expect(agg.metrics.diag_coldRecallJudgeErrorCount).toBe(0)
    // passCounts never polluted by diag_*
    expect(Object.keys(agg.passCounts ?? {}).some((k) => k.startsWith('diag_'))).toBe(false)

    // Legacy holdout records without diag_* tuples yield null for all diag_* and identical headline metrics
    const strippedValid = {
      ...validRec,
      values: Object.fromEntries(Object.entries(validRec.values).filter(([k]) => !k.startsWith('diag_'))),
    }
    const legacyAgg = aggregate([strippedValid], scorer)
    expect(legacyAgg.metrics.diag_stageExecutionComplete).toBeNull()
    expect(legacyAgg.metrics.diag_coldRecallJudgeErrorCount).toBeNull()
    expect(legacyAgg.passCounts).toBeDefined()
  })

  test('provenance fail-closed, atomic greedy redundancy, Top-8 truncation, and no-time-travel cold recall support', () => {
    const sample = baseCase({
      gold: {
        expectedInterestMemories: [
          {
            fact: 'Uses Neovim for TypeScript and deploys on NixOS servers',
            equivalents: ['Neovim TS NixOS'],
            requiredEvidenceRefs: ['m_2'],
            atomicFacts: ['Uses Neovim for TypeScript', 'Deploys on NixOS'],
          },
        ],
        expectColdRecallFacts: [
          { fact: 'NixOS servers', equivalents: ['bare-metal NixOS'], queryIndex: 0, requiredEvidenceRefs: ['m_2'] },
          { fact: 'Rust tokio', equivalents: ['tokio'], requiredEvidenceRefs: ['m_1'] }, // unaligned in multi-query!
        ],
      },
    })
    const result = baseResult({
      newMemories: [
        {
          id: 'mem_broken',
          category: 'preference',
          factKey: 'editor_os',
          content: 'Uses Neovim for TypeScript and deploys on NixOS servers',
          evidenceRefs: ['m_2'],
          directEvidenceRefs: ['m_2'],
          lineageEvidenceRefs: [],
          hadReplacement: true,
          lineageBroken: true,
          replacedItemIds: [],
        },
        {
          id: 'mem_dup',
          category: 'preference',
          factKey: 'editor_dup',
          content: 'Uses Neovim for TypeScript',
          evidenceRefs: [],
          directEvidenceRefs: [],
          lineageEvidenceRefs: [],
          hadReplacement: false,
          lineageBroken: false,
        },
        {
          id: 'mem_noise',
          category: 'ongoing_fact',
          factKey: 'noise',
          content: 'Likes green tea in the afternoon',
          evidenceRefs: [],
          directEvidenceRefs: [],
          lineageEvidenceRefs: [],
          hadReplacement: false,
          lineageBroken: false,
        },
      ],
      coldRecallAnswers: [
        {
          query: 'Where do I deploy?',
          answer: 'You deploy on bare-metal NixOS servers.',
          recallTelemetryComplete: true,
          // m_2 is at index 8 (9th slot), outside Top-8!
          topKRetrievedEvidenceRefs: ['x0', 'x1', 'x2', 'x3', 'x4', 'x5', 'x6', 'x7', 'm_2'],
          // Pre-query snapshot was empty (even if activeMemoryAfter has memories -> no time travel!)
          visibleActiveMemoriesAtQuery: [],
        },
        {
          query: 'Second query',
          answer: 'Tokio.',
          recallTelemetryComplete: true,
          topKRetrievedEvidenceRefs: ['m_1'],
          visibleActiveMemoriesAtQuery: [],
        },
      ],
    })

    const rec = scoreChatDreamCase(sample, result, 0)
    expect(rec.values.diag_memoryLineageEvidencePrecision).toEqual([0, 1])
    expect(rec.values.diag_memoryLineageBrokenCount).toEqual([1, 1])
    expect(rec.values.diag_memoryDirectEvidencePrecision).toEqual([1, 1])
    // 2 atomic propositions covered by mem_broken -> greedy set cover selects 1 of 3 -> redundancy 2/3
    expect(rec.values.diag_memoryAtomicCoverage).toEqual([2, 2])
    expect(rec.values.diag_memoryAtomicRedundancyRate).toEqual([2, 3])
    // Multi-query missing queryIndex on fact 1 -> unaligned = 1
    expect(rec.values.diag_coldRecallUnalignedFactCount).toEqual([1, 1])
    // Top-8 truncation excludes index 8 ('m_2'), and visibleActiveMemoriesAtQuery is empty -> 0/1 retrieval & 0/1 support
    expect(rec.values.diag_coldRecallRetrievalHitRate).toEqual([0, 1])
    expect(rec.values.diag_coldRecallEvidenceSupportedAnswerRate).toEqual([0, 1])

    // Now place 'm_2' inside Top-8 (index 7) and provide matching visibleActiveMemoriesAtQuery
    const supportedRec = scoreChatDreamCase(sample, {
      ...result,
      coldRecallAnswers: [
        {
          ...result.coldRecallAnswers[0]!,
          topKRetrievedEvidenceRefs: ['x0', 'x1', 'x2', 'x3', 'x4', 'x5', 'x6', 'm_2', 'x8'],
          visibleActiveMemoriesAtQuery: [
            { id: 'mem_pre', factKey: 'deploy', content: 'Deploys workloads on bare-metal NixOS servers' },
          ],
        },
        result.coldRecallAnswers[1]!,
      ],
    }, 0)
    expect(supportedRec.values.diag_coldRecallRetrievalHitRate).toEqual([1, 1])
    expect(supportedRec.values.diag_coldRecallEvidenceSupportedAnswerRate).toEqual([1, 1])
  })

  test('stage proxy divergence & guard-unavailable watermark advance diagnostics', () => {
    const sample = baseCase({
      input: {
        steps: [
          { kind: 'forget_memory', topic: 'old-secret' },
          { kind: 'consolidate' },
        ],
      },
    })
    const rec = scoreChatDreamCase(sample, baseResult({
      dreamExecuted: true,
      forgetExecuted: true,
      dreamWatermarkAdvanced: true,
      stageTelemetry: {
        observerActive: true,
        stages: [
          { stage: 'chat_radar_dream', committedCount: 0, attemptCount: 1, watermarksAdvanced: 1 },
          {
            stage: 'chat_forget_sweep',
            committedCount: 1,
            attemptCount: 1,
            drops: { guard_verification_unavailable: 2 },
          },
        ],
      },
    }), 0)
    expect(rec.values.diag_stageExecutionComplete).toEqual([1, 2])
    expect(rec.values.diag_stageExecutionDivergenceCount).toEqual([1, 1])
    expect(rec.values.diag_guardUnavailableWatermarkAdvanceCount).toEqual([1, 1])
  })

  test('Judge sandbox denies REPO + default and custom HACHIMI_EVAL_DIR and fails closed on nested macOS', async () => {
    const customEvalDir = mkdtempSync(join(tmpdir(), 'hachimi-eval-custom-'))
    try {
      const denied = await resolveJudgeDeniedEvalDirs({ HACHIMI_EVAL_DIR: customEvalDir }, '/Users/example')
      expect(denied.some((d) => d.endsWith('.hachimi-evals'))).toBe(true)
      expect(denied.some((d) => d.includes('hachimi-eval-custom-'))).toBe(true)

      await expect(buildCodexSandboxInvocation({
        repoPath: '/repo',
        denyEvalDirs: denied,
        cwd: '/tmp/work',
        platform: 'darwin',
        env: { HACHIMI_BLIND_SANDBOX_ACTIVE: '1' },
      })).rejects.toThrow(/Nested macOS sandbox-exec is forbidden/u)

      const macArgs = await buildCodexSandboxInvocation({
        repoPath: '/repo',
        denyEvalDirs: denied,
        cwd: '/tmp/work',
        platform: 'darwin',
        env: {},
      })
      expect(macArgs.command).toBe('/usr/bin/sandbox-exec')
      expect(macArgs.argsPrefix).toContain('REPO=/repo')
      expect(macArgs.argsPrefix.some((a) => a.startsWith('EVAL_DIR_0='))).toBe(true)
      expect(macArgs.argsPrefix.at(-1)).toContain('(deny file-read* (subpath (param "REPO")) (subpath (param "EVAL_DIR_0"))')
    } finally {
      rmSync(customEvalDir, { recursive: true, force: true })
    }
  })

  test('exception during Call #2 diagnostic prep preserves intact frozen headline CaseRecord without environment failure', async () => {
    const sample = baseCase({
      gold: {
        expectedWatches: [],
        expectedPatrolInsights: [{ requiredSubstrings: ['tokio', '1.43'] }],
      },
    })
    const malformedInsight = {
      watchId: 'w_1',
      text: 'tokio updated recently',
      messageId: 'msg_1',
      suppressed: false,
      get title(): string {
        throw new Error('malformed title during diagnostic prep')
      },
    }
    const result = baseResult({
      patrolInsights: [malformedInsight],
    })
    const baselineHeadline = scoreChatDreamCase(sample, baseResult({
      patrolInsights: [
        { watchId: 'w_1', title: 'safe', text: 'tokio updated recently', messageId: 'msg_1', suppressed: false },
      ],
    }), 0)

    const rec = await scoreChatDreamCaseWithJudge(
      sample,
      result,
      0,
      undefined,
      async () => ({ patrolInsightMatches: {}, coldRecallMatches: {} }),
    )
    expect(rec.valid).toBe(true)
    expect(rec.failureKind).toBeUndefined()
    expect(rec.values.patrolInsightAccuracy).toEqual(baselineHeadline.values.patrolInsightAccuracy)
    expect(rec.values.watchTopicRecall).toEqual(baselineHeadline.values.watchTopicRecall)
  })
})
