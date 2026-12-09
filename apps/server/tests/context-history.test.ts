import { admitWorkerFixture } from './support/worker-admission.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PrimaryMessageRequest, TurnV2 } from '@hachimi/protocol'
import fc from 'fast-check'
import { expect, it } from 'vitest'
import { maxSettledOrder } from '../src/db/context-archive.ts'
import { recallContext } from '../src/db/context-recall.ts'
import { recordCronRun, saveCronJob } from '../src/db/cron.ts'
import { recordHeartbeatNotice } from '../src/db/heartbeat.ts'
import { commitRouterMutation } from '../src/db/router-decisions.ts'
import { cloneDatabase, createTemplateDatabase, openDatabase, transaction } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { readFrozenContext, readTaskContext } from '../src/db/primary-read.ts'
import { claimTask, completeTask } from '../src/db/primary-tasks.ts'
import type { QueueLane } from '../src/db/primary-tasks.ts'
import { admitRoutine } from '../src/db/routine-admission.ts'
import { saveRoutine } from '../src/db/routines.ts'
import { admitTaskThreadMessage, createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { beginTurnWithUserMessage, completeTurnTransaction } from '../src/db/turns.ts'
import { beginCancellation, settleCancellation } from '../src/db/steering.ts'
import { initializeMemory, readMemory } from '../src/db/memory-items.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { seedMemoryEdits } from './support/memory.ts'
import { checkLatestReopen, removeContextSchema } from './support/schema.ts'

const templateDb = createTemplateDatabase()

function harness(db: ReturnType<typeof openDatabase>) {
  const sessionId = initializePrimary(db, 1)
  let clock = 2
  function admit(input: PrimaryMessageRequest, deterministic = false) {
    const result = (deterministic ? admitWorkerFixture : admitPrimaryMessage)(db, sessionId, input, {
      now: clock++, deterministic, desktop: false, runEpoch: 'epoch', maxPromptBytes: 12 * 1024 ** 2,
    })
    if (result.result !== 'created') throw new Error('expected admission')
    return result
  }
  function claim(lane: QueueLane) {
    if (lane === 'router') clock += 1001
    const task = claimTask(db, sessionId, lane, 'epoch', clock++)
    if (!task) throw new Error('expected queued task')
    return task
  }
  function finish(task: TurnV2, text?: string) {
    expect(completeTask(db, task, 'completed', clock++, null, text ? { text, attachments: [] } : undefined)).toBeDefined()
  }
  function direct(text: string) {
    const root = admit({ localId: text, text })
    finish(claim('router'), '答复 ' + text)
    return root
  }
  function cancel(task: TurnV2, steer?: string) {
    const current = beginCancellation(db, sessionId, task.id, task.generation, clock++, steer)?.task
    if (!current) throw new Error('expected cancellation')
    const result = settleCancellation(db, current, clock++, 'epoch', true)
    expect(result?.task.executionStatus).toBe('cancelled')
    return result?.successor
  }
  function archived() {
    return db.prepare('SELECT * FROM archived_exchanges ORDER BY user_seq').all()
  }
  function watermark() {
    return Number(db.prepare('SELECT watermark_seq FROM context_checkpoints WHERE session_id = ?').get(sessionId)?.watermark_seq ?? 0)
  }
  function snapshotJson(turn: TurnV2) {
    return db.prepare('SELECT context FROM turn_inputs WHERE turn_id = ?').get(turn.id)?.context
  }
  return { sessionId, admit, claim, finish, direct, cancel, archived, watermark, snapshotJson }
}

it('archives B immediately, stops before live A, folds through a cancellation notice, and keeps the queued read frozen', () => {
  using db = cloneDatabase(templateDb)
  const h = harness(db)
  const prefix = h.direct('prefix')
  const first = h.admit({ localId: 'a', text: 'Delayed alpha' }, true)
  const a = h.claim('worker')
  const second = h.admit({ localId: 'b', text: 'Fast beta' }, true)
  const b = h.claim('worker')
  expect(h.archived().map(({ user_message_id }) => user_message_id)).toEqual([prefix.message.id])
  h.finish(b, '已结案模型 beta')
  expect(h.archived().map(({ user_message_id }) => user_message_id)).toEqual([prefix.message.id, second.message.id])
  for (let i = 0; i < 12; i++) h.direct('tail ' + i)
  expect(h.watermark()).toBe(first.message.seq - 1)
  const observer = h.admit({ localId: 'observer', text: 'queued observer' }, true)
  const snapshot = readFrozenContext(db, observer.turn.id)
  const olderView = { sessionId: h.sessionId, watermarkSeq: observer.turn.inputWatermarkSeq, maxSettledOrder: snapshot.maxSettledOrder }
  expect(recallContext(db, olderView, { workerTurnId: b.id })).toMatchObject([{ body: '已结案模型 beta' }])
  const before = db.prepare('SELECT max(seq) AS seq FROM messages').get()?.seq
  h.cancel(a)
  const notice = db.prepare('SELECT seq,kind FROM messages ORDER BY seq DESC LIMIT 1').get()
  expect(notice).toEqual({ seq: Number(before) + 1, kind: 'system_notice' })
  const archivedA = h.archived().find(({ user_message_id }) => user_message_id === first.message.id)
  expect(archivedA).toMatchObject({ folded_in_checkpoint: 1, settled_seq: expect.any(Number) })
  expect(archivedA?.settled_seq).toBe(notice?.seq)
  expect(Number(archivedA?.settled_order)).toBeGreaterThan(olderView.maxSettledOrder)
  expect(h.watermark()).toBe(second.message.seq + 2)
  const oldWorker = h.claim('worker')
  expect(h.snapshotJson(oldWorker)).toEqual(h.snapshotJson(observer.turn))
  expect(readTaskContext(db, oldWorker).history.map(({ text }) => text)).not.toContain('Delayed alpha')
  for (const input of [{ workerTurnId: a.id }, { query: 'alpha' }, { aroundSeq: first.message.seq }]) {
    expect(recallContext(db, olderView, input).map(({ id }) => id)).not.toEqual(expect.arrayContaining([a.id]))
    expect(recallContext(db, olderView, input).map(({ id }) => id)).not.toEqual(expect.arrayContaining([first.message.id]))
  }
  expect(recallContext(db, { ...olderView, watermarkSeq: Number(notice?.seq), maxSettledOrder: maxSettledOrder(db) }, { workerTurnId: a.id }))
    .toMatchObject([{ id: a.id, category: 'cancelled' }])
})

it('freezes context and memory across dispatch and authenticated steering, indexing each terminal generation', () => {
  using db = cloneDatabase(templateDb)
  const h = harness(db)
  initializeMemory(db, { memory: 'initial' }, 1)
  const root = h.admit({ localId: 'root', text: 'origin' })
  const router = h.claim('router')
  const frozen = h.snapshotJson(router)
  h.admit({ localId: 'memory', text: '记住 later' })
  seedMemoryEdits(db, 3, '记住 later', [{ op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'later', content: 'later' }])
  expect(readMemory(db).items).toContainEqual(expect.objectContaining({ content: 'later' }))
  const worker = commitRouterMutation(db, router, { action: 'dispatch_worker', callId: 'call', opening: '',
    input: { dispatchKey: 'dispatch', title: 'worker', instruction: 'delegated scope' },
  }, 4)
  expect(worker).toBeDefined()
  h.finish(router)
  const first = h.claim('worker')
  expect(h.snapshotJson(first)).toBe(frozen)
  const next = h.cancel(first, 'new user steer')
  expect(next?.memoryRevision).toBe(root.turn.memoryRevision)
  expect(h.archived()).toEqual([])
  expect(db.prepare('SELECT status FROM worker_handoffs WHERE worker_turn_id = ?').get(first.id)).toEqual({ status: 'cancelled' })
  const claimed = h.claim('worker')
  expect(claimed.id).toBe(next?.id)
  expect(h.snapshotJson(claimed)).toBe(frozen)
  expect(readTaskContext(db, claimed)).toMatchObject({ originText: 'origin', steer: 'new user steer',
    memory: [{ category: 'ongoing_fact', factKey: 'legacy_memory_000000', content: 'initial' }] })
  h.finish(claimed, 'final answer')
  expect(h.archived()).toMatchObject([{ user_message_id: root.message.id, worker_turn_id: claimed.id }])
  expect(db.prepare('SELECT status FROM worker_handoffs ORDER BY settled_order').all()).toEqual([
    { status: 'cancelled' }, { status: 'completed' },
  ])
  expect(db.prepare('SELECT count(*) AS count FROM recall_fts').get()).toEqual({ count: 3 })
})

it('archives interleaved direct, worker, cancelled and steered chains exactly once and keeps a contiguous checkpoint', () => {
  const stepArb = fc.tuple(fc.constantFrom('direct', 'worker', 'cancel', 'steer'), fc.nat(50))
  function runSchedule(schedule: [string, number][]) {
    using db = cloneDatabase(templateDb)
    const h = harness(db)
    const active: { action: string; task: TurnV2 }[] = []
    const roots = new Map<string, { seq: number; settled: boolean }>()
    let last = 0
    function check() {
      const archived = h.archived()
      const expected = [...roots].filter(([, root]) => root.settled)
      expect(archived.map(({ user_message_id }) => user_message_id)).toEqual(expected.map(([id]) => id))
      const cutoff = Math.min(Number(archived.at(-12)?.user_seq ?? 0),
        ...[...roots.values()].filter(({ settled }) => !settled).map(({ seq }) => seq))
      expect(archived.filter(({ folded_in_checkpoint }) => folded_in_checkpoint === 1).map(({ user_seq }) => user_seq))
        .toEqual(archived.filter(({ user_seq }) => Number(user_seq) < cutoff).map(({ user_seq }) => user_seq))
      const watermark = h.watermark()
      expect(watermark).toBeGreaterThanOrEqual(last)
      for (const root of roots.values()) {
        if (root.seq <= watermark) expect(root.settled && root.seq < cutoff).toBe(true)
      }
      last = watermark
    }
    function retire(index: number) {
      const [item] = active.splice(index, 1)
      if (!item) return
      const { task, action } = item
      if (action === 'steer') {
        const successor = h.cancel(task, 'authenticated steer')
        check()
        const claimed = h.claim('worker')
        expect(claimed.id).toBe(successor?.id)
        active.push({ action: 'worker', task: claimed })
        return
      }
      if (action === 'cancel') h.cancel(task)
      else h.finish(task, 'worker completed')
      roots.get(task.userMessageId)!.settled = true
      check()
    }
    for (const [index, [action, order]] of schedule.entries()) {
      const text = 'root-' + index
      const root = action === 'direct' ? h.direct(text) : h.admit({ localId: text, text }, true)
      roots.set(root.message.id, { seq: root.message.seq, settled: action === 'direct' })
      if (action !== 'direct') active.push({ action, task: h.claim('worker') })
      check()
      if (active.length && order % 3 !== 0) retire(order % active.length)
    }
    while (active.length) retire(active.length - 1)
    expect(h.archived()).toHaveLength(schedule.length)
    expect(db.prepare('SELECT count(*) AS count FROM recall_fts WHERE doc_kind = ?').get('exchange')).toEqual({ count: schedule.length })
  }
  fc.assert(fc.property(fc.array(stepArb, { minLength: 24, maxLength: 24 }), runSchedule), { numRuns: 15 })
  fc.assert(fc.property(fc.array(stepArb, { minLength: 50, maxLength: 50 }), runSchedule), { numRuns: 3 })
}, 25_000)

it('upgrades v8 in place, preserves queued v1 and NULL snapshots and backfills searchable closed turns exactly once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-context-migration-'))
  const path = join(dir, 'gateway.sqlite')
  const legacy = JSON.stringify({ checkpoint: 'v1 checkpoint', history: [{ role: 'user', text: 'v1 immutable' }] })
  let sessionId: string
  let oldWorker: TurnV2
  let nullWorker: TurnV2
  let completed: TurnV2
  try {
    {
      using db = openDatabase(path)
      const h = harness(db)
      sessionId = h.sessionId
      h.admit({ localId: 'closed', text: 'prior work' }, true)
      completed = h.claim('worker')
      h.finish(completed, 'v8 archived model 模型')
      const old = h.admit({ localId: 'queued', text: 'queued input' }, true)
      const empty = h.admit({ localId: 'null', text: 'legacy null' }, true)
      if (!('worker' in old) || !old.worker || !('worker' in empty) || !empty.worker) throw new Error('workers expected')
      oldWorker = old.worker
      nullWorker = empty.worker
      db.prepare('UPDATE turn_inputs SET context = ? WHERE turn_id = ?').run(legacy, oldWorker.id)
      db.prepare('UPDATE turn_inputs SET context = NULL WHERE turn_id = ?').run(nullWorker.id)
      removeContextSchema(db)
      db.exec('PRAGMA user_version = 8')
    }
    checkLatestReopen(path, (db) => {
      expect(db.prepare('SELECT context FROM turn_inputs WHERE turn_id = ?').get(oldWorker.id)).toEqual({ context: legacy })
      expect(readFrozenContext(db, oldWorker.id)).toMatchObject({ checkpoint: 'v1 checkpoint', maxSettledOrder: 0 })
      expect(readFrozenContext(db, nullWorker.id)).toMatchObject({ checkpoint: '', history: [], maxSettledOrder: 0 })
      expect(db.prepare('SELECT count(*) AS count FROM archived_exchanges').get()).toEqual({ count: 1 })
      expect(db.prepare('SELECT count(*) AS count FROM worker_handoffs').get()).toEqual({ count: 1 })
      expect(db.prepare('SELECT count(*) AS count FROM recall_fts').get()).toEqual({ count: 2 })
      const boundary = { sessionId, maxSettledOrder: maxSettledOrder(db), watermarkSeq: 100 }
      for (const query of ['archived', '模型']) {
        expect(recallContext(db, boundary, { query })).toContainEqual(expect.objectContaining({ id: completed.id }))
      }
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('archives reminder, heartbeat, routine and v1 completion in their own kinds with factual speakers', () => {
  using db = cloneDatabase(templateDb)
  const h = harness(db)
  const { sessionId } = h
  saveCronJob(db, { id: 'cron', sessionId, expression: '* * * * *', timeZone: 'UTC', message: 'reminder',
    enabled: true, createdAtMs: 1, updatedAtMs: 1, nextRunAtMs: 2 })
  const reminder = recordCronRun(db, 'cron', 2, 60_002, 2)
  expect(reminder?.message.role).toBe('assistant')
  const heartbeat = recordHeartbeatNotice(db, sessionId, 'heartbeat notification', 3, {
    day: '1970-01-01', calls: 1, errors: 0, paused: false, lastCheckAtMs: 3, lastCheck: 'notified',
  })
  saveRoutine(db, { id: 'routine', sessionId, expression: '* * * * *', timeZone: 'UTC', name: 'routine',
    prompt: 'configured instructions', enabled: true, createdAtMs: 1, updatedAtMs: 1, nextRunAtMs: 60_002,
    deletedAtMs: null, lastRunAtMs: null, lastStatus: null })
  const routine = admitRoutine(db, sessionId, 'routine', { kind: 'manual', key: 'manual' }, 'epoch', 4)?.task
  expect(routine?.message.role).toBe('system')
  h.finish(h.claim('background'), 'routine outcome')
  const legacy = beginTurnWithUserMessage(db, { sessionId, localId: 'legacy', text: 'legacy question', runEpoch: 'epoch', now: 5 })
  if (!legacy.turn) throw new Error('legacy turn expected')
  completeTurnTransaction(db, { turn: legacy.turn, status: 'completed', now: 6, reason: null,
    reply: { text: 'legacy answer', attachments: [] } })
  expect(h.archived()).toMatchObject([
    { user_message_id: reminder?.message.id, entry_kind: 'reminder', user_excerpt: '', assistant_excerpt: 'reminder' },
    { user_message_id: heartbeat.id, entry_kind: 'heartbeat', user_excerpt: '', assistant_excerpt: 'heartbeat notification' },
    { user_message_id: routine?.message.id, entry_kind: 'routine', user_excerpt: '', assistant_excerpt: 'routine outcome' },
    { user_message_id: legacy.message.id, entry_kind: 'legacy', user_excerpt: 'legacy question', assistant_excerpt: 'legacy answer' },
  ])
})

it('recalls across closed primary and child archives using each session watermark and the frozen settlement order', () => {
  using db = cloneDatabase(templateDb)
  const h = harness(db)
  const primary = h.direct('PrimaryArchiveMarker')
  const branch = (localId: string, fromMessageId?: string) => {
    const options = { runEpoch: 'epoch', now: 50, maxPromptBytes: 10_000 }
    const entry = transaction(db, () => createTaskThreadInTransaction(db, h.sessionId, {
      localId, title: localId, text: localId, fromMessageId,
    }, options, { key: localId }))
    if (entry.result !== 'created') throw new Error('thread expected')
    const { sessionId } = entry.taskThread
    const start = () => claimTask(db, sessionId, 'worker', 'epoch', 51)!
    const next = (text: string) => {
      const admitted = admitTaskThreadMessage(db, sessionId, { localId: text, text }, options)
      if (admitted.result !== 'created') throw new Error('thread message expected')
      return start()
    }
    return { sessionId, turn: start(), next }
  }
  const thread = branch('FirstThreadMarker', primary.message.id)
  const sibling = branch('SiblingMarker')
  h.finish(thread.turn, 'ThreadArchiveMarker 编译')
  h.finish(sibling.turn, 'SiblingArchiveMarker')
  h.direct('AfterBranchMarker')
  const followUp = thread.next('Inside task')
  const boundary = (task: TurnV2) => ({ sessionId: task.sessionId, watermarkSeq: task.inputWatermarkSeq, maxSettledOrder: readFrozenContext(db, task.id).maxSettledOrder })
  const child = (input: Parameters<typeof recallContext>[2]) => recallContext(db, boundary(followUp), input)
  expect(child({ query: 'PrimaryArchiveMarker' })).not.toEqual([])
  expect(child({ query: '编译' })).not.toEqual([])
  expect(child({ query: 'AfterBranchMarker' })).toEqual([])
  expect(child({ workerTurnId: sibling.turn.id })).toEqual([])
  const whileOpen = h.admit({ localId: 'open-read', text: 'Recall an open thread' }).turn
  expect(recallContext(db, boundary(whileOpen), { workerTurnId: thread.turn.id })).toEqual([])
  h.finish(followUp, 'SecondThreadArchiveMarker')
  const main = h.admit({ localId: 'closed-read', text: 'Recall a closed thread' }).turn
  const frozen = boundary(main)
  expect(recallContext(db, frozen, { workerTurnId: thread.turn.id })).toMatchObject([{ id: thread.turn.id, body: 'ThreadArchiveMarker 编译' }])
  expect(recallContext(db, frozen, { query: 'ThreadArchiveMarker' })).not.toEqual([])
  expect(recallContext(db, { ...frozen, maxSettledOrder: 0 }, { query: 'ThreadArchiveMarker' })).toEqual([])
  expect(recallContext(db, { ...frozen, watermarkSeq: primary.message.seq }, { workerTurnId: thread.turn.id })).toEqual([])
})
