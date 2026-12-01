import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { openDatabase, transaction } from '../src/db/database.ts'
import { modelRoutingSchema } from '../src/db/migration-model-routing.ts'
import { modelArmStats, reconcileModelFeedback, recordModelAttempt } from '../src/db/model-arm-stats.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask, findTask, insertTask, readTurnInput } from '../src/db/primary-tasks.ts'
import { saveState } from '../src/db/runtime-state.ts'
import { createSession, insertTimelineMessage } from '../src/db/sessions.ts'
import { initializePrimary, readSessionConfig } from '../src/db/workbench-state.ts'
import { checkLatestReopen, removeModelRoutingSchema } from './support/schema.ts'

const legacyBuckets = ['quick_lookup', 'web_research', 'browser_interact', 'code_verify', 'deep_synthesis', 'multimodal_task'] as const
type LegacyBucket = typeof legacyBuckets[number]

function databaseFile(check: (path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'hachimi-routing-v17-'))
  try {
    check(join(dir, 'gateway.sqlite'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function expectRoutingSchema(db: ReturnType<typeof openDatabase>) {
  expect(db.prepare("SELECT name, strict FROM pragma_table_list WHERE name IN ('model_arm_stats', 'model_arm_stats_v16') ORDER BY name").all())
    .toEqual([{ name: 'model_arm_stats', strict: 1 }, { name: 'model_arm_stats_v16', strict: 1 }])
  expect(db.prepare("SELECT name, pk FROM pragma_table_info('model_arm_stats') WHERE pk > 0 ORDER BY pk").all())
    .toEqual([{ name: 'model_id', pk: 1 }, { name: 'thought_level', pk: 2 }])
  for (const table of ['model_arm_stats', 'model_arm_attempts', 'turn_inputs']) {
    expect(db.prepare('SELECT name FROM pragma_table_info(?) WHERE name = ?').get(table, 'task_bucket')).toBeUndefined()
  }
}

it('creates an empty v17 routing ledger from version zero', () => databaseFile((path) => {
  checkLatestReopen(path, (db) => {
    expectRoutingSchema(db)
    expect(db.prepare('SELECT * FROM model_arm_stats').all()).toEqual([])
    expect(db.prepare('SELECT * FROM model_arm_stats_v16').all()).toEqual([])
  })
}))

it('updates v11 in place, preserving queued work, user locks and foreign keys across two opens', () => databaseFile((path) => {
  let workerId: string
  {
    using db = openDatabase(path)
    const session = initializePrimary(db, 1)
    const result = admitPrimaryMessage(db, session, { localId: 'queued-before-upgrade', text: 'Read the agenda' }, {
      now: 2, runEpoch: 'migration', desktop: false, deterministic: true, maxPromptBytes: 100_000,
    })
    if (result.result !== 'created' || !('worker' in result) || !result.worker) throw new Error('worker expected')
    workerId = result.worker.id
    removeModelRoutingSchema(db)
    saveState(db, 'primary.config', JSON.stringify({
      model: 'legacy-model', thoughtLevel: 'deep', modelConfig: null, thoughtLevelConfig: null, providerVersion: 'legacy',
    }))
    db.exec('PRAGMA user_version = 11')
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'model_arm_stats'").get()).toBeUndefined()
  }
  checkLatestReopen(path, (db) => {
    expectRoutingSchema(db)
    expect(readSessionConfig(db)).toMatchObject({ routingMode: 'pinned', model: 'legacy-model', thoughtLevel: 'deep' })
    expect(findTask(db, workerId)?.executionStatus).toBe('queued')
    expect(readTurnInput(db, workerId).routing).toMatchObject({
      routingMode: 'pinned', pinnedModel: 'legacy-model', pinnedThoughtLevel: 'deep',
    })
  })
}))

type Attempt = {
  turnId: string; modelId: string; thoughtLevel: string; bucket: LegacyBucket; attemptNo: number; startedAt: number
}
type Feedback = {
  attempt: Attempt; signal: Parameters<typeof reconcileModelFeedback>[2]; recordedAt: number
}

function attempt(turnId: string, bucket: LegacyBucket, modelId = 'mixed', thoughtLevel = 'high', attemptNo = 1): Attempt {
  return { turnId, bucket, modelId, thoughtLevel, attemptNo, startedAt: 100 }
}

function seedAttempts(db: ReturnType<typeof openDatabase>, attempts: Attempt[], legacy = false) {
  const { id: sessionId } = createSession(db, 'migration', 1)
  const message = insertTimelineMessage(db, {
    id: 'migration-input', sessionId, turnId: null, localId: null, role: 'user', text: 'Fixture task', attachments: [], createdAtMs: 1,
  })
  const seeded = new Set<string>()
  for (const { turnId, modelId, thoughtLevel, bucket, attemptNo, startedAt } of attempts) {
    if (!seeded.has(turnId)) {
      insertTask(db, { id: turnId, sessionId, userMessageId: message.id, source: 'worker', title: turnId,
        inputWatermarkSeq: message.seq, memoryRevision: 1, runEpoch: 'migration', now: startedAt })
      expect(claimTask(db, sessionId, 'worker', 'migration', startedAt)?.id).toBe(turnId)
      seeded.add(turnId)
    }
    if (legacy) {
      db.prepare(`
        INSERT INTO model_arm_attempts (turn_id, attempt_no, task_bucket, model_id, thought_level, routing_mode, provider_version, started_at_ms)
        VALUES (?, ?, ?, ?, ?, 'auto', 'fixture', ?)
      `).run(turnId, attemptNo, bucket, modelId, thoughtLevel, startedAt)
    } else {
      const task = findTask(db, turnId)!
      expect(recordModelAttempt(db, task, { modelId, thoughtLevel, routingMode: 'auto', attemptNo }, 'fixture', startedAt)).toBe(true)
    }
  }
}

function applyFeedback(db: ReturnType<typeof openDatabase>, events: Feedback[]) {
  transaction(db, () => {
    for (const { attempt: { turnId, attemptNo }, signal, recordedAt } of events) {
      expect(reconcileModelFeedback(db, turnId, signal, recordedAt, attemptNo)).toBe(true)
    }
  })
}

function seedLegacyLedger(db: ReturnType<typeof openDatabase>, attempts: Attempt[], events: Feedback[]) {
  seedAttempts(db, attempts, true)
  const oldFeedback = new Map<Feedback, ReturnType<typeof feedbackRows>[number]>()
  // Separate ledgers produce the snapshots and sample numbers that v16 kept per bucket.
  for (const [bucket, bucketAttempts] of Map.groupBy(attempts, ({ bucket }) => bucket)) {
    using isolated = openDatabase(':memory:')
    const bucketEvents = events.filter(({ attempt }) => attempt.bucket === bucket)
    seedAttempts(isolated, bucketAttempts)
    applyFeedback(isolated, bucketEvents)
    for (const row of isolated.prepare('SELECT * FROM model_arm_stats').all()) {
      db.prepare('INSERT INTO model_arm_stats VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(bucket, ...Object.values(row))
    }
    const rows = feedbackRows(isolated)
    for (const [index, event] of bucketEvents.entries()) oldFeedback.set(event, rows[index]!)
  }
  const insert = db.prepare('INSERT INTO model_arm_feedback VALUES (?, ?, ?, ?, ?, ?)')
  for (const event of events) insert.run(...Object.values(oldFeedback.get(event)!))
}

function feedbackRows(db: ReturnType<typeof openDatabase>) {
  return db.prepare('SELECT * FROM model_arm_feedback ORDER BY rowid ASC').all()
}

function ledgerRows(db: ReturnType<typeof openDatabase>) {
  return db.prepare('SELECT * FROM model_arm_stats ORDER BY model_id, thought_level').all()
}

it('preserves a single historical bucket and replays merged attempts exactly like a fresh v17 ledger', () => databaseFile((path) => {
  const limited = attempt('z-limited', 'web_research')
  const completed = attempt('a-completed', 'quick_lookup')
  const corrected = attempt('second-completion', 'web_research')
  const failed = attempt('failed', 'code_verify')
  const otherAttempt = attempt('second-completion', 'code_verify', 'mixed', 'high', 2)
  const singleLimited = attempt('z-single-limited', 'quick_lookup', 'mixed', 'low')
  const singleCompleted = attempt('a-single-completed', 'quick_lookup', 'mixed', 'low')
  const limits = legacyBuckets.map((bucket, index) => attempt('limit-' + index, bucket, 'only-limits'))
  const eventless = attempt('eventless', 'browser_interact', 'no-feedback')
  const attempts = [limited, completed, corrected, failed, otherAttempt, singleLimited, singleCompleted, ...limits, eventless]
  const events: Feedback[] = [
    { attempt: limited, signal: 'rate_limited', recordedAt: 200 },
    { attempt: completed, signal: 'completed', recordedAt: 200 },
    { attempt: corrected, signal: 'completed', recordedAt: 215 },
    { attempt: failed, signal: 'failed', recordedAt: 223 },
    { attempt: completed, signal: 'downloaded', recordedAt: 230 },
    { attempt: otherAttempt, signal: 'corrected', recordedAt: 233 },
    { attempt: corrected, signal: 'corrected', recordedAt: 235 },
    { attempt: singleLimited, signal: 'rate_limited', recordedAt: 400 },
    { attempt: singleCompleted, signal: 'completed', recordedAt: 400 },
    ...limits.map((attempt, index) => ({ attempt, signal: 'rate_limited' as const, recordedAt: 500 + index })),
  ]
  const historicalConfig = '{ "execution": { "taskBucket": "web_research" } }'
  const before = (() => {
    using db = openDatabase(path, 16)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 16 })
    seedLegacyLedger(db, attempts, events)
    db.prepare('UPDATE turns SET provider_config = ? WHERE id = ?').run(historicalConfig, completed.turnId)
    db.prepare('INSERT INTO turn_inputs (turn_id, instruction, task_bucket, complexity_score) VALUES (?, ?, ?, ?)')
      .run(completed.turnId, 'Retain the input score', completed.bucket, 0.8)
    // Retain the stored EMA for a single bucket even when it differs from the replayed value.
    db.exec("UPDATE model_arm_stats SET latency_ema_ms = 12345 WHERE thought_level = 'low'")
    const stats = db.prepare('SELECT * FROM model_arm_stats ORDER BY task_bucket, model_id, thought_level').all()
    const samples = feedbackRows(db)
    expect(samples.find((row) => row.turn_id === corrected.turnId && row.signal_kind === 'completed')?.sample_no).toBe(1)
    return { stats, samples }
  })()
  using fresh = openDatabase(':memory:')
  seedAttempts(fresh, attempts)
  applyFeedback(fresh, events)
  checkLatestReopen(path, (db) => {
    expectRoutingSchema(db)
    expect(db.prepare('SELECT * FROM model_arm_stats_v16 ORDER BY task_bucket, model_id, thought_level').all()).toEqual(before.stats)
    const single = before.stats.find((row) => row.thought_level === 'low')!
    const { task_bucket: oldBucket, ...singleStats } = single
    expect(oldBucket).toBe(singleCompleted.bucket)
    expect(singleStats).toMatchObject({ consecutive_429: 0, cooldown_until_ms: 15_400, updated_at_ms: 400 })
    expect(ledgerRows(db)).toEqual(ledgerRows(fresh).map((row) => row.thought_level === 'low' ? singleStats : row))
    const migrated = feedbackRows(db)
    expect(migrated).toEqual(feedbackRows(fresh))
    expect(migrated.filter((row) => row.turn_id === singleCompleted.turnId || row.turn_id === singleLimited.turnId))
      .toEqual(before.samples.filter((row) => row.turn_id === singleCompleted.turnId || row.turn_id === singleLimited.turnId))
    expect(migrated.find((row) => row.turn_id === corrected.turnId && row.signal_kind === 'completed')?.sample_no).toBe(2)
    expect(modelArmStats(db, { modelId: 'only-limits', thoughtLevel: 'high' })).toEqual({
      alpha: 2, beta: 1, latency_ema_ms: 15_000, sample_count: 0, consecutive_429: 6, cooldown_until_ms: 480_505,
    })
    const allAttempts = 'SELECT * FROM model_arm_attempts ORDER BY turn_id, attempt_no'
    expect(db.prepare(allAttempts).all()).toEqual(fresh.prepare(allAttempts).all())
    expect(db.prepare('SELECT * FROM model_arm_feedback WHERE turn_id = ?').all(eventless.turnId)).toEqual([])
    expect(readTurnInput(db, completed.turnId).routing.complexityScore).toBe(0.8)
    expect(db.prepare('SELECT provider_config FROM turns WHERE id = ?').get(completed.turnId)?.provider_config).toBe(historicalConfig)
  })
}))

it('rolls back the schema and sample renumbering if replay fails', () => databaseFile((path) => {
  const first = attempt('first', 'quick_lookup')
  const second = attempt('second', 'web_research')
  const original = (() => {
    using db = openDatabase(path, 16)
    seedLegacyLedger(db, [first, second], [
      { attempt: first, signal: 'completed', recordedAt: 201 },
      { attempt: second, signal: 'failed', recordedAt: 202 },
      { attempt: first, signal: 'downloaded', recordedAt: 203 },
    ])
    db.exec(`
      CREATE TRIGGER reject_renumber BEFORE UPDATE OF sample_no ON model_arm_feedback
      WHEN NEW.signal_kind = 'downloaded' BEGIN SELECT raise(ABORT, 'fixture replay failure'); END;
    `)
    return { stats: ledgerRows(db), feedback: feedbackRows(db) }
  })()
  expect(() => openDatabase(path)).toThrow('fixture replay failure')
  using db = openDatabase(path, 16)
  expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 16 })
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'model_arm_stats_v16'").get()).toBeUndefined()
  expect(ledgerRows(db)).toEqual(original.stats)
  expect(feedbackRows(db)).toEqual(original.feedback)
}))

it('builds v12 directly with exactly the six historical routing bucket values', () => {
  using db = openDatabase(':memory:')
  removeModelRoutingSchema(db)
  db.exec('PRAGMA user_version = 11')
  transaction(db, () => modelRoutingSchema(db))
  expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 12 })
  const insert = db.prepare('INSERT INTO model_arm_stats (task_bucket, model_id, updated_at_ms) VALUES (?, ?, 1)')
  for (const bucket of legacyBuckets) insert.run(bucket, 'legacy-model')
  expect(() => insert.run('unknown', 'legacy-model')).toThrow(/CHECK constraint/u)
  expect(db.prepare('SELECT task_bucket FROM model_arm_stats ORDER BY rowid').all())
    .toEqual(legacyBuckets.map((task_bucket) => ({ task_bucket })))
})
