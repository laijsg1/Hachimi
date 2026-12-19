import { randomUUID } from 'node:crypto'
import fc from 'fast-check'
import { expect, it } from 'vitest'
import { cloneDatabase, createTemplateDatabase, transaction } from '../src/db/database.ts'
import { modelArmCostPressure, modelArmStats, preferredSessionArm, rateLimitModel, reconcileModelFeedback, recordModelAttempt } from '../src/db/model-arm-stats.ts'
import { readModelCapability, saveModelCapability } from '../src/db/model-capabilities.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask, completeTask } from '../src/db/primary-tasks.ts'
import { beginCancellation, settleCancellation } from '../src/db/steering.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { AdaptiveModelRouter, complexityTier, seededRandom } from '../src/services/adaptive-model-router.ts'
import { modelRoutingContext, resolveModelRoutingContext } from '../src/services/model-routing-context.ts'

const classifyUsage = { role: 'micro', origin: 'routing_classify' } as const

const templateDb = createTemplateDatabase()

const epoch = 'test-epoch'
function admission(db: ReturnType<typeof cloneDatabase>, sessionId: string, localId: string, now: number, text = 'lookup') {
  return admitPrimaryMessage(db, sessionId, { localId, text }, {
    now, runEpoch: epoch, desktop: false, deterministic: true, maxPromptBytes: 100_000,
  })
}

