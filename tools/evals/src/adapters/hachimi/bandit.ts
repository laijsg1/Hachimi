import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentExecutor } from '@hachimi/server/evals'
import { loadModelMenuFixture } from '../../core/holdout-isolation.ts'
import type { ModelMenuFixture } from '../../core/holdout-isolation.ts'
import { routerServices } from './router-adapter.ts'
import {
  AdaptiveModelRouter, admitPrimaryMessage, claimTask, completeTask, createPrimaryWorker, createWorkerModelRouting, initializePrimary, modelArmStats,
  hasOperation, openDatabase, rateLimitModel, readEvaluationAttempts, reconcileModelFeedback, recordModelAttempt, seededRandom,
} from '@hachimi/server/evals'
import type { BanditResult } from '../../contracts/targets.ts'

type Db = ReturnType<typeof openDatabase>
const epoch = 'eval-bandit-epoch'
const now = 1_800_000_000_000
const context = { complexityScore: 0.88, desktop: false, multimodal: false } as const

function running(db: Db, sessionId: string, time: number) {
  const admitted = admitPrimaryMessage(db, sessionId, { localId: randomUUID(), text: 'Evaluate a synthetic decision.' },
    { now: time, runEpoch: epoch, deterministic: true, desktop: false, maxPromptBytes: 12 * 1024 ** 2 })
  assert.equal(admitted.result, 'created')
  const task = claimTask(db, sessionId, 'worker', epoch, time)
  assert.equal(task?.executionStatus, 'running')
  assert.ok(task)
  return task
}

