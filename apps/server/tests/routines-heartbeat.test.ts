import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { heartbeatStatusResponseSchema, projectFrameV1, wsFrameV2Schema } from '@hachimi/protocol'
import type { RoutineRun, TurnSource } from '@hachimi/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { findCronJob } from '../src/db/cron.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { readHeartbeatState, saveHeartbeatState } from '../src/db/heartbeat.ts'
import { claimTask, completeTask, insertTask, queuedTaskLane, readTurnInput } from '../src/db/primary-tasks.ts'
import { admitRoutine } from '../src/db/routine-admission.ts'
import { insertTimelineMessage, listMessagesV2 } from '../src/db/sessions.ts'
import { beginCancellation, recordOperation, recoverPrimaryTasks, settleCancellation } from '../src/db/steering.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { nextCronRun } from '../src/proactive/cron-schedule.ts'
import { createCronService } from '../src/proactive/cron-service.ts'
import { createRoutineScheduler, RoutineScheduleError } from '../src/proactive/routines.ts'
import { routinePermissionLifetime } from '../src/services/background-approval.ts'
import { createHeartbeatService } from '../src/services/heartbeat-service.ts'
import { checkLatestReopen, removeContextSchema, removeRoutineSchema } from './support/schema.ts'

const minute = 60_000
const hour = 60 * minute
const at = Date.UTC(2026, 10, 26, 10)
const defaults = { name: '核对报告', prompt: '核对最新公开报告', expression: '0 * * * *', timeZone: 'UTC' }
const dbFixture = () => {
  const db = openDatabase(':memory:')
  const sessionId = initializePrimary(db, Date.now())
  return { db, sessionId }
}

afterEach(() => { vi.useRealTimers() })

it.each([
  {
    name: 'spring forward', start: '2026-03-08T06:59:59.000Z', expression: '30 2 * * *',
    omitted: '2026-03-08T07:30:00.000Z',
    dates: ['2026-03-09T06:30:00.000Z', '2026-03-10T06:30:00.000Z', '2026-03-11T06:30:00.000Z'],
  },
  {
    name: 'fall back', start: '2026-11-01T04:00:00.000Z', expression: '30 1 * * *',
    omitted: '2026-11-01T06:30:00.000Z',
    dates: ['2026-11-01T05:30:00.000Z', '2026-11-02T06:30:00.000Z', '2026-11-03T06:30:00.000Z'],
  },
])('shares preview and both real scheduler slots across $name', async ({ start, expression, omitted, dates }) => {
  vi.useFakeTimers({ now: Date.parse(start) })
  const { db, sessionId } = dbFixture()
  using database = db
  const observed: RoutineRun[] = []
  const reminderTimes: number[] = []
  const routine = createRoutineScheduler(database, sessionId, 'epoch', { admitted: ({ run }) => observed.push(run), changed() {} })
  const reminders = createCronService(database, () => reminderTimes.push(Date.now()))
  const input = { expression, timeZone: 'America/New_York' }
  const preview = routine.preview(input)
  expect(preview).toEqual({ nextRuns: dates.map(Date.parse), formattedRuns: dates })

  const job = routine.create({ ...defaults, ...input })
  const reminder = reminders.create({ ...input, sessionId, message: '提醒' })
  if (reminder.result !== 'saved') throw new Error('提醒创建失败')
  try {
    routine.start()
    reminders.start()
    for (const instant of [...preview.nextRuns, Date.parse(omitted)].sort((a, b) => a - b)) {
      await vi.advanceTimersByTimeAsync(instant - Date.now())
      const elapsed = preview.nextRuns.filter((slot) => slot <= instant)
      expect(observed.map(({ scheduledAtMs }) => scheduledAtMs)).toEqual(elapsed)
      expect(reminderTimes).toEqual(elapsed)
      if (elapsed.includes(instant)) {
        const task = claimTask(database, sessionId, 'background', 'epoch', instant)
        expect(task?.source).toBe('routine')
        if (task) completeTask(database, task, 'completed', instant, null)
      }
    }
    expect(routine.list()[0]).toMatchObject({ id: job.id, lastStatus: 'completed' })
    expect(findCronJob(database, reminder.job.id)?.nextRunAtMs).toBe(routine.list()[0]?.nextRunAtMs)
  } finally {
    routine.stop()
    reminders.stop()
  }
})

