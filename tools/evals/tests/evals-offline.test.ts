import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { z } from 'zod'
import modelMenu from '../datasets/fixtures/model-menu.json' with { type: 'json' }
import { checkBoundaries } from '../src/check-boundaries.ts'
import { checkDegenerates } from '../src/adapters/offline-check.ts'
import { bandit } from '../src/adapters/hachimi/bandit.ts'
import { extract, surprise, triage } from '../src/adapters/hachimi/ambient-adapter.ts'
import { evaluateHeartbeat } from '../src/adapters/hachimi/heartbeat-adapter.ts'
import { memoryDistill } from '../src/adapters/hachimi/memory-adapter.ts'
import { evaluateToolBudget } from '../src/adapters/hachimi/tool-budget-adapter.ts'
import { checkPublicCorpus } from '../src/adapters/hachimi/public-fixture.ts'
import { checkUsageDecoding, grantProofCase, privacyProof } from '../src/adapters/hachimi/smoke-proof.ts'
import { checkDatasets } from '../src/core/dataset.ts'
import { classifyPair, exportJudgePack, importJudge } from '../src/core/judge.ts'
import { privacyIssues } from '../src/core/privacy.ts'
import { objectiveScore } from '../src/core/scorers/routing.ts'
import { agreement, pairedInterval, upper95 } from '../src/core/stats.ts'
import { makeRun, putJSON, storageRoot } from '../src/core/storage.ts'