export async function banditLedger() {
  const modelMenu = await loadModelMenuFixture()
  const version = modelMenu.providerVersion
  const catalog = modelMenu.models
  const arm = { modelId: catalog[0]!, thoughtLevel: 'high' }
  const now = Date.now()
  using db = openDatabase(':memory:')
  const sessionId = initializePrimary(db, now)
  assert.equal(typeof sessionId, 'string')
  const task = running(db, sessionId, now + 1)
  const before = modelArmStats(db, arm)
  assert.equal(recordModelAttempt(db, task, { ...arm, attemptNo: 1, routingMode: 'auto' }, version, now + 1), true)
  assert.equal(recordModelAttempt(db, task, { ...arm, attemptNo: 1, routingMode: 'auto' }, version, now + 1), false)
  assert.equal(reconcileModelFeedback(db, task.id, 'completed', now + 2000, 1), true)
  const completed = modelArmStats(db, arm)
  assert.equal(completed.sample_count, before.sample_count + 1)
  assert.ok(completed.alpha > before.alpha)
  assert.ok(completed.latency_ema_ms < before.latency_ema_ms)
  assert.equal(reconcileModelFeedback(db, task.id, 'corrected', now + 2001, 1), true)
  const corrected = modelArmStats(db, arm)
  assert.equal(corrected.sample_count, completed.sample_count + 1)
  assert.ok(corrected.alpha < completed.alpha && corrected.beta > completed.beta)
  assert.equal(rateLimitModel(db, task.id, 1, now + 2002), false)
  assert.equal(recordModelAttempt(db, task, { ...arm, attemptNo: 2, routingMode: 'auto' }, version, now + 2002), true)
  assert.equal(rateLimitModel(db, task.id, 2, now + 2002), true)
  assert.deepEqual(modelArmStats(db, arm), { ...corrected, consecutive_429: 1, cooldown_until_ms: now + 17_002 })
  assert.equal(rateLimitModel(db, task.id, 2, now + 2003), false)
  assert.equal(reconcileModelFeedback(db, task.id, 'corrected', now + 2003, 1), false)

  const pinned = { modelId: 'gemini-4-hydrogen', thoughtLevel: 'low' }
  const attempts = createWorkerModelRouting(db, new AdaptiveModelRouter(db, seededRandom(7)), task,
    { routingMode: 'pinned', pinnedModel: pinned.modelId, pinnedThoughtLevel: pinned.thoughtLevel }, context, 3)
  const config = { model: pinned.modelId, thoughtLevel: 'low', modelConfig: null,
    thoughtLevelConfig: { configId: 'thought', currentValue: 'low', options: [{ value: 'low', name: 'Low' }] },
    multimodal: true, desktop: true, providerVersion: version }
  let confirmed = false
  await attempts.routeModel({ providerVersion: version, initial: config, selectModel: async () => config,
    confirmArm: async (choice) => { assert.deepEqual(choice, pinned); confirmed = true; return true } })
  assert.ok(confirmed)
  attempts.onNegotiated(config)
  assert.deepEqual({ ...readEvaluationAttempts(db, task.id)[2] }, {
    attempt_no: 3, model_id: pinned.modelId, thought_level: 'low', routing_mode: 'pinned', provider_version: version,
  })
  const invalid = createWorkerModelRouting(db, new AdaptiveModelRouter(db), task,
    { routingMode: 'pinned', pinnedModel: pinned.modelId, pinnedThoughtLevel: 'unlisted' }, context, 4)
  await assert.rejects(() => invalid.routeModel({ providerVersion: version, initial: config, selectModel: async () => config,
    confirmArm: async () => { throw new Error('Unlisted arm must never be confirmed') } }), /锁定思考档位不可用/u)
  const auto = createWorkerModelRouting(db, new AdaptiveModelRouter(db, seededRandom(8)), task,
    { routingMode: 'auto', pinnedModel: null, pinnedThoughtLevel: null }, context, 4)
  await auto.routeModel({ providerVersion: version, initial: config, selectModel: async () => config,
    confirmArm: async (choice) => { assert.equal(choice.modelId, pinned.modelId); assert.equal(choice.thoughtLevel, pinned.thoughtLevel); return true } })
  auto.onNegotiated(config)
  assert.equal(readEvaluationAttempts(db, task.id)[3]?.routing_mode, 'auto')
  const chooser = new AdaptiveModelRouter(db, seededRandom(12))
  const unknown = { modelId: 'gemini-unannounced-fixture', thoughtLevel: '', multimodal: true, desktop: true }
  const thirdParty = { modelId: 'claude-opus-5-5', thoughtLevel: 'high', multimodal: true, desktop: true }
  const thirdPartyShort = { modelId: 'claude', thoughtLevel: '', multimodal: true, desktop: true }
  assert.equal(chooser.choose([{ ...arm, multimodal: false }, unknown], { ...context, multimodal: true }, now), unknown)
  assert.equal(chooser.choose([{ ...arm, multimodal: false }, thirdParty], { ...context, multimodal: true }, now), undefined)
  assert.equal(chooser.choose([{ ...arm, multimodal: false }, thirdPartyShort], { ...context, multimodal: true }, now), undefined)
  assert.equal(chooser.choose([{ ...arm, desktop: false }], { ...context, desktop: true }, now), undefined)
  assert.equal(chooser.choose([arm], context, now + 2003), arm) // All cooled: production keeps the soonest feasible arm.
  const cooled = createWorkerModelRouting(db, chooser, task,
    { routingMode: 'pinned', pinnedModel: arm.modelId, pinnedThoughtLevel: arm.thoughtLevel }, context, 5)
  const cooledOffer = { ...config, model: arm.modelId, thoughtLevel: 'high',
    thoughtLevelConfig: { configId: 'thought', currentValue: 'high', options: [{ value: 'high', name: 'High' }] } }
  await assert.rejects(() => cooled.routeModel({ providerVersion: version, initial: cooledOffer, selectModel: async () => cooledOffer,
    confirmArm: async () => { throw new Error('Cooled arm must never be confirmed') } }), /冷却/u)
  await checkRetryFence(modelMenu)
  return ['initializePrimary', 'admit:created', 'claim:running', 'attempt:true', 'completed', 'corrected', '429:cooldown-only',
    'duplicate:false', 'pinned:confirmed-and-recorded', 'pinned:missing-rejected', 'auto:chosen-and-recorded', 'unknown-and-capability', 'all-cooldown', '429:side-effect-blocked-retry']
}