it('skips the entire repeated hour for every-minute schedules, rejects 6-field cron, invalid cron, or numeric timezone', () => {
  const zone = 'America/New_York'
  expect(nextCronRun('* * * * *', zone, Date.parse('2026-11-01T05:59:59Z'))).toBe(Date.parse('2026-11-01T07:00:00Z'))
  expect(nextCronRun('* * * * *', zone, Date.parse('2026-11-01T06:00:00Z'))).toBe(Date.parse('2026-11-01T07:00:00Z'))
  for (const expression of ['* * * * * *', '0 30 1 * * *', 'H/10 9 * * *', '0 24 * * *', '1 2 3', '@daily']) {
    expect(() => nextCronRun(expression, zone, at)).toThrow()
  }
  for (const zone of ['+08:00', '-0500', 'America/Unknown']) {
    expect(() => nextCronRun(defaults.expression, zone, at)).toThrow()
  }
})

it('enforces routine minimum 15-minute interval, 24 runs/day cap, and rejects one-shot expressions', () => {
  const { db, sessionId } = dbFixture()
  using database = db
  const scheduler = createRoutineScheduler(database, sessionId, 'epoch', { admitted() {}, changed() {} }, () => at)
  for (const bad of ['* * * * * *', '* * * * *', '0,10 9 * * *', '*/15 * * * *', '*/30 * * * *', '0,15,30,45 9-15 * * *', 'at:2026-12-01T15:00:00']) {
    expect(() => scheduler.create({ ...defaults, expression: bad })).toThrow(RoutineScheduleError)
    expect(() => scheduler.preview({ expression: bad, timeZone: 'UTC' })).toThrow(RoutineScheduleError)
  }
  const hourly = scheduler.create({ ...defaults, expression: '0 * * * *' })
  expect(hourly.nextRunAtMs).toBe(at + hour)
  const capped24 = scheduler.create({ ...defaults, expression: '0,15,30,45 9-14 * * *' })
  expect(capped24.enabled).toBe(true)
  expect(() => scheduler.update(hourly.id, { expression: '*/30 * * * *' })).toThrow(RoutineScheduleError)
})

