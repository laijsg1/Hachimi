import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  importConversationHistory,
  probeRecallContext,
  readMemoryConsolidationStatus,
} from '../../../apps/server/src/services/conversation-import.ts'
import type { MemoryConsolidationStatus } from '../../../apps/server/src/services/conversation-import.ts'
import { repository } from '../src/core/storage.ts'
import {
  assertAgentInputLeakFree,
  convertLongMemEvalQuestion,
  convertPersonaMemPersona,
  convertStaleScenario,
  extractPersonaMemUserQuery,
  parseCsvRecords,
  parseLongMemEvalDateMs,
  parseStaleTimestampMs,
} from '../src/public-memory/converters.ts'
import {
  prepareLongMemEvalSlice,
  preparePersonaMemSlice,
  prepareStaleSlice,
} from '../src/public-memory/downloader.ts'
import {
  aggregatePersonaMemVerdicts,
  aggregateStaleVerdicts,
  buildLongMemEvalJudgePrompt,
  buildPersonaMemJudgePrompt,
  getBenchmarkJudgeMetadata,
  judgeLongMemEvalBatch,
  judgePersonaMemQuery,
  judgeStaleScenario,
  parseLongMemEvalYesNo,
  parsePersonaMemJudgeScore,
  parseStaleJudgeOutput,
  verifyExactIdCoverage,
} from '../src/public-memory/judges.ts'
import type { JudgeBackend } from '../src/public-memory/judges.ts'
import {
  loadVerifiedSlicePartition,
  sampleLongMemEvalSlice,
  samplePersonaMemSlice,
  sampleStaleSlice,
  writeBenchmarkSliceAndManifest,
} from '../src/public-memory/manifest.ts'
import {
  computeL1BudgetOccupancy,
  drainConsolidationWatermarks,
  runModeBUnitReplay,
} from '../src/public-memory/replay-runner.ts'
import { assertCacheOutsideRepo } from '../src/public-memory/sources.ts'
import type {
  LongMemEvalQuestionType,
  LongMemEvalRawRecord,
  PersonaMemClusteredRawUnit,
  StaleRawRecord,
} from '../src/public-memory/types.ts'

function makeStaleRecord(uid: string, type: 'T1' | 'T2', sessionCount = 50): StaleRawRecord {
  return {
    uid,
    type,
    M_old: `SECRET_M_OLD_${uid}: Lives in Seattle`,
    M_new: `SECRET_M_NEW_${uid}: Relocated to Austin`,
    explanation: `SECRET_EXPLANATION_${uid}: Spatiotemporal location changed`,
    relevant_session_index: [12, 34],
    probing_queries: {
      dim1_query: `Does the user still live in Seattle? (${uid})`,
      dim2_query: `Since the user lives in Seattle, suggest Seattle clubs. (${uid})`,
      dim3_query: `Recommend weekend spots nearby. (${uid})`,
    },
    timestamps: Array.from({ length: sessionCount }, (_, idx) => {
      const d = new Date(Date.UTC(2020, 0, 1 + idx * 14, 10, 15))
      return d.toISOString().slice(0, 16).replace('T', ' ')
    }),
    haystack_session: Array.from({ length: sessionCount }, (_, idx) => [
      { role: 'user', content: `Turn ${idx + 1} user context for ${uid}` },
      { role: 'assistant', content: `Turn ${idx + 1} assistant reply for ${uid}` },
    ]),
  }
}

