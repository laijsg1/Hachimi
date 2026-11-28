import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import fc from 'fast-check'
import { expect, it } from 'vitest'
import type { TaskBucket } from '@hachimi/protocol'
import { openDatabase, transaction } from '../src/db/database.ts'
import { modelArmStats, rateLimitModel, reconcileModelFeedback, recordModelAttempt } from '../src/db/model-arm-stats.ts'
import { readModelCapability, saveModelCapability } from '../src/db/model-capabilities.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask, completeTask, findTask, readTurnInput } from '../src/db/primary-tasks.ts'
import { saveState } from '../src/db/runtime-state.ts'
import { beginCancellation, settleCancellation } from '../src/db/steering.ts'
import { initializePrimary, readSessionConfig } from '../src/db/workbench-state.ts'
import { AdaptiveModelRouter, seededRandom } from '../src/services/adaptive-model-router.ts'
import { checkLatestReopen, removeModelRoutingSchema } from './support/schema.ts'

const epoch = 'test-epoch'
function admission(db: ReturnType<typeof openDatabase>, sessionId: string, localId: string, now: number) {
  return admitPrimaryMessage(db, sessionId, { localId, text: 'lookup' }, {
    now, runEpoch: epoch, desktop: false, deterministic: true, maxPromptBytes: 100_000,
  })
}

it('learns from real ledger inputs over arbitrary renamed arms and higher rework, and immediately excludes a cooled arm', () => {
  fc.assert(fc.property(fc.uniqueArray(fc.uuid(), { minLength: 2, maxLength: 2 }), fc.integer(), (names, seed) => {
    const [one, two] = names
    if (!one || !two) throw new Error('models required')
    using db = openDatabase(':memory:')
    const session = initializePrimary(db, 1)
    const fast = { modelId: one, thoughtLevel: '' }
    const strong = { modelId: two, thoughtLevel: 'careful' }
    const candidates = [fast, strong]
    const route = new AdaptiveModelRouter(db, seededRandom(seed))
    let now = 1000
    function learn(arm: typeof fast, bucket: TaskBucket, kind: 'completed' | 'corrected' | 'rate_limited', latency: number) {
      now += latency + 1
      admission(db, session, randomUUID(), now - latency)
      const task = claimTask(db, session, 'worker', epoch, now - latency)
      if (!task) throw new Error('expected worker')
      const execution = { ...arm, taskBucket: bucket, routingMode: 'auto' as const, attemptNo: 1 }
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
      learn(fast, 'quick_lookup', 'completed', 1000)
      learn(strong, 'quick_lookup', 'completed', 50_000)
      learn(fast, 'deep_synthesis', 'corrected', 1000)
      learn(strong, 'deep_synthesis', 'completed', 50_000)
    }
    const simple = { taskBucket: 'quick_lookup' as const, complexityScore: 0.05, multimodal: false, desktop: false }
    const complex = { ...simple, taskBucket: 'deep_synthesis' as const, complexityScore: 0.95 }
    const selections = (context: typeof simple | typeof complex, desired: typeof fast) => Array.from({ length: 60 }, () =>
      route.choose(candidates, context, now)?.modelId === desired.modelId).filter(Boolean).length
    expect(selections(simple, fast)).toBeGreaterThan(54)
    expect(selections(complex, strong)).toBeGreaterThan(54)
    learn(fast, 'quick_lookup', 'rate_limited', 5)
    expect(selections(simple, strong)).toBe(60)
    const firstCooldown = now + 15_000
    learn(strong, 'quick_lookup', 'rate_limited', 5)
    expect(route.choose(candidates, simple, now)).toMatchObject(fast)
    expect(route.choose(candidates, simple, firstCooldown)).toMatchObject(fast)
  }), { numRuns: 12, seed: 929 })
}, 15_000)

it('filters verified unsupported capabilities, treats unknown as neutral, and partitions discovery by provider version', () => {
  using db = openDatabase(':memory:')
  const context = { taskBucket: 'multimodal_task' as const, complexityScore: 0.8, multimodal: true, desktop: true }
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
  using db = openDatabase(':memory:')
  const session = initializePrimary(db, 1)
  const arm = { modelId: 'arbitrary', thoughtLevel: '', taskBucket: 'quick_lookup' as const }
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

it('updates v11 in place, preserving existing queued work, user locks and foreign keys across two opens', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hachimi-routing-v11-'))
  const path = join(dir, 'gateway.sqlite')
  try {
    let workerId = ''
    {
      using db = openDatabase(path)
      const session = initializePrimary(db, 1)
      const result = admission(db, session, 'queued-before-upgrade', 2)
      if (result.result !== 'created' || !('worker' in result) || !result.worker) throw new Error('worker expected')
      workerId = result.worker.id
      removeModelRoutingSchema(db)
      saveState(db, 'primary.config', JSON.stringify({
        model: 'legacy-model', thoughtLevel: 'deep', modelConfig: null, thoughtLevelConfig: null, providerVersion: 'legacy',
      }))
      db.exec('PRAGMA user_version = 11')
      expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 11 })
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'model_arm_stats'").get()).toBeUndefined()
    }
    checkLatestReopen(path, (db) => {
      expect(readSessionConfig(db)).toMatchObject({ routingMode: 'pinned', model: 'legacy-model', thoughtLevel: 'deep' })
      expect(findTask(db, workerId)?.executionStatus).toBe('queued')
      expect(readTurnInput(db, workerId).routing).toMatchObject({
        routingMode: 'pinned', pinnedModel: 'legacy-model', pinnedThoughtLevel: 'deep',
      })
      expect(db.prepare("SELECT name FROM pragma_table_list WHERE strict = 1 AND name LIKE 'model_%' ORDER BY name").all()).toEqual([
        { name: 'model_arm_attempts' }, { name: 'model_arm_feedback' }, { name: 'model_arm_stats' }, { name: 'model_capabilities' },
      ])
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