it('migrates v6 data to v11 and preserves existing sessions and foreign key integrity', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hachimi-routine-db-'))
  try {
    const path = join(dir, 'legacy.sqlite')
    const sessionId = (() => {
      using db = openDatabase(path)
      const id = initializePrimary(db, at)
      removeContextSchema(db)
      removeRoutineSchema(db)
      db.exec('DROP INDEX push_tokens_device; ALTER TABLE push_tokens DROP COLUMN device_id; DROP TABLE pairing_codes; DROP TABLE device_tokens; PRAGMA user_version = 6')
      return id
    })()
    checkLatestReopen(path, (db) => {
      expect(initializePrimary(db, at + minute)).toBe(sessionId)
      expect(db.prepare('SELECT count(*) AS count FROM routines').get()?.count).toBe(0)
    })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('coalesces <=24h downtime into one catch-up, skips >24h backlog, advances busy slots, and deduplicates run-now', async () => {
  vi.useFakeTimers({ now: at })
  const { db, sessionId } = dbFixture()
  using database = db
  const admitted = vi.fn()
  const scheduler = createRoutineScheduler(database, sessionId, 'epoch', { admitted, changed() {} })
  const routine = scheduler.create(defaults)
  const ancient = scheduler.create({ ...defaults, name: '久远例程' })
  try {
    scheduler.start()
    scheduler.stop()
    // Downtime of 25 hours for `ancient` (>24h -> skip backlog) vs 2 hours for `routine` (<=24h -> 1 coalesced catch-up)
    db.prepare('UPDATE routines SET next_run_at_ms = ? WHERE id = ?').run(at - 25 * hour, ancient.id)
    vi.setSystemTime(at + 2 * hour + 10 * minute)
    scheduler.start()
    expect(admitted).toHaveBeenCalledTimes(1)
    expect(admitted.mock.calls[0]?.[0]).toMatchObject({ run: { routineId: routine.id, scheduledAtMs: at + hour } })
    expect(scheduler.list().find(({ id }) => id === ancient.id)).toMatchObject({
      nextRunAtMs: at + 3 * hour, lastRunAtMs: null, recentRuns: [],
    })
    expect(scheduler.list().find(({ id }) => id === routine.id)).toMatchObject({
      nextRunAtMs: at + 3 * hour,
    })
    const initialTask = claimTask(database, sessionId, 'background', 'epoch', Date.now())
    if (initialTask) completeTask(database, initialTask, 'completed', Date.now(), null)
    scheduler.update(ancient.id, { enabled: false })
    admitted.mockClear()

    expect(scheduler.update(routine.id, { enabled: false })?.nextRunAtMs).toBeNull()
    await vi.advanceTimersByTimeAsync(hour)
    expect(admitted).not.toHaveBeenCalled()
    expect(scheduler.update(routine.id, { enabled: true })?.nextRunAtMs).toBe(at + 4 * hour)
    const first = scheduler.runNow(routine.id, 'once')
    expect(first).toMatchObject({ status: 'queued', idempotencyKey: 'once' })
    expect(scheduler.runNow(routine.id, 'once')).toEqual(first)
    expect(scheduler.runNow(routine.id, 'second')).toMatchObject({ status: 'skipped', skipReason: 'routine_busy', turnId: null })
    const task = claimTask(database, sessionId, 'background', 'epoch', Date.now())
    if (!task) throw new Error('缺少例程任务')
    expect(task).toMatchObject({ source: 'routine', title: routine.name, memoryRevision: 1 })
    expect(readTurnInput(database, task.id).instruction).toBe(routine.prompt)
    const cancelling = beginCancellation(database, sessionId, task.id, 1, Date.now())
    expect(cancelling?.task.executionStatus).toBe('cancelling')
    await vi.advanceTimersByTimeAsync(50 * minute)
    const entry = scheduler.list().find(({ id }) => id === routine.id)
    expect(entry).toMatchObject({
      nextRunAtMs: at + 5 * hour, lastRunAtMs: at + 3 * hour + 10 * minute, lastStatus: 'skipped',
      recentRuns: [
        { status: 'skipped', skipReason: 'routine_busy', scheduledAtMs: at + 4 * hour, turnId: null },
        { status: 'skipped', scheduledAtMs: null },
        { status: 'running', id: first?.id },
        { status: 'completed', triggerKind: 'scheduled', scheduledAtMs: at + hour },
      ],
    })
    if (!cancelling || !first || !entry?.recentRuns[0]) throw new Error('缺少运行记录')
    settleCancellation(database, cancelling.task, Date.now(), 'epoch', true)
    expect(scheduler.runNow(routine.id, 'once')).toMatchObject({ id: first.id, status: 'cancelled' })
    expect(scheduler.list().find(({ id }) => id === routine.id)?.lastStatus).toBe('cancelled')

    const insert = database.prepare(`
      INSERT INTO routine_runs(id, routine_id, trigger_kind, scheduled_at_ms, status, created_at_ms)
      VALUES (?, ?, 'scheduled', ?, 'skipped', ?)
    `)
    expect(() => insert.run('different', routine.id, entry.recentRuns[0]!.scheduledAtMs, at)).toThrow(/scheduled_at_ms/u)
    expect(() => insert.run(first.id, routine.id, at + 5 * hour, at)).toThrow(/routine_runs.id/u)
    db.prepare('UPDATE routines SET next_run_at_ms = ? WHERE id = ?').run(at + 4 * hour, routine.id)
    expect(admitRoutine(database, sessionId, routine.id, {
      kind: 'scheduled', slot: at + 4 * hour, next: () => at + 5 * hour,
    }, 'epoch', Date.now())).toBeUndefined()
    expect(scheduler.list().find(({ id }) => id === routine.id)?.recentRuns).toHaveLength(4)
  } finally { scheduler.stop() }
})

it('rolls back every admission write if recording a scheduled run fails', () => {
  const { db, sessionId } = dbFixture()
  using database = db
  const scheduler = createRoutineScheduler(database, sessionId, 'epoch', { admitted() {}, changed() {} }, () => at)
  const routine = scheduler.create(defaults)
  database.exec(`
    CREATE TRIGGER reject_run BEFORE INSERT ON routine_runs BEGIN
      SELECT RAISE(ABORT, 'fixture rejection');
    END
  `)
  expect(() => admitRoutine(database, sessionId, routine.id, {
    kind: 'scheduled', slot: at + hour, next: () => at + 2 * hour,
  }, 'epoch', at + hour)).toThrow('fixture rejection')
  expect(scheduler.list()[0]).toMatchObject({ recentRuns: [], nextRunAtMs: at + hour, lastRunAtMs: null, lastStatus: null })
  expect(database.prepare('SELECT id FROM turns').all()).toEqual([])
  expect(database.prepare('SELECT turn_id FROM turn_inputs').all()).toEqual([])
  expect(listMessagesV2(database, sessionId, { limit: 5 })).toEqual([])
})

it('claims queued user, router and worker turns before routines and heartbeat, FIFO across available lanes', () => {
  const { db, sessionId } = dbFixture()
  using database = db
  const order: TurnSource[] = ['heartbeat', 'routine', 'user', 'router', 'worker', 'heartbeat', 'routine']
  const ids = order.map((source, index) => transaction(database, () => {
    const id = String(index)
    const task = insertTask(database, {
      id, sessionId, userMessageId: 'message-' + id, source, title: 'priority',
      inputWatermarkSeq: index + 1, memoryRevision: 1, runEpoch: 'epoch', now: at,
    })
    insertTimelineMessage(database, {
      id: task.userMessageId, sessionId, turnId: id, role: 'system', text: '', localId: null, createdAtMs: at, attachments: [],
    })
    return id
  }))
  expect(queuedTaskLane(database, sessionId, ['worker'])).toBe('router')
  expect(queuedTaskLane(database, sessionId, ['router'])).toBe('worker')
  expect(queuedTaskLane(database, sessionId, ['router', 'worker'])).toBe('background')
  expect(ids.map(() => {
    const lane = queuedTaskLane(database, sessionId)
    return lane && claimTask(database, sessionId, lane, 'epoch', at)?.id
  })).toEqual([ids[2], ids[3], ids[4], ids[1], ids[6], ids[0], ids[5]])
  expect(queuedTaskLane(database, sessionId)).toBeUndefined()
})

it('keeps the run attached to a known-clean steer successor and recovers an interrupted execution honestly', () => {
  const { db, sessionId } = dbFixture()
  using database = db
  const scheduler = createRoutineScheduler(database, sessionId, 'epoch', { admitted() {}, changed() {} }, () => at)
  const routine = scheduler.create(defaults)
  const run = scheduler.runNow(routine.id, 'once')
  if (!run?.turnId) throw new Error('缺少运行任务')
  expect(beginCancellation(database, sessionId, run.turnId, 2, at, '新指令')).toBeUndefined()
  const cancelling = beginCancellation(database, sessionId, run.turnId, 1, at, '新指令')
  if (!cancelling) throw new Error('缺少取消记录')
  const successor = settleCancellation(database, cancelling.task, at, 'epoch', true)
  expect(successor).toMatchObject({ task: { executionStatus: 'cancelled' }, successor: { source: 'routine', generation: 2 } })
  expect(claimTask(database, sessionId, 'worker', 'epoch', at)).toBeUndefined()
  const next = claimTask(database, sessionId, 'background', 'epoch', at)
  expect(scheduler.runNow(routine.id, 'once')).toMatchObject({ id: run.id, turnId: next?.id, status: 'running' })
  recoverPrimaryTasks(database, at + minute, 'new-epoch')
  expect(scheduler.list()[0]).toMatchObject({ lastStatus: 'interrupted_unknown', recentRuns: [{ id: run.id, status: 'interrupted_unknown' }] })
})

it.each(['stop', 'conflict', 'late write'])('holds or cancels pending routine steer on %s', (kind) => {
  const { db, sessionId } = dbFixture()
  using database = db
  const scheduler = createRoutineScheduler(db, sessionId, 'epoch', { admitted() {}, changed() {} }, () => at)
  const routine = scheduler.create(defaults)
  const id = scheduler.runNow(routine.id, 'first')!.turnId!
  const { task } = beginCancellation(db, sessionId, id, 1, at, 'redirect')!
  if (kind === 'conflict') {
    db.prepare("UPDATE turns SET execution_status='cancelled',ended_at_ms=? WHERE id=?").run(at, id)
    expect(scheduler.runNow(routine.id, 'second')?.status).toBe('queued')
    recoverPrimaryTasks(db, at + 1, 'new')
    expect(db.prepare("SELECT text FROM messages WHERE text LIKE '%该例程已有其他执行中的任务%'").get()).toBeDefined()
  } else {
    if (kind === 'stop') expect(beginCancellation(db, sessionId, id, 1, at)).toMatchObject({ task: { executionStatus: 'cancelling' } })
    else {
      expect(recordOperation(db, task, 'active', null, 'dispatched_unknown', at)).toBeUndefined()
      expect(recordOperation(db, task, 'passive', null, 'dispatched_unknown', at, { allowCancelling: true })).toBeDefined()
    }
    const result = settleCancellation(db, task, at, 'epoch', true)
    expect(result?.successor).toBeUndefined()
    // NoSteerReplayAfterUncertainWrite applies even when ACP first observes the write during cancellation.
    if (kind === 'late write') expect(result?.task.executionStatus).toBe('interrupted_unknown')
  }
  expect(database.prepare('SELECT status,successor_turn_id FROM steer_queue WHERE target_turn_id=?').get(id))
    .toEqual({ status: kind === 'stop' ? 'cancelled' : 'needs_review', successor_turn_id: null })
})

it('caps background approvals at 15 minutes', () => {
  expect(routinePermissionLifetime()).toBe(15 * minute)
  expect(routinePermissionLifetime(90 * minute)).toBe(15 * minute)
  expect(routinePermissionLifetime(500)).toBe(500)
})

it('persists user preference with ops precedence and allows user recovery from circuit-breaker via PATCH', async () => {
  using db = openDatabase(':memory:')
  const dir = mkdtempSync(join(tmpdir(), 'hachimi-heartbeat-status-'))
  try {
    writeFileSync(join(dir, 'HEARTBEAT.md'), '## Active Tasks\n- [ ] [检查报告](https://example.test/private) <b>新内容</b>\n<!-- 隐藏任务 -->\n## 备注\n- 不可见')
    const options = { workspace: dir, intervalMs: minute, dailyLimit: 12, errorLimit: 3,
      activeHours: { timeZone: 'UTC', startMinute: 0, endMinute: 0 } }
    const changed = vi.fn()
    const wake = vi.fn()
    const disabled = createHeartbeatService(db, dir, undefined, false, changed, wake, () => at)
    expect(heartbeatStatusResponseSchema.parse(await disabled.status()).status).toBe('disabled_by_ops')
    expect(() => disabled.patch({ userEnabled: true })).toThrow('运维已禁用 Heartbeat')
    const service = createHeartbeatService(db, dir, options, false, changed, wake, () => at)
    expect(await service.status()).toMatchObject({ status: 'active', activeTasksSummary: ['检查报告 新内容'] })
    expect(await service.patch({ userEnabled: false })).toMatchObject({ status: 'off_by_user' })
    expect((await createHeartbeatService(db, dir, options, false, changed, wake).status()).status).toBe('off_by_user')
    saveHeartbeatState(db, { paused: true, pauseReason: '执行器限流', day: '2026-11-26', calls: 3, errors: 3, lastCheck: 'paused', lastCheckAtMs: at })
    expect(await service.status()).toMatchObject({ status: 'circuit_broken', pauseReason: '执行器限流', errors: 3, callsToday: 3 })
    expect(await service.patch({ userEnabled: false })).toMatchObject({ status: 'circuit_broken', userEnabled: false })
    expect(readHeartbeatState(db)).toMatchObject({ paused: true, errors: 3 })
    expect(wake).not.toHaveBeenCalled()
    expect(await service.patch({ userEnabled: true })).toMatchObject({
      status: 'active', userEnabled: true, pauseReason: null, errors: 0, lastCheck: 'silent',
    })
    expect(readHeartbeatState(db)).toMatchObject({ paused: false, errors: 0 })
    expect(readHeartbeatState(db)?.pauseReason).toBeUndefined()
    expect(wake).toHaveBeenCalledTimes(1)
    saveHeartbeatState(db, { paused: true, pauseReason: '执行器限流', day: '2026-11-26', calls: 3, errors: 3, lastCheck: 'paused', lastCheckAtMs: at })
    createHeartbeatService(db, dir, undefined, true, changed, wake)
    expect(await service.status()).toMatchObject({ status: 'active', pauseReason: null, errors: 0 })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it.each([
  { type: 'routine.updated', routineId: 'routine' },
  { type: 'heartbeat.updated' },
  { type: 'reminder.updated' },
])('keeps $type out of the v1 projection', (event) => {
  const frame = wsFrameV2Schema.parse({ version: 2, kind: 'persistent', ...event })
  expect(projectFrameV1(frame)).toBeUndefined()
})