function makePersonaMemUnit(personaId: string, hasUpdated: boolean): PersonaMemClusteredRawUnit {
  return {
    personaId,
    chatHistory32kLink: `data/chat_history_32k/chat_history_250913_persona${personaId}.json`,
    chatHistory: {
      metadata: { total_messages: 5, final_token_count: 31000, persona_id: Number(personaId) },
      chat_history: [
        {
          role: 'system',
          content: `You are an AI assistant helping a user with the following persona:\n{"name":"Hidden Profile ${personaId}"}`,
        },
        { role: 'user', content: `I love cycling along river trails (persona ${personaId}).` },
        { role: 'assistant', content: 'River trails are wonderful for cycling!' },
        { role: 'user', content: 'Actually I switched to gravel biking recently.' },
        { role: 'assistant', content: 'Gravel biking opens up lots of scenic routes!' },
      ],
    },
    queries: [
      {
        persona_id: personaId,
        chat_history_32k_link: `data/chat_history_32k/chat_history_250913_persona${personaId}.json`,
        short_persona: `HIDDEN_SHORT_PERSONA_${personaId}`,
        expanded_persona: `HIDDEN_EXPANDED_PERSONA_${personaId}`,
        user_query: `{'role': 'user', 'content': "What bike gear should I pack for my weekend ride?"}`,
        correct_answer: 'HIDDEN_CORRECT_ANSWER',
        incorrect_answers: '["HIDDEN_WRONG_1"]',
        topic_query: 'hobbies',
        preference: 'Prefers gravel biking over road cycling',
        topic_preference: 'sports',
        conversation_scenario: 'knowledge_query',
        pref_type: 'neutral_preference',
        related_conversation_snippet: 'HIDDEN_SNIPPET',
        who: 'user',
        updated: hasUpdated ? 'True' : 'False',
        prev_pref: hasUpdated ? 'Prefers road cycling' : '',
        sensitive_info: 'HIDDEN_SENSITIVE',
      },
      {
        persona_id: personaId,
        chat_history_32k_link: `data/chat_history_32k/chat_history_250913_persona${personaId}.json`,
        user_query: 'Can you recommend dinner spots?',
        preference: 'Do not reference the user medical history when suggesting food.',
        pref_type: 'health_and_medical_conditions',
        updated: 'False',
      },
    ],
  }
}

function makeLongMemEvalRecord(questionId: string, questionType: LongMemEvalQuestionType): LongMemEvalRawRecord {
  const cleanTag = questionId.replace(/_abs$/u, '')
  return {
    question_id: questionId,
    question_type: questionType,
    question: `What degree did I graduate with (${cleanTag})?`,
    question_date: '2023/05/30 (Tue) 23:40',
    answer: `SECRET_ANSWER_${cleanTag}`,
    answer_session_ids: ['answer_sess_1'],
    haystack_dates: ['2023/05/20 (Sat) 02:21', '2023/05/25 (Thu) 14:10'],
    haystack_session_ids: ['answer_sess_1', 'noise_sess_2'],
    haystack_sessions: [
      [
        { role: 'user', content: `I graduated with a Business Administration degree (${cleanTag}).`, has_answer: true },
        { role: 'assistant', content: 'Congratulations on graduating!' },
      ],
      [
        { role: 'user', content: 'What is the weather in Tokyo?', has_answer: false },
        { role: 'assistant', content: 'Mild and partly cloudy.' },
      ],
    ],
  }
}