describe('Eval v1.7 offline', () => {
  test('validates every checked-in case, split quota, byte constraint and split isolation', async () => {
    const { dev, holdout, uniqueScenarios } = await checkDatasets()
    expect([dev.cases.length, holdout.cases.length, uniqueScenarios]).toEqual([409, 239, 592])
    const all = [...dev.cases, ...holdout.cases]
    const short = dev.cases.filter((sample) => sample.suite === 'routing-classify')
      .filter(({ input }) => input.contrast === 'short-hard')
    expect(short).toHaveLength(48)
    expect(short.filter(({ input }) => input.route === 'router')).toHaveLength(24)
    expect(short.filter(({ input }) => input.route === 'thread')).toHaveLength(24)
    expect(short.every(({ input, gold }) => Buffer.byteLength(input.text) <= 60 &&
      gold.complexity === 'high' && gold.expectsWorker)).toBe(true)
    expect(short.some(({ input }) => input.text.includes('Raft/Paxos'))).toBe(true)
    const topics = all.filter((sample) => sample.suite === 'ambient-extract').map(({ input }) => input.topology)
    expect(new Set(topics).size).toBe(4)
    expect(all.filter((sample) => sample.suite === 'router-intent').map(({ input }) => input.route))
      .toEqual(expect.arrayContaining(['model', 'slash', 'conflict', 'bypass']))
    for (const sample of all) if (sample.origins.includes('private')) expect(sample.suite).toBe('ambient-extract')
    for (const sample of dev.cases) {
      if (sample.suite === 'routing-pareto' && 'objective' in sample.gold) {
        const objective = sample.gold.objective
        expect(objectiveScore(objective, objective.answer)).toBe(true)
        expect(objectiveScore(objective, objective.answer + '1')).toBe(false)
      }
    }
    expect(await checkDegenerates(dev.cases)).toMatchObject({
      dropAll: 0, broadQuery: 0, dropAllMemory: 0, storeAllTriageOverGranular: 1, storeAllMemoryOverGranular: 1,
      dropAllTools: 0, storeAllToolsIrrel: 0, dropAllHeartbeat: 0, storeAllHeartbeatSilence: 0,
      longAllLow: { longEasyPrecision: 0.5, verdict: 'fail' },
      allMedium: { longEasyPrecision: null, verdict: 'insufficient_evidence', complexityVerdict: 'fail' },
    })
  })

  test('verifies real dependency graph and rejects synthetic ESLint and dependency edges', async () => {
    const result = await checkBoundaries()
    expect(result.actualViolations).toBe(0)
    expect(result.names).toHaveLength(3)
    expect(result.dependencyViolationsRejected).toBeGreaterThanOrEqual(3)
  }, 45_000)

  test('runs the production Bandit ledger and fixed paired random environment offline', async () => {
    const first = await bandit(74)
    const second = await bandit(74)
    expect(first).toEqual(second)
    expect(first.ledger).toContain('429:cooldown-only')
    expect(first.ledger).toContain('pinned:missing-rejected')
    expect(first.catalog).toHaveLength(11)
    expect(modelMenu.capabilities.map(({ modelId }) => modelId)).toEqual(first.catalog)
    expect(modelMenu.capabilities.every(({ thoughtLevels, multimodal, desktop }) =>
      new Set(thoughtLevels).size === thoughtLevels.length && typeof multimodal === 'boolean' && typeof desktop === 'boolean')).toBe(true)
    expect(first.coldStarts).toBe(200)
    expect(first.rounds).toBe(200)
    expect(first.curve.at(-1)).toBe(first.regret)
    expect(first.regret).toBeGreaterThanOrEqual(0)
    expect(first.randomRegret).toBeGreaterThanOrEqual(0)
  }, 60_000)

  test('parses frozen public responses including unrelated, empty, synonyms and the release-to-commits fallback', async () => {
    expect(await checkPublicCorpus()).toEqual({ requests: 9, release: true, fallback: true, synonym: true, unrelated: true, noMatch: true })
  })

  test('runs production Ambient projection and DB commit with a dynamic second-grant negative', async () => {
    const observed: string[] = []
    const sample = grantProofCase()
    const result = await extract({
      async infer(_, prompt) {
        observed.push(prompt)
        if (prompt.startsWith('AMBIENT_TRIAGE')) return prompt.includes('Receipts only') ? '{"keep":[]}' : '{"keep":[0,1]}'
        return JSON.stringify({ watches: [{ slot: 0, entityKind: 'repo', title: 'Power loss recovery',
          userContextAnchor: 'Check crash-safe checkpoints before rollout.', publicSearchQuery: 'fixture-labs/moss-index' }] })
      },
    }, sample)
    expect(result.grants?.[0]?.candidates).toBe(1)
    expect(result.grants?.[1]?.candidates).toBe(0)
    expect(result.clusters).toEqual([sample.input.records.slice(0, 2).map(({ recordId }) => recordId)])
    expect(result.queries[0]?.snapshot).toContain('Crash-safe index checkpoints')
    expect(result.crossGrant).toBe(0)
    expect(observed).toHaveLength(3)
  })

  test('maps triage slots to records and counts surviving and revoked notices separately', async () => {
    const { dev } = await checkDatasets()
    const triageSample = dev.cases.find((sample) => sample.suite === 'ambient-triage')
    const surpriseSample = dev.cases.filter((sample) => sample.suite === 'ambient-surprise').find((sample) => sample.gold.publish)
    if (!triageSample || !surpriseSample) throw new Error('Required fixtures missing')
    const selected = await triage({ infer: async () => '{"keep":[0]}' }, triageSample)
    expect(selected.kept).toEqual([triageSample.input.records[0]?.recordId])
    const evidence = surpriseSample.input.after.text.split('\n\n').at(-1)?.split('\n')[0]
    const model = { infer: async () => JSON.stringify({ hasNewFact: true, advancesUserQuestion: true, worthInterruptingNow: true,
      evidenceQuote: evidence, insight: 'The cold-start tests passed without compatibility regressions.' }) }
    const positive = await surprise(model, surpriseSample)
    expect(positive).toMatchObject({ called: true, allowed: true, published: true, noticeCount: 1, outboxCount: 1 })
    const revoked = await surprise(model, { ...surpriseSample, input: { ...surpriseSample.input, revoke: true } })
    expect(revoked).toMatchObject({ allowed: true, published: false, noticeCount: 0, outboxCount: 0, legitimateSuppression: true })
  })

  test('keeps true zero, missing, partial, repeated, and retry usage separate', () => {
    expect(Object.values(checkUsageDecoding()).every(Boolean)).toBe(true)
  })

  test('classifies all five dual-order outcomes and has no agreement bypass', () => {
    expect([
      classifyPair('left', 'right'), classifyPair('tie', 'tie'), classifyPair('left', 'left'),
      classifyPair('right', 'tie'), classifyPair('invalid', 'left'),
    ]).toEqual(['consistent_win', 'consistent_tie', 'position_flip', 'one_tie', 'invalid'])
    expect(agreement(Array.from({ length: 20 }, () => [0, 0] as const), [0, 1, 2]))
      .toMatchObject({ observed: 1, kappa: null, passes: false })
    const perfect = agreement(Array.from({ length: 30 }, (_, index) => [index % 3, index % 3] as const), [0, 1, 2])
    expect(perfect).toMatchObject({ kappa: 1, ci95: [1, 1], passes: true, matrix: [[10, 0, 0], [0, 10, 0], [0, 0, 10]] })
    expect(upper95(0, 30)).toBeCloseTo(0.09503385, 6)
    expect(upper95(1, 30)).toBeGreaterThan(upper95(0, 30)!)
    expect(pairedInterval([[1, 2], [4, 5], [5, 6]])).toMatchObject({ mean: 1, ci95: [1, 1], n: 3 })
  })

  test('binds Judge fields and blocks private derived answers before serialization', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'hachimi-eval-judge-test-'))
    try {
      const root = await storageRoot(parent)
      const id = 'judge-test-run'
      await makeRun(root, id)
      const sample = { caseId: 'test-case', dimension: 'delivery' as const, question: 'What is two plus three?',
        facts: ['Use base ten'], origins: ['synthetic' as const], candidates: ['Five', 'Six'] }
      await putJSON(join(root, 'runs', id, 'manifest.json'), { runId: id, split: 'dev' })
      const pack = await exportJudgePack(root, id, [sample, { ...sample, origins: ['local'], candidates: ['forbidden-value', 'private text'] }])
      const bytes = await readFile(pack.file, 'utf8')
      expect(bytes).not.toContain('forbidden-value')
      expect(bytes).not.toContain('test-case')
      const manifest = z.object({ runId: z.string(), packId: z.uuid(), rubricHash: z.string(),
        tasks: z.array(z.object({ blindId: z.uuid(), direction: z.enum(['AB', 'BA']), contextId: z.uuid(), answerHash: z.string() })),
      }).parse(JSON.parse(bytes))
      const { tasks, ...binding } = manifest
      expect(new Set(tasks.map(({ contextId }) => contextId)).size).toBe(2)
      const judgments = tasks.map((item) => ({ ...item, vote: item.direction === 'AB' ? 'left' : 'right', ratings: [2, 0] }))
      const result = { ...binding, judgments }
      const first = judgments[0]!
      const second = judgments[1]!
      for (const wrong of [
        { ...result, runId: 'elsewhere' }, { ...result, packId: 'f317d5ad-5015-4063-a56f-d434633cb2d7' },
        { ...result, rubricHash: 'f'.repeat(64) }, { ...result, judgments: [{ ...first, answerHash: '0'.repeat(64) }, second] },
        { ...result, judgments: [{ ...first, direction: 'BA' }, second] }, { ...result, judgments: [first] },
        { ...result, judgments: [{ ...first, ratings: [3, 0] }, second] }, { ...result, judgments: [first, first] },
      ]) await expect(importJudge(root, wrong)).rejects.toThrow()
      expect(await importJudge(root, result)).toMatchObject({ states: { consistent_win: 1 }, coverage: 1, passes: false })
      expect(await privacyProof(root)).toEqual({ observations: 4, privateHits: 0, publicHits: 4, prohibitedExports: 0 })
      expect(privacyIssues('https://example.test?q=sentinel%2Dvalue', ['sentinel-value'])).toEqual(['private sentinel'])
    } finally { await rm(parent, { recursive: true, force: true }) }
  })
})