it('learns from real ledger inputs over arbitrary renamed arms and higher rework, and immediately excludes a cooled arm', () => {
  type StatsSnapshot = ReturnType<typeof modelArmStats>
  const simple = { complexityScore: 0.05, multimodal: false, desktop: false }
  const complex = { ...simple, complexityScore: 0.95 }
  const countSelections = (
    route: AdaptiveModelRouter,
    candidates: { modelId: string; thoughtLevel: string }[],
    context: typeof simple | typeof complex,
    desired: { modelId: string; thoughtLevel: string },
    atMs: number,
  ) => Array.from({ length: 60 }, () => route.choose(candidates, context, atMs)?.modelId === desired.modelId).filter(Boolean).length

  let trainedAt: number
  let trainedFast: StatsSnapshot
  let trainedStrong: StatsSnapshot
  let cooledFast: StatsSnapshot
  let cooledFastAt: number
  let cooledStrong: StatsSnapshot
  let cooledStrongAt: number

  {
    using db = cloneDatabase(templateDb)
    const session = initializePrimary(db, 1)
    const fast = { modelId: randomUUID(), thoughtLevel: '' }
    const strong = { modelId: randomUUID(), thoughtLevel: 'careful' }
    const candidates = [fast, strong]
    const route = new AdaptiveModelRouter(db, seededRandom(1))
    let now = 1000
    function learn(arm: typeof fast, instruction: string, kind: 'completed' | 'corrected' | 'rate_limited', latency: number) {
      now += latency + 1
      admission(db, session, randomUUID(), now - latency, instruction)
      const task = claimTask(db, session, 'worker', epoch, now - latency)
      if (!task) throw new Error('expected worker')
      const execution = { ...arm, routingMode: 'auto' as const, attemptNo: 1 }
      expect(recordModelAttempt(db, task, execution, 'v1', now - latency)).toBe(true)
      if (kind === 'rate_limited') {
        const before = modelArmStats(db, execution)
        expect(rateLimitModel(db, task.id, 1, now)).toBe(true)
        expect(rateLimitModel(db, task.id, 1, now)).toBe(false)
        completeTask(db, task, 'failed', now, null)
        expect(modelArmStats(db, execution)).toMatchObject({
          beta: before.beta, alpha: before.alpha, sample_count: before.sample_count,
          consecutive_429: 1, cooldown_until_ms: now + 15_000,
        })
      } else {
        const reply = { text: 'delivered', attachments: [] }
        expect(completeTask(db, task, 'completed', now, null, reply)?.task.executionStatus).toBe('completed')
        expect(completeTask(db, task, 'completed', now, null, reply)).toBeUndefined()
        if (kind === 'corrected') transaction(db, () => {
          expect(reconcileModelFeedback(db, task.id, kind, now)).toBe(true)
          expect(reconcileModelFeedback(db, task.id, kind, now)).toBe(false)
        })
      }
    }
    for (let sample = 0; sample < 20; sample++) {
      learn(fast, 'What is the capital of Finland?', 'completed', 1000)
      learn(strong, 'What is the capital of Finland?', 'completed', 50_000)
      learn(fast, 'Compare the consistency guarantees of these protocols.', 'corrected', 1000)
      learn(strong, 'Compare the consistency guarantees of these protocols.', 'completed', 50_000)
    }
    expect(modelArmStats(db, fast).sample_count).toBe(60)
    expect(modelArmStats(db, strong).sample_count).toBe(40)
    expect(db.prepare('SELECT count(*) AS count FROM model_arm_stats').get()).toEqual({ count: 2 })
    expect(countSelections(route, candidates, simple, fast, now)).toBeGreaterThan(54)
    expect(countSelections(route, candidates, complex, strong, now)).toBeGreaterThan(54)
    trainedAt = now
    trainedFast = modelArmStats(db, fast)
    trainedStrong = modelArmStats(db, strong)

    learn(fast, 'What is the capital of Finland?', 'rate_limited', 5)
    cooledFast = modelArmStats(db, fast)
    cooledFastAt = now
    expect(countSelections(route, candidates, simple, strong, cooledFastAt)).toBe(60)
    const firstCooldown = now + 15_000
    learn(strong, 'What is the capital of Finland?', 'rate_limited', 5)
    cooledStrong = modelArmStats(db, strong)
    cooledStrongAt = now
    expect(route.choose(candidates, simple, cooledStrongAt)).toMatchObject(fast)
    expect(route.choose(candidates, simple, firstCooldown)).toMatchObject(fast)
  }

  fc.assert(fc.property(fc.uniqueArray(fc.uuid(), { minLength: 2, maxLength: 2 }), fc.integer(), (names, seed) => {
    const [one, two] = names
    if (!one || !two) throw new Error('models required')
    using db = cloneDatabase(templateDb)
    const fast = { modelId: one, thoughtLevel: '' }
    const strong = { modelId: two, thoughtLevel: 'careful' }
    const candidates = [fast, strong]
    const route = new AdaptiveModelRouter(db, seededRandom(seed))
    const seedArmStats = (arm: typeof fast, stats: StatsSnapshot, updatedAtMs: number) => {
      db.prepare(`
        INSERT INTO model_arm_stats (model_id, thought_level, alpha, beta, latency_ema_ms, sample_count, cooldown_until_ms, consecutive_429, updated_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (model_id, thought_level) DO UPDATE SET
          alpha = excluded.alpha, beta = excluded.beta, latency_ema_ms = excluded.latency_ema_ms,
          sample_count = excluded.sample_count, cooldown_until_ms = excluded.cooldown_until_ms,
          consecutive_429 = excluded.consecutive_429, updated_at_ms = excluded.updated_at_ms
      `).run(arm.modelId, arm.thoughtLevel, stats.alpha, stats.beta, stats.latency_ema_ms, stats.sample_count, stats.cooldown_until_ms, stats.consecutive_429, updatedAtMs)
    }
    seedArmStats(fast, trainedFast, trainedAt)
    seedArmStats(strong, trainedStrong, trainedAt)
    expect(countSelections(route, candidates, simple, fast, trainedAt)).toBeGreaterThan(54)
    expect(countSelections(route, candidates, complex, strong, trainedAt)).toBeGreaterThan(54)

    seedArmStats(fast, cooledFast, cooledFastAt)
    expect(countSelections(route, candidates, simple, strong, cooledFastAt)).toBe(60)

    seedArmStats(strong, cooledStrong, cooledStrongAt)
    expect(route.choose(candidates, simple, cooledStrongAt)).toMatchObject(fast)
    expect(route.choose(candidates, simple, cooledFast.cooldown_until_ms)).toMatchObject(fast)
  }), { numRuns: 12, seed: 929 })
}, 15_000)

it('filters verified unsupported capabilities, treats unknown as neutral, and partitions discovery by provider version', () => {
  using db = cloneDatabase(templateDb)
  const context = { complexityScore: 0.8, multimodal: true, desktop: true }
  const router = new AdaptiveModelRouter(db, seededRandom(3))
  const neutral = { modelId: 'unknown', thoughtLevel: '' }
  expect(router.choose([
    { modelId: 'no-images', thoughtLevel: '', multimodal: false },
    { modelId: 'no-desktop', thoughtLevel: '', desktop: false },
    { modelId: 'no-quota', thoughtLevel: '', quotaPressure: 1 },
    neutral,
  ], context)).toEqual(neutral)
  saveModelCapability(db, 'old', { modelId: neutral.modelId, thoughtOptions: null, desktop: false })
  expect(readModelCapability(db, 'new', neutral.modelId)).toBeUndefined()
  expect(readModelCapability(db, null, neutral.modelId)).toBeUndefined()
  saveModelCapability(db, 'new', { modelId: neutral.modelId, thoughtOptions: null, desktop: true })
  expect(readModelCapability(db, 'new', neutral.modelId)?.desktop).toBe(true)
  expect(readModelCapability(db, 'old', neutral.modelId)?.desktop).toBe(false)
})