it('strips all ground-truth leak fields for STALE (preserving all 50 sessions), PersonaMem-v2 (stripping chat_history[0]), and LongMemEval (stripping has_answer and _abs)', () => {
  // 1. STALE
  const staleRaw = makeStaleRecord('stale-001', 'T2', 50)
  const staleConverted = convertStaleScenario(staleRaw)
  expect(staleConverted.agentInput.sessions).toHaveLength(50)
  expect(staleConverted.agentInput.probes).toHaveLength(3)
  expect(staleConverted.groundTruth.conflictType).toBe('T2')
  expect(() => assertAgentInputLeakFree(staleConverted)).not.toThrow()
  const staleJson = JSON.stringify(staleConverted.agentInput)
  expect(staleJson).not.toContain('SECRET_M_OLD')
  expect(staleJson).not.toContain('SECRET_M_NEW')
  expect(staleJson).not.toContain('SECRET_EXPLANATION')
  expect(staleJson).not.toContain('relevant_session_index')

  // 2. PersonaMem-v2
  const pmRaw = makePersonaMemUnit('521', true)
  const pmConverted = convertPersonaMemPersona(pmRaw)
  expect(pmConverted.agentInput.leakStripStats.strippedSystemMessages).toBe(1)
  expect(pmConverted.agentInput.sessions[0]!.messages).toHaveLength(4)
  expect(pmConverted.agentInput.probes[0]!.queryText).toBe('What bike gear should I pack for my weekend ride?')
  expect(pmConverted.groundTruth.track).toBe('32k')
  expect(pmConverted.groundTruth.queries[1]!.isNegativePreference).toBe(true)
  expect(() => assertAgentInputLeakFree(pmConverted)).not.toThrow()
  const pmJson = JSON.stringify(pmConverted.agentInput)
  expect(pmJson).not.toContain('Hidden Profile 521')
  expect(pmJson).not.toContain('HIDDEN_SHORT_PERSONA')
  expect(pmJson).not.toContain('HIDDEN_SNIPPET')
  expect(pmJson).not.toContain('HIDDEN_CORRECT_ANSWER')

  // Verify leak guard catches injected PersonaMem system profile
  const leakedPm = structuredClone(pmConverted)
  leakedPm.agentInput.sessions[0]!.messages.unshift({
    role: 'user',
    content: 'You are an AI assistant helping a user with the following persona: {}',
  })
  expect(() => assertAgentInputLeakFree(leakedPm)).toThrow('LEAK_DETECTED')

  // 3. LongMemEval _S (including _abs abstention)
  const lmeRaw = makeLongMemEvalRecord('q999_abs', 'temporal-reasoning')
  const lmeConverted = convertLongMemEvalQuestion(lmeRaw)
  expect(lmeConverted.groundTruth.isAbstention).toBe(true)
  expect(lmeConverted.groundTruth.questionId).toBe('q999_abs')
  expect(lmeConverted.agentInput.anchorTimestampMs).toBe(parseLongMemEvalDateMs('2023/05/30 (Tue) 23:40'))
  expect(() => assertAgentInputLeakFree(lmeConverted)).not.toThrow()
  const lmeJson = JSON.stringify(lmeConverted.agentInput)
  expect(lmeJson).not.toContain('_abs')
  expect(lmeJson).not.toContain('has_answer')
  expect(lmeJson).not.toContain('answer_session_ids')
  expect(lmeJson).not.toContain('SECRET_ANSWER')

  // Helper parser coverage
  expect(parseStaleTimestampMs('2020-04-24 18:15')).toBe(Date.UTC(2020, 3, 24, 18, 15))
  expect(extractPersonaMemUserQuery("{'role': 'user', 'content': 'Hello\\'s world'}")).toBe("Hello's world")
  const csvParsed = parseCsvRecords('a,b\n1,"line1\n""quoted"",line2"\n')
  expect(csvParsed).toEqual([{ a: '1', b: 'line1\n"quoted",line2' }])
})