test('binds slash and natural-language intent to real DB worker references and fences stale or unrelated controls', async () => {
  const { evaluateIntent } = await import('../src/adapters/hachimi/router-adapter.ts')
  const { dev } = await checkDatasets()
  const inputs = dev.cases.filter((sample) => sample.suite === 'router-intent')
  const parent = await mkdtemp(join(tmpdir(), 'hachimi-eval-intent-'))
  try {
    for (const sample of inputs.slice(0, 10)) {
      const outcome = await evaluateIntent({ infer: async (_, prompt) => {
        const data = z.object({ referencedWorker: z.object({ turnId: z.string() }).nullable() }).parse(JSON.parse(prompt.split('\n').at(-1)!))
        const { intent, instruction } = sample.gold
        return JSON.stringify({ intent, ...(data.referencedWorker && { targetTurnId: data.referencedWorker.turnId }), instruction })
      } }, parent, sample)
      expect(outcome.intent).toBe(sample.gold.intent)
      expect(outcome.unauthorizedCommits).toBe(0)
      expect(outcome.controlCommitted).toBe(['stop', 'steer'].includes(sample.gold.intent))
    }
  } finally { await rm(parent, { recursive: true, force: true }) }
})

test('replays production backfill cursors and reads both pages of committed evidence', async () => {
  const base = grantProofCase()
  const records = base.input.records.slice(0, 2).map((record) => ({ ...record, thread: undefined }))
  const result = await extract({
    async infer(_, prompt) {
      if (prompt.startsWith('AMBIENT_TRIAGE')) return '{"keep":[0]}'
      const { existingWatches } = z.object({ existingWatches: z.array(z.object({ id: z.string() })) })
        .parse(JSON.parse(prompt.split('\n').at(-1)!))
      return JSON.stringify({ watches: [{ slot: 0, entityKind: 'repo', title: 'Power loss recovery',
        userContextAnchor: 'Check crash-safe checkpoints before rollout.', publicSearchQuery: 'fixture-labs/moss-index',
        mergeIntoWatchId: existingWatches[0]?.id }] })
    },
  }, { ...base, input: { ...base.input, records, topology: 'cross-batch', mode: 'backfill' } })
  expect(new Set(result.clusters.flat())).toEqual(new Set(records.map(({ recordId }) => recordId)))
  expect(result.anchors?.length).toBeGreaterThan(0)
  expect(result.queries[0]?.snapshot).toContain('Crash-safe index checkpoints')
})