it('records failed, empty and watchdog outcomes once and observes exponential 429 cooldown', () => {
  using db = cloneDatabase(templateDb)
  const session = initializePrimary(db, 1)
  const arm = { modelId: 'arbitrary', thoughtLevel: '' }
  const execution = { ...arm, routingMode: 'auto' as const, attemptNo: 1 }
  for (const [index, outcome] of ['failed', 'empty', 'watchdog', 'limited', 'limited'].entries()) {
    const now = 100 + 10 * index
    admission(db, session, outcome + index, now)
    const task = claimTask(db, session, 'worker', epoch, now)
    if (!task) throw new Error('worker missing')
    recordModelAttempt(db, task, execution, 'v1', now)
    if (outcome === 'watchdog') {
      expect(beginCancellation(db, session, task.id, task.generation, now + 1, undefined, '超时')).toBeDefined()
      expect(settleCancellation(db, task, now + 2, epoch, true)?.task.executionStatus).toBe('failed')
      continue
    }
    if (outcome === 'limited') rateLimitModel(db, task.id, 1, now)
    completeTask(db, task, outcome === 'empty' ? 'completed' : 'failed', now + 1, null)
  }
  expect(modelArmStats(db, arm)).toMatchObject({ sample_count: 3, consecutive_429: 2, cooldown_until_ms: 30_140 })
  expect(modelArmStats(db, arm).beta).toBeCloseTo(1 + 1 + 0.98 + 0.98 ** 2)
})

it('restricts auto routing to Gemini-family models when available, matches cold-start thought levels, and yields to real feedback', () => {
  using db = cloneDatabase(templateDb)
  const session = initializePrimary(db, 1)
  const router = new AdaptiveModelRouter(db, seededRandom(7))
  const candidates = [
    { modelId: 'claude-sonnet-5-5', thoughtLevel: 'max' },
    { modelId: 'gpt-oss-120b-medium', thoughtLevel: 'high' },
    { modelId: 'gemini-2.5-flash', thoughtLevel: 'low' },
    { modelId: 'gemini-2.5-pro', thoughtLevel: 'high' },
    { modelId: 'gemini-2.5-pro', thoughtLevel: 'max' },
  ]
  const highContext = { complexityScore: 0.85, multimodal: false, desktop: false }
  const lowContext = { complexityScore: 0.15, multimodal: false, desktop: false }

  const highPicks = Array.from({ length: 40 }, () => router.choose(candidates, highContext, 1000)!)
  expect(highPicks.every((pick) => /gemini/iu.test(pick.modelId))).toBe(true)
  expect(highPicks.filter((pick) => pick.thoughtLevel === 'high' || pick.thoughtLevel === 'max').length).toBeGreaterThan(34)

  const lowPicks = Array.from({ length: 40 }, () => router.choose(candidates, lowContext, 1000)!)
  expect(lowPicks.every((pick) => /gemini/iu.test(pick.modelId))).toBe(true)
  expect(lowPicks.filter((pick) => pick.thoughtLevel === 'low').length).toBeGreaterThan(30)

  // Even if all Gemini arms are cooling down, auto routing stays within Gemini-family rather than falling over to non-Gemini.
  const now = 2000
  for (const arm of candidates.filter((c) => /gemini/iu.test(c.modelId))) {
    admission(db, session, randomUUID(), now)
    const task = claimTask(db, session, 'worker', epoch, now)!
    recordModelAttempt(db, task, { ...arm, routingMode: 'auto', attemptNo: 1 }, 'v1', now)
    rateLimitModel(db, task.id, 1, now + 1)
    completeTask(db, task, 'failed', now + 2, null)
  }
  expect(router.choose(candidates, highContext, now + 5)?.modelId).toMatch(/gemini/iu)

  // Feedback outweighs the cold-start bias for low complexity once cooldowns expire.
  for (let i = 0; i < 20; i++) {
    const t = now + 100 + i * 10
    admission(db, session, randomUUID(), t)
    const winTask = claimTask(db, session, 'worker', epoch, t)!
    recordModelAttempt(db, winTask, { modelId: 'gemini-2.5-pro', thoughtLevel: 'max', routingMode: 'auto', attemptNo: 1 }, 'v1', t)
    completeTask(db, winTask, 'completed', t + 500, null, { text: 'ok', attachments: [] })

    admission(db, session, randomUUID(), t + 1)
    const loseTask = claimTask(db, session, 'worker', epoch, t + 1)!
    recordModelAttempt(db, loseTask, { modelId: 'gemini-2.5-flash', thoughtLevel: 'low', routingMode: 'auto', attemptNo: 1 }, 'v1', t + 1)
    completeTask(db, loseTask, 'completed', t + 50_000, null, { text: 'ok', attachments: [] })
    transaction(db, () => reconcileModelFeedback(db, loseTask.id, 'corrected', t + 50_001))
  }
  const learnedPicks = Array.from({ length: 40 }, () => router.choose(candidates, lowContext, now + 100_000)!)
  expect(learnedPicks.filter((pick) => pick.modelId === 'gemini-2.5-pro' && pick.thoughtLevel === 'max').length).toBeGreaterThan(34)
})