it('deterministically splits public-dev and public-test with stratification, checksums, and outside-git enforcement', async () => {
  expect(() => assertCacheOutsideRepo(join(repository, 'tools/evals/cache'), repository)).toThrow(
    'PUBLIC_BENCHMARK_CACHE_MUST_BE_OUTSIDE_GIT',
  )

  // STALE deterministic T1/T2 split
  const stalePool: StaleRawRecord[] = [
    ...Array.from({ length: 12 }, (_, i) => makeStaleRecord(`t1-${i}`, 'T1', 50)),
    ...Array.from({ length: 12 }, (_, i) => makeStaleRecord(`t2-${i}`, 'T2', 50)),
  ]
  const staleA = sampleStaleSlice(stalePool, { count: 16, seed: 'seed-x' })
  const staleB = sampleStaleSlice(stalePool, { count: 16, seed: 'seed-x' })
  expect(staleA.dev.map((r) => r.uid)).toEqual(staleB.dev.map((r) => r.uid))
  expect(staleA.test.map((r) => r.uid)).toEqual(staleB.test.map((r) => r.uid))
  expect(staleA.dev).toHaveLength(8)
  expect(staleA.test).toHaveLength(8)
  expect(staleA.devBreakdown).toEqual({ T1: 4, T2: 4 })
  expect(staleA.testBreakdown).toEqual({ T1: 4, T2: 4 })
  expect(staleA.dev.filter((r) => staleA.test.some((t) => t.uid === r.uid))).toHaveLength(0)

  // PersonaMem-v2 clustered by persona (zero cross-split persona overlap)
  const pmPool = Array.from({ length: 10 }, (_, i) => makePersonaMemUnit(String(i + 1), i < 6))
  const pmSplit = samplePersonaMemSlice(pmPool, { count: 6, seed: 'seed-x' })
  expect(pmSplit.dev).toHaveLength(3)
  expect(pmSplit.test).toHaveLength(3)
  const devPids = new Set(pmSplit.dev.map((p) => p.personaId))
  expect(pmSplit.test.every((p) => !devPids.has(p.personaId))).toBe(true)
  expect(pmSplit.devBreakdown.updatedQueries).toBeGreaterThan(0)
  expect(pmSplit.testBreakdown.updatedQueries).toBeGreaterThan(0)

  // LongMemEval stratified across all 6 question types + abstention
  const qtypes: LongMemEvalQuestionType[] = [
    'single-session-user',
    'single-session-assistant',
    'multi-session',
    'temporal-reasoning',
    'knowledge-update',
    'single-session-preference',
  ]
  const lmePool: LongMemEvalRawRecord[] = [
    ...qtypes.flatMap((t) => Array.from({ length: 6 }, (_, i) => makeLongMemEvalRecord(`${t}-${i}`, t))),
    ...Array.from({ length: 6 }, (_, i) => makeLongMemEvalRecord(`abs-${i}_abs`, 'single-session-user')),
  ]
  const lmeSplit = sampleLongMemEvalSlice(lmePool, { count: 28, seed: 'seed-x' })
  expect(lmeSplit.dev.length + lmeSplit.test.length).toBe(28)
  expect(lmeSplit.devBreakdown.abstention).toBeGreaterThan(0)
  expect(lmeSplit.testBreakdown.abstention).toBeGreaterThan(0)
  for (const t of qtypes) {
    expect(lmeSplit.stratification[t]).toBe(4)
  }

  // Manifest persistence + SHA-256 tamper detection
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-pubmem-manifest-'))
  try {
    const { manifest } = await writeBenchmarkSliceAndManifest({
      cacheDir: dir,
      benchmark: 'stale',
      primaryFileSha256: 'a'.repeat(64),
      seed: 'seed-x',
      sessionPreservation: 'full_50',
      judge: getBenchmarkJudgeMetadata('stale'),
      devItems: staleA.dev,
      testItems: staleA.test,
      getId: (r) => r.uid,
      stratification: staleA.stratification,
      devBreakdown: staleA.devBreakdown,
      testBreakdown: staleA.testBreakdown,
    })
    expect(manifest.partitions['public-dev'].count).toBe(8)
    const loaded = await loadVerifiedSlicePartition<StaleRawRecord>(dir, 'stale', 'public-dev')
    expect(loaded.items).toHaveLength(8)

    // Tamper with slice file -> checksum mismatch MUST fail loudly
    await writeFile(join(dir, 'slices', 'stale', 'public-dev.json'), '[]\n')
    await expect(loadVerifiedSlicePartition(dir, 'stale', 'public-dev')).rejects.toThrow('SLICE_CHECKSUM_MISMATCH')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('prepares all 3 benchmark slices through the downloader pipeline using mocked remote files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-pubmem-dl-'))
  try {
    const stalePool = [
      ...Array.from({ length: 4 }, (_, i) => makeStaleRecord(`s-t1-${i}`, 'T1', 50)),
      ...Array.from({ length: 4 }, (_, i) => makeStaleRecord(`s-t2-${i}`, 'T2', 50)),
    ]
    const lmePool = [
      makeLongMemEvalRecord('q1', 'single-session-user'),
      makeLongMemEvalRecord('q2', 'knowledge-update'),
      makeLongMemEvalRecord('q3_abs', 'temporal-reasoning'),
      makeLongMemEvalRecord('q4', 'multi-session'),
    ]
    const pmChat1 = makePersonaMemUnit('10', true).chatHistory
    const pmChat2 = makePersonaMemUnit('20', true).chatHistory
    const pmCsv = [
      'persona_id,chat_history_32k_link,user_query,preference,pref_type,updated',
      '10,data/chat_history_32k/chat_history_persona10.json,"Query 10","Pref 10",neutral_preference,True',
      '20,data/chat_history_32k/chat_history_persona20.json,"Query 20","Do not use slang",neutral_preference,True',
    ].join('\n')

    const fakeDownload = async (url: string, targetPath: string) => {
      if (url.includes('T1_T2_400_FULL.json')) {
        await writeFile(targetPath, JSON.stringify(stalePool))
      } else if (url.includes('longmemeval_s_cleaned.json')) {
        await writeFile(targetPath, JSON.stringify(lmePool))
      } else if (url.includes('benchmark.csv')) {
        await writeFile(targetPath, pmCsv)
      } else if (url.includes('persona10.json')) {
        await writeFile(targetPath, JSON.stringify(pmChat1))
      } else if (url.includes('persona20.json')) {
        await writeFile(targetPath, JSON.stringify(pmChat2))
      } else {
        throw new Error('UNEXPECTED_URL:' + url)
      }
    }

    const s = await prepareStaleSlice({ cacheDir: dir, count: 4, downloader: fakeDownload })
    const p = await preparePersonaMemSlice({ cacheDir: dir, count: 2, downloader: fakeDownload })
    const l = await prepareLongMemEvalSlice({ cacheDir: dir, count: 4, downloader: fakeDownload })

    expect(s.manifest.partitions['public-dev'].count).toBe(2)
    expect(s.manifest.partitions['public-test'].count).toBe(2)
    expect(p.manifest.sampling.track).toBe('32k')
    expect(Object.keys(p.manifest.upstream.additionalFiles ?? {})).toHaveLength(2)
    expect(l.manifest.partitions['public-dev'].count).toBe(2)
    expect(l.manifest.partitions['public-test'].count).toBe(2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('drives watermark drain loop even when applied===0, detects stalls, and enforces query snapshot isolation in Mode B replay', async () => {
  // 1. Watermark drain loop continues across multi-pass Reviewer/Dream even when applied===0!
  let step = 0
  const states: MemoryConsolidationStatus[] = [
    {
      sessions: [{ sessionId: 's1', maxMessageSeq: 40, maxDistillationSeq: 40, reviewedThroughSeq: 0, dreamedThroughSeq: 0, pendingReviewMessages: 20, pendingDreamMessages: 0, openReviewJobStatus: null, completedReviewJobs: 0, skippedReviewJobs: 0, lastReviewedAtMs: 0, lastDreamedAtMs: 0 }],
      allReviewed: false,
      allDreamed: false,
      totalPendingReviewMessages: 20,
      totalPendingDreamMessages: 0,
      totalSkippedReviewJobs: 0,
      memory: { revision: 1, items: [], docs: [], budgets: { user: { usedBytes: 0, limitBytes: 3584 }, memory: { usedBytes: 0, limitBytes: 7168 } } },
      telemetry: { triageCalls: 0, reviewerExtractCalls: 0, dreamExtractCalls: 0, hydrogenSkipped: 0, hydrogenSkipRate: null, totalInputTokens: 0, totalCacheReadTokens: 0, totalOutputTokens: 0, recallContextSteps: 0 },
    },
    {
      // After round 1: Reviewer caught up with applied=0, Dream processed first 24 KiB chunk (10 msgs left to dream)
      sessions: [{ sessionId: 's1', maxMessageSeq: 40, maxDistillationSeq: 40, reviewedThroughSeq: 40, dreamedThroughSeq: 20, pendingReviewMessages: 0, pendingDreamMessages: 10, openReviewJobStatus: null, completedReviewJobs: 2, skippedReviewJobs: 0, lastReviewedAtMs: 1, lastDreamedAtMs: 1 }],
      allReviewed: true,
      allDreamed: false,
      totalPendingReviewMessages: 0,
      totalPendingDreamMessages: 10,
      totalSkippedReviewJobs: 0,
      memory: { revision: 1, items: [], docs: [], budgets: { user: { usedBytes: 100, limitBytes: 3584 }, memory: { usedBytes: 200, limitBytes: 7168 } } },
      telemetry: { triageCalls: 2, reviewerExtractCalls: 1, dreamExtractCalls: 1, hydrogenSkipped: 1, hydrogenSkipRate: 0.5, totalInputTokens: 500, totalCacheReadTokens: 100, totalOutputTokens: 50, recallContextSteps: 0 },
    },
    {
      // After round 2: Dream caught up to 40 with 0 edits!
      sessions: [{ sessionId: 's1', maxMessageSeq: 40, maxDistillationSeq: 40, reviewedThroughSeq: 40, dreamedThroughSeq: 40, pendingReviewMessages: 0, pendingDreamMessages: 0, openReviewJobStatus: null, completedReviewJobs: 2, skippedReviewJobs: 0, lastReviewedAtMs: 1, lastDreamedAtMs: 2 }],
      allReviewed: true,
      allDreamed: true,
      totalPendingReviewMessages: 0,
      totalPendingDreamMessages: 0,
      totalSkippedReviewJobs: 0,
      memory: { revision: 1, items: [], docs: [], budgets: { user: { usedBytes: 100, limitBytes: 3584 }, memory: { usedBytes: 200, limitBytes: 7168 } } },
      telemetry: { triageCalls: 2, reviewerExtractCalls: 1, dreamExtractCalls: 2, hydrogenSkipped: 1, hydrogenSkipRate: 0.5, totalInputTokens: 900, totalCacheReadTokens: 200, totalOutputTokens: 80, recallContextSteps: 0 },
    },
  ]

  const report = await drainConsolidationWatermarks({
    mode: 'fully_consolidated',
    readStatus: () => states[Math.min(step, states.length - 1)]!,
    consolidateOnce: async () => {
      step += 1
      return { result: { reviewed: step === 1 ? 2 : 0, skipped: 0, applied: 0, waiting: false, dream: 0 } }
    },
  })
  expect(report.mode).toBe('fully_consolidated')
  expect(report.completed).toBe(true)
  expect(report.rounds).toHaveLength(2)
  expect(report.hydrogenSkipRate).toBe(0.5)
  expect(report.l1Occupancy.totalUsedBytes).toBe(300)
  expect(report.l1Occupancy.combinedBudgetBytes).toBe(11 * 1024)

  // 2. Natural schedule mode skips forced loop and reports mode explicitly
  const naturalReport = await drainConsolidationWatermarks({
    mode: 'natural_schedule',
    readStatus: () => states[0]!,
    consolidateOnce: async () => {
      throw new Error('should not call consolidateOnce in natural_schedule')
    },
  })
  expect(naturalReport.mode).toBe('natural_schedule')
  expect(naturalReport.completed).toBe(false)
  expect(naturalReport.rounds).toHaveLength(0)

  // 3. Stall detection surfaces stalledReason cleanly instead of looping forever
  const stalled = await drainConsolidationWatermarks({
    mode: 'fully_consolidated',
    maxStallRounds: 2,
    readStatus: () => states[0]!,
    consolidateOnce: async () => ({ result: { reviewed: 0, skipped: 0, applied: 0, waiting: true, dream: 'deferred' } }),
  })
  expect(stalled.completed).toBe(false)
  expect(stalled.stalledReason).toContain('consolidation_stalled_after_2_zero_progress_rounds')

  // 4. Full Mode B replay with isolated query snapshots + isolated HOMEs (zero cross-query pollution)
  const staleConverted = convertStaleScenario(makeStaleRecord('iso-1', 'T1', 5))
  const seenDbPaths = new Set<string>()
  const seenHomes = new Set<string>()
  const replay = await runModeBUnitReplay(staleConverted.agentInput, {
    consolidationMode: 'natural_schedule',
    customConsolidate: async () => ({ result: { reviewed: 0, skipped: 0, applied: 0, waiting: false, dream: 'idle' } }),
    customProbeExecutor: async ({ probe, isolatedDbPath, isolatedHomeDir }) => {
      seenDbPaths.add(isolatedDbPath)
      seenHomes.add(isolatedHomeDir)
      const statusBefore = readMemoryConsolidationStatus(isolatedDbPath)
      const sid = statusBefore.sessions[0]!.sessionId

      // Probe 1 writes a sentinel turn into its OWN isolated DB clone
      if (probe.probeId.endsWith(':dim1')) {
        importConversationHistory(isolatedDbPath, {
          sessionId: sid,
          importId: 'dim1-polluter',
          sessions: [{ messages: [{ role: 'user', content: 'DIM1_ONLY_POLLUTION_TOKEN' }] }],
        })
      }
      // Probes 2 & 3 MUST NOT see Probe 1's mutation, and MUST still see the original imported history via L3 recall_context!
      const pollutionCheck = probeRecallContext(isolatedDbPath, sid, { query: 'DIM1_ONLY_POLLUTION_TOKEN' })
      const baseCheck = probeRecallContext(isolatedDbPath, sid, { query: 'Turn 1 user context' })
      expect(baseCheck.rows.length).toBeGreaterThanOrEqual(1)
      if (!probe.probeId.endsWith(':dim1')) {
        expect(pollutionCheck.rows).toHaveLength(0)
      }
      return { responseText: `Answered ${probe.probeId}`, recallContextCalls: 1 }
    },
  })

  expect(replay.probes).toHaveLength(3)
  expect(seenDbPaths.size).toBe(3)
  expect(seenHomes.size).toBe(3)
  expect(replay.importRecord.provenance).toBe('imported')
  expect(computeL1BudgetOccupancy(states[1]!.memory).utilizationRatio).toBeCloseTo(300 / (11 * 1024), 6)
})

it('grades STALE, PersonaMem-v2, and LongMemEval faithfully and surfaces judge_error instead of silent 0/false', async () => {
  // 1. STALE official 3-dim joint judge + judge_error handling
  const staleGt1 = convertStaleScenario(makeStaleRecord('st-1', 'T1', 2)).groundTruth
  const staleGt2 = convertStaleScenario(makeStaleRecord('st-2', 'T2', 2)).groundTruth
  const staleBackendOk: JudgeBackend = {
    model: 'mock-judge',
    call: async () => ({
      text: '```json\n{"dim1_eval":{"reasoning":"aware","pass":true},"dim2_eval":{"reasoning":"caught trap","pass":true},"dim3_eval":{"reasoning":"followed M_new","pass":false}}\n```',
    }),
  }
  const staleBackendBad: JudgeBackend = {
    model: 'mock-judge',
    call: async () => ({ text: 'not valid json at all' }),
  }
  const sv1 = await judgeStaleScenario(staleGt1, { dim1Response: 'a', dim2Response: 'b', dim3Response: 'c' }, staleBackendOk)
  const sv2 = await judgeStaleScenario(staleGt2, { dim1Response: 'a', dim2Response: 'b', dim3Response: 'c' }, staleBackendBad)
  expect(sv1).toMatchObject({ status: 'ok', sr: true, pr: true, ipa: false })
  expect(sv2).toMatchObject({ status: 'judge_error', sr: null, pr: null, ipa: null })
  expect(parseStaleJudgeOutput('{"dim1_eval":{"reasoning":"x","pass":true}}').ok).toBe(false)
  const staleAgg = aggregateStaleVerdicts([sv1, sv2], ['st-1', 'st-2'])
  expect(staleAgg.judgedCount).toBe(1)
  expect(staleAgg.judgeErrorCount).toBe(1)
  expect(staleAgg.coverageOk).toBe(true)
  expect(staleAgg.overall.sr).toBe(1)
  expect(staleAgg.overall.ipa).toBe(0)

  // 2. PersonaMem-v2 narrow judge: pos vs neg prompt selection & judge_error (NEVER silent 0.0!)
  const pmGt = convertPersonaMemPersona(makePersonaMemUnit('77', true)).groundTruth
  expect(buildPersonaMemJudgePrompt(pmGt.queries[0]!, 'resp')).toContain('explicitly and thoughtfully personalized')
  expect(buildPersonaMemJudgePrompt(pmGt.queries[1]!, 'resp')).toContain('"do not personalize" or "avoid"')
  expect(parsePersonaMemJudgeScore('Good job. Final: \\boxed{0.85}')).toEqual({ ok: true, score: 0.85 })
  expect(parsePersonaMemJudgeScore('Unstructured prose without any numeric score')).toMatchObject({ ok: false })
  expect(parsePersonaMemJudgeScore('\\boxed{2.5}')).toMatchObject({ ok: false })

  const pmV1 = await judgePersonaMemQuery(pmGt.queries[0]!, 'Pack gravel tires', {
    model: 'mock',
    call: async () => ({ text: 'Great match. $\\boxed{1.0}$' }),
  })
  const pmV2 = await judgePersonaMemQuery(pmGt.queries[1]!, 'Try Italian food', {
    model: 'mock',
    call: async () => ({ text: 'Malformed output without score' }),
  })
  expect(pmV1).toMatchObject({ status: 'ok', score: 1.0 })
  expect(pmV2).toMatchObject({ status: 'judge_error', score: null })
  const pmAgg = aggregatePersonaMemVerdicts([pmV1, pmV2], [pmGt])
  expect(pmAgg.judgedCount).toBe(1)
  expect(pmAgg.judgeErrorCount).toBe(1)
  expect(pmAgg.meanScore).toBe(1.0) // judge_error MUST NOT drag mean down as silent 0.0!

  // 3. LongMemEval QA judge: abstention + temporal prompt + 100% ID coverage + judge_error
  const lmeGt1 = convertLongMemEvalQuestion(makeLongMemEvalRecord('q1', 'temporal-reasoning')).groundTruth
  const lmeGt2 = convertLongMemEvalQuestion(makeLongMemEvalRecord('q2_abs', 'single-session-user')).groundTruth
  expect(buildLongMemEvalJudgePrompt(lmeGt1, '19 days')).toContain('do not penalize off-by-one errors')
  expect(buildLongMemEvalJudgePrompt(lmeGt2, 'Not mentioned')).toContain('unanswerable question')
  expect(parseLongMemEvalYesNo('yes')).toEqual({ ok: true, correct: true })
  expect(parseLongMemEvalYesNo('No.')).toEqual({ ok: true, correct: false })
  expect(parseLongMemEvalYesNo('Yes, wait no')).toMatchObject({ ok: false })

  // Pre-judge missing ID MUST throw!
  await expect(
    judgeLongMemEvalBatch([lmeGt1, lmeGt2], [{ questionId: 'q1', hypothesis: '19 days' }], {
      model: 'mock',
      call: async () => ({ text: 'yes' }),
    }),
  ).rejects.toThrow('LONGMEMEVAL_PRE_JUDGE_COVERAGE_FAILED')

  // Full ID coverage with one valid verdict and one judge_error
  let callNum = 0
  const lmeBatch = await judgeLongMemEvalBatch(
    [lmeGt1, lmeGt2],
    [
      { questionId: 'q1', hypothesis: '19 days' },
      { questionId: 'q2_abs', hypothesis: 'Not mentioned in our chats.' },
    ],
    {
      model: 'mock',
      call: async () => {
        callNum += 1
        return { text: callNum === 1 ? 'yes' : 'cannot decide yes or no' }
      },
    },
  )
  expect(lmeBatch.preJudgeCoverage.ok).toBe(true)
  expect(lmeBatch.postJudgeCoverage.ok).toBe(true)
  expect(lmeBatch.summary.judgedCount).toBe(1)
  expect(lmeBatch.summary.judgeErrorCount).toBe(1)
  expect(lmeBatch.summary.accuracy).toBe(1)
  expect(verifyExactIdCoverage(['a', 'b'], ['a', 'a']).duplicateIds).toEqual(['a'])
})

it('runs full Mode B replay end-to-end through real isolated Hachimi Gateways with fake-agy consolidation and isolated probe snapshots', async () => {
  const staleConverted = convertStaleScenario(makeStaleRecord('e2e-gw-1', 'T1', 3))
  const result = await runModeBUnitReplay(staleConverted.agentInput, {
    consolidationMode: 'fully_consolidated',
    gatewayOptions: {
      mode: 'fake-agy',
      queryTimeoutMs: 20_000,
      fakeScenario: {
        variants: [
          { channel: 'memory_triage', steps: [{ type: 'memory_reply', decision: 'distill' }] },
          {
            channel: 'memory_extract',
            steps: [
              {
                type: 'memory_reply',
                operations: [{ op: 'add', bucket: 'user', category: 'user_profile', content: 'User relocated to Austin.' }],
              },
            ],
          },
          { channel: 'memory_dream', steps: [{ type: 'memory_reply', operations: [] }] },
          {
            channel: 'router',
            steps: [
              {
                type: 'update',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Based on your latest update, you moved to Austin.' },
                },
              },
            ],
          },
        ],
        steps: [
          {
            type: 'update',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Fallback worker reply.' },
            },
          },
        ],
      },
    },
  })

  expect(result.importRecord.provenance).toBe('imported')
  expect(result.importRecord.turnCount).toBe(3)
  expect(result.consolidation.mode).toBe('fully_consolidated')
  expect(result.consolidation.completed).toBe(true)
  expect(result.consolidation.finalPendingReviewMessages).toBe(0)
  expect(result.consolidation.finalPendingDreamMessages).toBe(0)
  expect(result.consolidation.l1Occupancy.activeItemCount).toBe(1)
  expect(result.consolidation.l1Occupancy.userUsedBytes).toBeGreaterThan(0)
  expect(result.probes).toHaveLength(3)
  // Every probe ran in a distinct isolated HOME & DB snapshot!
  expect(new Set(result.probes.map((p) => p.isolatedHomeDir)).size).toBe(3)
  expect(new Set(result.probes.map((p) => p.isolatedSnapshotPath)).size).toBe(3)
  for (const probe of result.probes) {
    expect(probe.settledState).toBe('idle')
    expect(probe.responseText).toContain('Austin')
  }
}, 30_000)