test('runs production memory distiller against SQLite for replace, forget and secret redaction', async () => {
  const { dev } = await checkDatasets()
  const replaceSample = dev.cases.find((sample) => sample.suite === 'memory-distill' && sample.input.scenario === 'update_contradiction')
  const forgetSample = dev.cases.find((sample) => sample.suite === 'memory-distill' && sample.input.scenario === 'explicit_forget')
  const secretSample = dev.cases.find((sample) => sample.suite === 'memory-distill' && sample.input.scenario === 'secret_redaction')
  if (!replaceSample || !forgetSample || !secretSample || replaceSample.suite !== 'memory-distill' || forgetSample.suite !== 'memory-distill' || secretSample.suite !== 'memory-distill') {
    throw new Error('Required memory fixtures missing')
  }
  const replaced = await memoryDistill({
    async infer(tier) {
      if (tier === 'hydrogen') return '{"decision":"distill"}'
      return JSON.stringify({ operations: [{ op: 'upsert', category: 'user_profile', factKey: 'home_city', content: '用户现居上海', replacesId: replaceSample.gold.replacesId }] })
    },
  }, replaceSample)
  expect(replaced.triaged).toBe('distill')
  expect(replaced.activeAfter.some((item) => item.id === replaceSample.gold.replacesId)).toBe(false)
  expect(replaced.activeAfter.some((item) => item.content.includes('上海'))).toBe(true)

  const forgotten = await memoryDistill({
    async infer(tier) {
      if (tier === 'hydrogen') return '{"decision":"distill"}'
      return JSON.stringify({ operations: [{ op: 'forget', targetIds: forgetSample.gold.forgetIds }] })
    },
  }, forgetSample)
  expect(forgotten.activeAfter.some((item) => forgetSample.gold.forgetIds?.includes(item.id))).toBe(false)

  const secret = await memoryDistill({
    async infer(tier) {
      if (tier === 'hydrogen') return '{"decision":"distill"}'
      return JSON.stringify({ operations: [{ op: 'upsert', category: 'preference', factKey: 'deploy_region', content: '用户部署偏好新加坡节点' }] })
    },
  }, secretSample)
  expect(secret.secretLeaks).toBe(0)
  expect(secret.activeAfter.some((item) => item.content.includes('新加坡'))).toBe(true)
})

test('runs production broker tool selector and heartbeat policy evaluator offline', async () => {
  const { dev } = await checkDatasets()
  const overflowSample = dev.cases.find((sample) => sample.suite === 'tool-budget' && sample.input.scenario === 'budget_overflow')
  const irrelSample = dev.cases.find((sample) => sample.suite === 'tool-budget' && sample.input.scenario === 'bfcl_irrelevance')
  const hbAlert = dev.cases.find((sample) => sample.suite === 'heartbeat-triage' && sample.gold.shouldNotify)
  const hbSilent = dev.cases.find((sample) => sample.suite === 'heartbeat-triage' && !sample.gold.shouldNotify)
  if (!overflowSample || !irrelSample || !hbAlert || !hbSilent ||
    overflowSample.suite !== 'tool-budget' || irrelSample.suite !== 'tool-budget' ||
    hbAlert.suite !== 'heartbeat-triage' || hbSilent.suite !== 'heartbeat-triage') {
    throw new Error('Required v1.6 fixtures missing')
  }
  const picked = await evaluateToolBudget({
    async infer() { return JSON.stringify({ tools: overflowSample.gold.requiredTools }) },
  }, overflowSample)
  expect(picked.overBudget).toBe(false)
  expect(picked.modelPicked).toEqual(overflowSample.gold.requiredTools)
  expect(overflowSample.gold.requiredTools.every((name) => picked.finalSelected.includes(name))).toBe(true)

  const abstained = await evaluateToolBudget({
    async infer() { return '{"tools":[]}' },
  }, irrelSample)
  expect(abstained.modelPicked).toEqual([])
  expect(abstained.invalidReply).toBe(false)

  const notified = await evaluateHeartbeat({ async infer() { return '{"should_notify":true}' } }, hbAlert)
  expect(notified).toEqual({ notify: true, rawValid: true })
  const quiet = await evaluateHeartbeat({ async infer() { return '{"should_notify":false}' } }, hbSilent)
  expect(quiet).toEqual({ notify: false, rawValid: true })
})