const gemini4Candidates = [
  ...['hydrogen', 'neon', 'carbon'].flatMap((family) => ['low', 'medium', 'high', 'xhigh'].map((thoughtLevel) => ({
    modelId: `gemini-4-${family}`, thoughtLevel,
  }))),
  { modelId: 'gemini-4-orchestrator', thoughtLevel: 'medium' },
]

it.each([
  { complexityScore: 0.15, modelId: 'gemini-4-hydrogen', levels: ['low', 'medium'], minimum: 38 },
  { complexityScore: 0.50, modelId: 'gemini-4-hydrogen', levels: ['low', 'medium'], minimum: 35 },
  { complexityScore: 0.85, modelId: 'gemini-4-neon', levels: ['medium'], minimum: 34 },
])('routes the full cold Gemini 4 pool at complexity $complexityScore', ({ complexityScore, modelId, levels, minimum }) => {
  using db = cloneDatabase(templateDb)
  const router = new AdaptiveModelRouter(db, seededRandom(7))
  const context = { complexityScore, multimodal: false, desktop: false }
  const picks = Array.from({ length: 40 }, () => router.choose(gemini4Candidates, context, 1000)!)

  expect(picks.filter((arm) => arm.modelId === modelId && levels.includes(arm.thoughtLevel)).length).toBeGreaterThanOrEqual(minimum)
  expect(picks.some((arm) => arm.modelId === 'gemini-4-carbon' || arm.thoughtLevel === 'xhigh')).toBe(false)
})

it('favors medium thought at medium complexity, low thought at low complexity, and neon@medium at high complexity', () => {
  using db = cloneDatabase(templateDb)
  const poolWithMinimal = [
    ...['hydrogen', 'neon', 'carbon'].flatMap((family) => ['minimal', 'low', 'medium', 'high', 'xhigh'].map((thoughtLevel) => ({
      modelId: `gemini-4-${family}`, thoughtLevel,
    }))),
    { modelId: 'gemini-4-orchestrator', thoughtLevel: 'medium' },
  ]
  const poolWithoutMinimal = gemini4Candidates

  const mediumRouter = new AdaptiveModelRouter(db, seededRandom(17))
  const mediumPicks = Array.from({ length: 120 }, () =>
    mediumRouter.choose(poolWithMinimal, { complexityScore: 0.50, multimodal: false, desktop: false }, 1000)!)
  const mediumThoughtCount = mediumPicks.filter((arm) => arm.modelId === 'gemini-4-hydrogen' && arm.thoughtLevel === 'medium').length
  const mediumLowCount = mediumPicks.filter((arm) => arm.modelId === 'gemini-4-hydrogen' && arm.thoughtLevel === 'low').length
  const mediumMinimalCount = mediumPicks.filter((arm) => arm.modelId === 'gemini-4-hydrogen' && arm.thoughtLevel === 'minimal').length
  expect(mediumThoughtCount).toBeGreaterThan(mediumLowCount)
  expect(mediumThoughtCount).toBeGreaterThan(mediumMinimalCount)
  expect(mediumThoughtCount).toBeGreaterThan(mediumLowCount + mediumMinimalCount)

  const lowRouter = new AdaptiveModelRouter(db, seededRandom(17))
  const lowPicks = Array.from({ length: 120 }, () =>
    lowRouter.choose(poolWithoutMinimal, { complexityScore: 0.20, multimodal: false, desktop: false }, 1000)!)
  const lowThoughtCount = lowPicks.filter((arm) => arm.modelId === 'gemini-4-hydrogen' && arm.thoughtLevel === 'low').length
  const lowMediumCount = lowPicks.filter((arm) => arm.modelId === 'gemini-4-hydrogen' && arm.thoughtLevel === 'medium').length
  expect(lowThoughtCount).toBeGreaterThan(lowMediumCount)
  expect(lowThoughtCount).toBeGreaterThanOrEqual(80)

  const highRouter = new AdaptiveModelRouter(db, seededRandom(17))
  const highPicks = Array.from({ length: 120 }, () =>
    highRouter.choose(poolWithMinimal, { complexityScore: 0.80, multimodal: false, desktop: false }, 1000)!)
  const neonMediumCount = highPicks.filter((arm) => arm.modelId === 'gemini-4-neon' && arm.thoughtLevel === 'medium').length
  expect(neonMediumCount).toBeGreaterThanOrEqual(95)
})