async function checkRetryFence(modelMenu: ModelMenuFixture) {
  const version = modelMenu.providerVersion
  const catalog = modelMenu.models
  const workspace = await mkdtemp(join(tmpdir(), 'hachimi-eval-worker-retry-'))
  try {
    for (const sideEffect of [false, true]) {
      using db = openDatabase(':memory:')
      const primary = initializePrimary(db, now)
      const task = running(db, primary, now)
      let attempts = 0
      const executor: AgentExecutor = {
        async close() {},
        async execute(turn) {
          const model = catalog[attempts]!
          attempts++
          const offer = { model, thoughtLevel: 'low', modelConfig: null,
            thoughtLevelConfig: { configId: 'thought', currentValue: 'low', options: [{ value: 'low', name: 'Low' }] },
            providerVersion: version }
          turn.onNegotiated?.(offer, offer)
          if (sideEffect) {
            await turn.onUpdate({ sessionId: randomUUID(), type: 'tool_call', toolCallId: randomUUID(), kind: 'edit',
              status: 'completed', title: 'Synthetic local fixture edit' })
          }
          turn.onProviderError?.(429)
          return 'failed'
        },
      }
      const signal = new AbortController().signal
      const { events, permissions, attachments } = routerServices(db, primary, workspace, signal)
      const worker = createPrimaryWorker({ db, executor, events, permissions, attachments, workspace, fake: false,
        desktopAutomationEnabled: false, modelRouter: new AdaptiveModelRouter(db) })
      assert.equal((await worker.execute(task, signal, { drained: true })).status, 'failed')
      assert.equal(hasOperation(db, task), sideEffect)
      assert.equal(attempts, sideEffect ? 1 : 2)
    }
  } finally { await rm(workspace, { recursive: true, force: true }) }
}

export async function bandit(seed: number): Promise<BanditResult> {
  const modelMenu = await loadModelMenuFixture()
  const version = modelMenu.providerVersion
  const catalog = modelMenu.models
  const ledger = await banditLedger()
  const arms = catalog.map((modelId, i) => ({ modelId, thoughtLevel: i >= 4 && i <= 6 ? '' : i % 2 ? 'low' : 'high' }))
  const policy = seededRandom(seed)
  const env = seededRandom(seed ^ 0x3ac741dd)
  const baseline = seededRandom(seed ^ 0x27e519b4)
  const coldStarts = 200
  for (let n = 0; n < coldStarts; n++) {
    using db = openDatabase(':memory:')
    const choice = new AdaptiveModelRouter(db, policy).choose(arms, context, now)
    assert.ok(choice && arms.includes(choice))
    assert.equal(modelArmStats(db, choice).sample_count, 0)
  }
  using db = openDatabase(':memory:')
  const session = initializePrimary(db, now)
  const router = new AdaptiveModelRouter(db, policy)
  const rounds = 200
  let regret = 0
  let randomRegret = 0
  const curve: number[] = []
  for (let round = 0; round < rounds; round++) {
    const time = now + round * 30_000
    const available = arms.filter((_, index) => index !== round % arms.length)
    const rewards = arms.map((_, index) => Number(env() < (index === 2 ? 0.88 : 0.37 + (index % 3) * 0.1)))
    const feasible = available.map((entry) => rewards[arms.indexOf(entry)]!)
    const choice = router.choose(available, context, time)
    assert.ok(choice)
    const best = Math.max(...feasible)
    const reward = rewards[arms.indexOf(choice)]!
    regret += best - reward
    randomRegret += best - feasible[Math.floor(baseline() * feasible.length)]!
    const task = running(db, session, time)
    assert.equal(recordModelAttempt(db, task, { ...choice, routingMode: 'auto', attemptNo: 1 }, version, time), true)
    assert.equal(reconcileModelFeedback(db, task.id, reward ? 'completed' : 'failed', time + 500, 1), true)
    // Settle the same production task, leaving the event's idempotent reward intact.
    completeTask(db, task, reward ? 'completed' : 'failed', time + 500, null, reward ? { text: 'synthetic successful result', attachments: [] } : undefined)
    curve.push(regret)
  }
  return { ledger, catalog, coldStarts, rounds, regret, randomRegret, curve }
}