it('discovers Neon through feedback on its own choices after initial Hydrogen corrections', () => {
  using db = cloneDatabase(templateDb)
  const session = initializePrimary(db, 1)
  const router = new AdaptiveModelRouter(db, seededRandom(7))
  const context = { complexityScore: 0.20, multimodal: false, desktop: false }
  const hydrogen = { modelId: 'gemini-4-hydrogen', thoughtLevel: 'low' }
  const neon = { modelId: 'gemini-4-neon', thoughtLevel: 'medium' }
  const candidates = [hydrogen, neon]
  const picks: string[] = []
  for (let turn = 0; turn < 40; turn++) {
    const now = 1000 + turn * 20_000
    const arm = router.choose(candidates, context, now)!
    picks.push(arm.modelId)
    admission(db, session, `online-${turn}`, now)
    const task = claimTask(db, session, 'worker', epoch, now)!
    expect(recordModelAttempt(db, task, { ...arm, routingMode: 'auto', attemptNo: 1 }, 'v1', now)).toBe(true)
    expect(completeTask(db, task, 'completed', now + 15_000, null, { text: 'done', attachments: [] })).toBeDefined()
    if (arm.modelId === hydrogen.modelId) {
      expect(transaction(db, () => reconcileModelFeedback(db, task.id, 'corrected', now + 15_001))).toBe(true)
    }
  }

  expect(picks[0]).toBe(hydrogen.modelId)
  const firstNeon = picks.indexOf(neon.modelId)
  expect(firstNeon).toBeGreaterThan(0)
  expect(firstNeon).toBeLessThanOrEqual(8)
  expect(picks.slice(-20).filter((id) => id === neon.modelId).length).toBeGreaterThanOrEqual(18)
})

it.each([
  [0, 'low'], [0.349, 'low'], [0.35, 'medium'], [0.5, 'medium'], [0.599, 'medium'], [0.6, 'high'], [1, 'high'],
] as const)('maps complexity %s to %s', (score, tier) => {
  expect(complexityTier(score)).toBe(tier)
})

it('defaults to medium without a score regardless of instruction length and preserves capability requirements', () => {
  const base = { routingMode: 'auto' as const, pinnedModel: null, pinnedThoughtLevel: null }
  expect(modelRoutingContext(base, { instruction: '几点了', multimodal: false, desktop: false, browserEnabled: false })).toEqual({
    complexityScore: 0.5, multimodal: false, desktop: false,
  })
  expect(modelRoutingContext(base, {
    instruction: '长日志\n'.repeat(1000), multimodal: true, desktop: false, browserEnabled: true,
  })).toEqual({ complexityScore: 0.5, multimodal: true, desktop: true })
  expect(modelRoutingContext(base, {
    instruction: '操作桌面', multimodal: false, desktop: true, browserEnabled: false,
  })).toEqual({ complexityScore: 0.5, multimodal: false, desktop: true })
})

it('uses Hydrogen for a missing score and skips inference when a score of zero is provided', async () => {
  let calls = 0
  const channel = {
    async infer() {
      calls++
      return JSON.stringify({ complexityScore: 0.9 })
    },
  }
  const base = { routingMode: 'auto' as const, pinnedModel: null, pinnedThoughtLevel: null }
  const request = { instruction: 'Compare Raft and Paxos', multimodal: false, desktop: false, browserEnabled: false }
  const annotated = await resolveModelRoutingContext(channel, { ...base, complexityScore: 0 }, request, classifyUsage)
  expect(calls).toBe(0)
  expect(annotated.complexityScore).toBe(0)

  const inferred = await resolveModelRoutingContext(channel, base, request, classifyUsage)
  expect(calls).toBe(1)
  expect(inferred.complexityScore).toBe(0.9)
})

it('sends refined medium vs high cross-application complexity rubric to the classifier', async () => {
  let seenPrompt = ''
  const channel = {
    async infer(_tier: string, prompt: string) {
      seenPrompt = prompt
      return JSON.stringify({ complexityScore: 0.82 })
    },
  }
  const base = { routingMode: 'auto' as const, pinnedModel: null, pinnedThoughtLevel: null }
  const request = {
    instruction: 'Reconcile conflicting budgets and schedule deadlines across calendar, email, and finance records.',
    multimodal: false,
    desktop: false,
    browserEnabled: false,
  }
  const result = await resolveModelRoutingContext(channel, base, request, classifyUsage)
  expect(result.complexityScore).toBe(0.82)
  expect(seenPrompt).toContain('Medium (0.40–0.55)')
  expect(seenPrompt).toContain('routine cross-application lookups')
  expect(seenPrompt).toContain('predictable single-pass multi-step procedures')
  expect(seenPrompt).toContain('High (0.75–0.95)')
  expect(seenPrompt).toContain('multi-source cross-application reconciliation')
  expect(seenPrompt).toContain('interacting constraints')
  expect(seenPrompt).toContain('interdependent multi-step operational workflows')
})

it('uses 0.5 when Hydrogen is unavailable, times out, or returns an invalid score', async () => {
  const base = { routingMode: 'auto' as const, pinnedModel: null, pinnedThoughtLevel: null }
  const request = { instruction: 'Prove the invariant.', multimodal: true, desktop: false, browserEnabled: true }
  const timedOut = { async infer() { throw new DOMException('Timed out', 'TimeoutError') } }
  const invalid = { async infer() { return JSON.stringify({ complexityScore: 1.5 }) } }
  const extraField = { async infer() { return JSON.stringify({ complexityScore: 0.9, extra: true }) } }
  for (const channel of [undefined, timedOut, invalid, extraField]) {
    expect(await resolveModelRoutingContext(channel, base, request, classifyUsage)).toEqual({
      complexityScore: 0.5, multimodal: true, desktop: true,
    })
  }
})

it('tracks session stickiness and effective token cost pressure from completed turns', () => {
  using db = cloneDatabase(templateDb)
  const session = initializePrimary(db, 1)
  const arm = { modelId: 'gemini-4-neon', thoughtLevel: 'medium' }
  expect(preferredSessionArm(db, session)).toBeUndefined()
  expect(modelArmCostPressure(db, arm)).toBe(0)

  admission(db, session, 'sticky-1', 100)
  const task = claimTask(db, session, 'worker', epoch, 100)!
  recordModelAttempt(db, task, { ...arm, routingMode: 'auto', attemptNo: 1 }, 'v1', 100)
  completeTask(db, task, 'completed', 200, null, { text: 'done', attachments: [] })
  db.prepare('UPDATE turns SET usage = ? WHERE id = ?').run(JSON.stringify({ inputTokens: 15_000, cachedReadTokens: 20_000, outputTokens: 3_000 }), task.id)

  expect(preferredSessionArm(db, session)).toEqual({ modelId: 'gemini-4-neon', thoughtLevel: 'medium' })
  expect(modelArmCostPressure(db, arm)).toBeGreaterThan(0.2)
  expect(modelArmCostPressure(db, arm)).toBeLessThanOrEqual(0.85)

  const newerArm = { ...arm, thoughtLevel: 'high' }
  admission(db, session, 'sticky-2', 300, 'Explain the implications of the competing theories.')
  const newer = claimTask(db, session, 'worker', epoch, 300)!
  recordModelAttempt(db, newer, { ...newerArm, routingMode: 'auto', attemptNo: 1 }, 'v1', 300)
  completeTask(db, newer, 'completed', 400, null, { text: 'done', attachments: [] })
  expect(preferredSessionArm(db, session)).toEqual(newerArm)
  transaction(db, () => reconcileModelFeedback(db, newer.id, 'corrected', 500))
  expect(preferredSessionArm(db, session)).toEqual(arm)
})
