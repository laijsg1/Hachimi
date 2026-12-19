import { randomUUID } from 'node:crypto'
import { admitWorkerFixture } from './support/worker-admission.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PrimaryMessageRequest, TurnV2 } from '@hachimi/protocol'
import fc from 'fast-check'
import { expect, it } from 'vitest'
import { maxSettledOrder, recordWorkerHandoff, settleContextEntry } from '../src/db/context-archive.ts'
import { recallContext, recallMemorySourceExchanges, recallSource } from '../src/db/context-recall.ts'
import { importConversationHistoryInDb } from '../src/db/conversation-import.ts'
import { recordCronRun, saveCronJob } from '../src/db/cron.ts'
import { recordHeartbeatNotice } from '../src/db/heartbeat.ts'
import { commitRouterMutation } from '../src/db/router-decisions.ts'
import { cloneDatabase, createTemplateDatabase, openDatabase, transaction } from '../src/db/database.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { readFrozenContext, readTaskContext } from '../src/db/primary-read.ts'
import { claimTask, completeTask } from '../src/db/primary-tasks.ts'
import type { QueueLane } from '../src/db/primary-tasks.ts'
import { admitRoutine } from '../src/db/routine-admission.ts'
import { saveRoutine } from '../src/db/routines.ts'
import { insertTimelineMessage } from '../src/db/sessions.ts'
import { admitTaskThreadMessage, createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { beginTurnWithUserMessage, completeTurnTransaction } from '../src/db/turns.ts'
import { beginCancellation, settleCancellation } from '../src/db/steering.ts'
import { initializeMemory, memoryRevision, readMemory, recordHumanMemoryMessage } from '../src/db/memory-items.ts'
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

it('enforces B5 causal sibling boundaries across pre/post-fork turns, legacy back-forks, unarchived sources, same-ms settlement, and imported threads', () => {
  using db = cloneDatabase(templateDb)
  const h = harness(db)
  const sameMs = 5000
  const primary1 = h.direct('PrimaryBeforeFork')

  const createThread = (localId: string, opts: { fromMessageId?: string; watermark?: number; now?: number } = {}) => {
    const now = opts.now ?? sameMs
    const entry = transaction(db, () => createTaskThreadInTransaction(db, h.sessionId, {
      localId, title: localId, text: localId, ...(opts.fromMessageId && { fromMessageId: opts.fromMessageId }),
    }, { runEpoch: 'epoch', now, maxPromptBytes: 10_000 }, { key: localId, ...(opts.watermark !== undefined && { watermark: opts.watermark }) }))
    if (entry.result !== 'created') throw new Error('expected thread')
    const sessionId = entry.taskThread.sessionId
    const claimNext = () => claimTask(db, sessionId, 'worker', 'epoch', now)!
    const admitNext = (text: string) => {
      const admitted = admitTaskThreadMessage(db, sessionId, { localId: `${localId}:${text}`, text }, {
        runEpoch: 'epoch', now, maxPromptBytes: 10_000,
      })
      if (admitted.result !== 'created') throw new Error('expected message')
      return claimNext()
    }
    return { sessionId, turn: claimNext(), admitNext }
  }

  // (a)+(b) Sibling S1 settles Turn 1 BEFORE pFork & T2 are created; T2 settles after S1 Turn 2; all at sameMs!
  const s1 = createThread('SibOne', { now: sameMs })
  expect(completeTask(db, s1.turn, 'completed', sameMs, null, { text: 'SiblingPreForkReply AlphaPre', attachments: [] })).toBeDefined()
  const pFork = h.direct('PrimaryAfterS1')

  const t2Direct = createThread('DirectChild', { now: sameMs })
  const t2Forked = createThread('ForkedChild', { fromMessageId: pFork.message.id, now: sameMs })
  const t2BackForkBeforeS1 = createThread('BackForkBeforeS1', { fromMessageId: primary1.message.id, now: sameMs })

  const s1Turn2 = s1.admitNext('SibOneTurn2')
  // While S1 is running Turn 2, S1 must be excluded from scopes!
  const boundaryFor = (turn: TurnV2) => ({
    sessionId: turn.sessionId,
    watermarkSeq: turn.inputWatermarkSeq,
    maxSettledOrder: readFrozenContext(db, turn.id).maxSettledOrder,
    memoryRevision: turn.memoryRevision,
  })
  expect(recallContext(db, boundaryFor(t2Direct.turn), { query: 'AlphaPre' })).toEqual([])

  expect(completeTask(db, s1Turn2, 'completed', sameMs, null, { text: 'SiblingPostForkReply BetaPost', attachments: [] })).toBeDefined()
  expect(completeTask(db, t2Direct.turn, 'completed', sameMs, null, { text: 'DirectChildTurn1', attachments: [] })).toBeDefined()
  expect(completeTask(db, t2Forked.turn, 'completed', sameMs, null, { text: 'ForkedChildTurn1', attachments: [] })).toBeDefined()
  expect(completeTask(db, t2BackForkBeforeS1.turn, 'completed', sameMs, null, { text: 'BackForkTurn1', attachments: [] })).toBeDefined()

  const t2DirectTurn2 = t2Direct.admitNext('DirectChildTurn2')
  const t2ForkedTurn2 = t2Forked.admitNext('ForkedChildTurn2')
  const t2BackForkTurn2 = t2BackForkBeforeS1.admitNext('BackForkTurn2')
  // Back-fork to primary1 (before s1's anchor on primary) must not see s1
  expect(recallContext(db, boundaryFor(t2BackForkTurn2), { query: 'AlphaPre' })).toEqual([])
  for (const probe of [t2DirectTurn2, t2ForkedTurn2]) {
    const b = boundaryFor(probe)
    expect(recallContext(db, b, { query: 'AlphaPre' })).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: s1.turn.id })]),
    )
    expect(recallContext(db, b, { workerTurnId: s1.turn.id })).toMatchObject([{ id: s1.turn.id }])
    expect(recallSource(db, b, 'worker', s1.turn.id)).toBeDefined()
    expect(recallContext(db, b, { query: 'BetaPost' })).toEqual([])
    expect(recallContext(db, b, { workerTurnId: s1Turn2.id })).toEqual([])
    expect(recallSource(db, b, 'worker', s1Turn2.id)).toBeUndefined()
  }

  // (c.1) Legacy back-fork (source_message_id IS NOT NULL, NO forkSettledOrder in inherited_context)
  // Source primary msg P2 is admitted BEFORE SibLegacy settles, and P2 settles AFTER SibLegacy!
  const p2Admitted = h.admit({ localId: 'p2-slow', text: 'SlowPrimaryOrigin' })
  const p2Router = h.claim('router')
  const legacyFork = createThread('LegacyBackFork', { fromMessageId: p2Admitted.message.id, watermark: p2Admitted.message.seq, now: sameMs + 10 })
  const sibLegacy = createThread('SibLegacy', { now: sameMs + 11 })
  expect(completeTask(db, sibLegacy.turn, 'completed', sameMs + 12, null, { text: 'SibLegacyPostForkLeak', attachments: [] })).toBeDefined()
  h.finish(p2Router, 'SlowPrimaryDone')
  // Strip forkSettledOrder from LegacyBackFork's inherited_context and bump its initial_turn_id maxSettledOrder high
  const legacyInherited = JSON.parse(String(db.prepare('SELECT inherited_context FROM task_threads WHERE session_id = ?').get(legacyFork.sessionId)?.inherited_context)) as Record<string, unknown>
  delete legacyInherited.forkSettledOrder
  db.prepare('UPDATE task_threads SET inherited_context = ? WHERE session_id = ?').run(JSON.stringify(legacyInherited), legacyFork.sessionId)
  const legacyInitCtx = JSON.parse(String(db.prepare('SELECT context FROM turn_inputs WHERE turn_id = ?').get(legacyFork.turn.id)?.context)) as Record<string, unknown>
  legacyInitCtx.maxSettledOrder = maxSettledOrder(db)
  db.prepare('UPDATE turn_inputs SET context = ? WHERE turn_id = ?').run(JSON.stringify(legacyInitCtx), legacyFork.turn.id)
  expect(completeTask(db, legacyFork.turn, 'completed', sameMs + 13, null, { text: 'LegacyDone', attachments: [] })).toBeDefined()
  const legacyTurn2 = legacyFork.admitNext('LegacyTurn2')
  // Must use p2Router's frozen maxSettledOrder (before SibLegacy settled), NOT archived_exchanges or initial_turn_id!
  expect(recallContext(db, boundaryFor(legacyTurn2), { query: 'SibLegacyPostForkLeak' })).toEqual([])
  expect(recallContext(db, boundaryFor(legacyTurn2), { workerTurnId: sibLegacy.turn.id })).toEqual([])

  // (c.2) Unarchived source with missing frozen turn_inputs.context fails closed
  db.prepare('UPDATE turn_inputs SET context = NULL WHERE turn_id = ?').run(p2Router.id)
  expect(recallContext(db, boundaryFor(legacyTurn2), { query: 'AlphaPre' })).toEqual([])

  // (c.2b) Non-integer JSON forkSettledOrder ("999junk", "999999", 999.1) and non-integer $.maxSettledOrder fail closed!
  for (const badOrder of ['999junk', '999999', 999.1] as const) {
    const injectedInherited = { ...legacyInherited, forkSettledOrder: badOrder }
    db.prepare('UPDATE task_threads SET inherited_context = ? WHERE session_id = ?').run(JSON.stringify(injectedInherited), legacyFork.sessionId)
    expect(recallContext(db, boundaryFor(legacyTurn2), { query: 'SibLegacyPostForkLeak' })).toEqual([])
    expect(recallContext(db, boundaryFor(legacyTurn2), { query: 'AlphaPre' })).toEqual([])
  }
  // Write-side & Branch 4b non-integer $.maxSettledOrder also fail closed
  const nonIntPrimary = h.admit({ localId: 'non-int-p', text: 'NonIntPrimary' })
  const nonIntRouter = h.claim('router')
  db.prepare('UPDATE turn_inputs SET context = ? WHERE turn_id = ?').run(
    JSON.stringify({ checkpoint: '', history: [], maxSettledOrder: 999.1 }),
    nonIntRouter.id,
  )
  const nonIntFork = createThread('NonIntFork', { fromMessageId: nonIntPrimary.message.id, watermark: nonIntPrimary.message.seq, now: sameMs + 14 })
  const nonIntForkInherited = JSON.parse(String(db.prepare('SELECT inherited_context FROM task_threads WHERE session_id = ?').get(nonIntFork.sessionId)?.inherited_context)) as Record<string, unknown>
  expect(nonIntForkInherited.forkSettledOrder).toBeUndefined()
  expect(completeTask(db, nonIntFork.turn, 'completed', sameMs + 15, null, { text: 'NonIntForkDone', attachments: [] })).toBeDefined()
  const nonIntForkTurn2 = nonIntFork.admitNext('NonIntForkTurn2')
  expect(recallContext(db, boundaryFor(nonIntForkTurn2), { query: 'AlphaPre' })).toEqual([])

  db.prepare('UPDATE turn_inputs SET context = ? WHERE turn_id = ?').run(
    JSON.stringify({ checkpoint: '', history: [], maxSettledOrder: '999junk' }),
    t2Direct.turn.id,
  )
  expect(recallContext(db, boundaryFor(t2DirectTurn2), { query: 'AlphaPre' })).toEqual([])

  // (c.2c) Corrupted string $.watermark ("10") on a forked thread fails closed instead of widening to anchor.seq - 1
  const watermarkFork = createThread('WatermarkFork', { fromMessageId: pFork.message.id, now: sameMs + 16 })
  expect(completeTask(db, watermarkFork.turn, 'completed', sameMs + 17, null, { text: 'WatermarkForkTurn1', attachments: [] })).toBeDefined()
  const watermarkForkTurn2 = watermarkFork.admitNext('WatermarkForkTurn2')
  // Sanity: with valid integer watermark, both primary and sibling S1 Turn 1 are visible
  expect(recallContext(db, boundaryFor(watermarkForkTurn2), { query: 'PrimaryAfterS1' })).toHaveLength(1)
  expect(recallContext(db, boundaryFor(watermarkForkTurn2), { query: 'AlphaPre' })).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: s1.turn.id })]),
  )
  const wfInherited = JSON.parse(String(db.prepare('SELECT inherited_context FROM task_threads WHERE session_id = ?').get(watermarkFork.sessionId)?.inherited_context)) as Record<string, unknown>
  db.prepare('UPDATE task_threads SET inherited_context = ? WHERE session_id = ?').run(
    JSON.stringify({ ...wfInherited, watermark: String(wfInherited.watermark) }),
    watermarkFork.sessionId,
  )
  expect(recallContext(db, boundaryFor(watermarkForkTurn2), { query: 'PrimaryAfterS1' })).toEqual([])
  expect(recallContext(db, boundaryFor(watermarkForkTurn2), { query: 'AlphaPre' })).toEqual([])

  // (c.3) Imported thread with source_message_id IS NULL and turn_inputs.context = NULL fails closed for siblings
  importConversationHistoryInDb(db, {
    sessionId: h.sessionId,
    importId: 'b5-import',
    referenceNowMs: sameMs + 20,
    sessions: [{
      externalSessionId: 'imp-sib',
      title: 'ImportedSib',
      timestampMs: sameMs + 15,
      messages: [
        { role: 'user', content: 'ImportedSiblingFact' },
        { role: 'assistant', content: 'ImportedSiblingAck' },
      ],
    }],
  })
  const impThread = db.prepare('SELECT task_threads.session_id, task_threads.initial_turn_id, turns.input_watermark_seq FROM task_threads JOIN turns ON turns.id = task_threads.initial_turn_id WHERE task_threads.primary_session_id = ? AND task_threads.source_message_id IS NULL ORDER BY task_threads.rowid DESC LIMIT 1')
    .get(h.sessionId) as { session_id: string; initial_turn_id: string; input_watermark_seq: number } | undefined
  if (impThread) {
    db.prepare('UPDATE turn_inputs SET context = NULL WHERE turn_id = ?').run(impThread.initial_turn_id)
    expect(recallContext(db, { sessionId: impThread.session_id, watermarkSeq: impThread.input_watermark_seq, maxSettledOrder: maxSettledOrder(db) }, { query: 'AlphaPre' })).toEqual([])
  }
})

it('enforces pre-LIMIT batch/steer contamination re-verification, exact BM25 title ranking, AND->OR fallback, and 4096 short-token recall', () => {
  using db = cloneDatabase(templateDb)
  const h = harness(db)
  const now = 10_000

  // (d.1) Valid older 9th match whose title contains EvictSentinel
  const validOlder = h.admit({ localId: 'valid-older', text: 'EvictSentinel valid standalone origin' })
  h.finish(h.claim('router'), 'EvictSentinel valid standalone answer')

  // Seed 8 newer router batches where follower is forgotten and leader's shared reply/attachment/worker contains EvictSentinel,
  // while leader's own user_excerpt does NOT contain EvictSentinel
  for (let i = 0; i < 8; i++) {
    const fId = randomUUID()
    const lId = randomUUID()
    const tF = randomUUID()
    const tL = randomUUID()
    const tW = randomUUID()
    const fMsg = insertTimelineMessage(db, { id: fId, sessionId: h.sessionId, role: 'user', text: `batch follower ${i} secret-${i}`, turnId: null, localId: null, attachments: [], createdAtMs: now + i * 100 })
    const lMsg = insertTimelineMessage(db, { id: lId, sessionId: h.sessionId, role: 'user', text: `LeaderCleanTopic ${i}`, turnId: null, localId: null, attachments: [], createdAtMs: now + i * 100 + 10 })
    recordHumanMemoryMessage(db, fMsg.id)
    recordHumanMemoryMessage(db, lMsg.id)
    db.prepare(`
      INSERT INTO turns (id, session_id, user_message_id, source, title, execution_status, run_epoch, started_at_ms, ended_at_ms)
      VALUES (?, ?, ?, 'router', 'f', 'completed', 'epoch', ?, ?), (?, ?, ?, 'router', 'l', 'completed', 'epoch', ?, ?), (?, ?, ?, 'worker', 'w', 'completed', 'epoch', ?, ?)
    `).run(tF, h.sessionId, fId, now, now + 1, tL, h.sessionId, lId, now, now + 1, tW, h.sessionId, lId, now, now + 1)
    db.prepare('UPDATE messages SET turn_id = ? WHERE id = ?').run(tF, fId)
    db.prepare('UPDATE messages SET turn_id = ? WHERE id = ?').run(tL, lId)
    const replyMsg = insertTimelineMessage(db, { id: randomUUID(), sessionId: h.sessionId, role: 'assistant', text: `EvictSentinel shared batch reply ${i}`, turnId: tW, localId: null, attachments: [], createdAtMs: now + i * 100 + 20 })
    db.prepare('INSERT INTO router_batches (leader_id, high_seq, max_settled_order, prompt_started, reply_id) VALUES (?, ?, 1, 1, ?)').run(tL, lMsg.seq, replyMsg.id)
    db.prepare('INSERT INTO router_batch_members (turn_id, message_id, leader_id, seq) VALUES (?, ?, ?, ?), (?, ?, ?, ?)').run(tF, fId, tL, fMsg.seq, tL, lId, tL, lMsg.seq)
    recordWorkerHandoff(db, tW, now + i * 100 + 30)
    settleContextEntry(db, h.sessionId, fId, now + i * 100 + 40)
    // Inject shared attachment_summary on leader archived_exchange to ensure it is stripped too
    db.prepare('UPDATE archived_exchanges SET attachment_summary = ? WHERE user_message_id = ?').run(`EvictSentinel-attach-${i}.pdf`, lId)
    commitMemoryEdits(db, [{
      op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: `sec_${i}`, content: `secret-${i}`, sourceMessageIds: [fId],
    }], { snapshotRevision: memoryRevision(db), now: now + 5000, redact: (t) => t, author: { kind: 'dream' } })
    const memId = String(db.prepare('SELECT id FROM memory_items WHERE fact_key = ?').get(`sec_${i}`)?.id)
    forgetMemoryItem(db, memId, now + 6000)
  }

  // Also test consumed steer contamination: root + consumed steer forgotten -> entire exchange & worker excluded
  const steerThread = transaction(db, () => createTaskThreadInTransaction(db, h.sessionId, {
    localId: 'steer-thread', title: 'steer-thread', text: 'CleanRootPrompt EvictSentinel',
  }, { runEpoch: 'epoch', now: now + 6100, maxPromptBytes: 10_000 }, { key: 'steer-thread' }))
  if (steerThread.result !== 'created') throw new Error('expected steer thread')
  const stSession = steerThread.taskThread.sessionId
  claimTask(db, stSession, 'worker', 'epoch', now + 6110)!
  const stAppend = admitTaskThreadMessage(db, stSession, {
    localId: 'steer-append', text: 'SteerSecretToken EvictSentinel', interrupt: true,
  }, { runEpoch: 'epoch', now: now + 6120, maxPromptBytes: 10_000 })
  if (stAppend.result !== 'created') throw new Error('expected steer append')
  const settledSteer = settleCancellation(db, stAppend.turn, now + 6130, 'epoch', true)!
  const steeredClaimed = claimTask(db, stSession, 'worker', 'epoch', now + 6140)!
  expect(steeredClaimed.id).toBe(settledSteer.successor?.id)
  expect(completeTask(db, steeredClaimed, 'completed', now + 6150, null, { text: 'Handled SteerSecretToken', attachments: [] })).toBeDefined()
  commitMemoryEdits(db, [{
    op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'steer_secret', content: 'SteerSecretToken', sourceMessageIds: [stAppend.message.id],
  }], { snapshotRevision: memoryRevision(db), now: now + 6500, redact: (t) => t, author: { kind: 'dream' } })
  forgetMemoryItem(db, String(db.prepare("SELECT id FROM memory_items WHERE fact_key = 'steer_secret'").get()?.id), now + 6600)

  // (e.1) BM25 exact precision (title match older vs body-only match newer) + 300+ distractions for 2-char Chinese word
  const titleMatch = h.admit({ localId: 'bm25-title', text: 'PrismKernel 架构设计 星图' })
  h.finish(h.claim('router'), '常规总结文本')
  const bodyMatch = h.admit({ localId: 'bm25-body', text: '普通日常记录' })
  h.finish(h.claim('router'), '这里提到了 PrismKernel 细节')
  for (let i = 0; i < 300; i++) {
    h.direct(`filler noise row number ${i}`)
  }

  const maxSeq = Number(db.prepare('SELECT max(seq) AS s FROM messages WHERE session_id = ?').get(h.sessionId)?.s ?? 0)
  const boundary = { sessionId: h.sessionId, watermarkSeq: maxSeq, maxSettledOrder: maxSettledOrder(db), memoryRevision: memoryRevision(db) }

  // Verify 8 contaminated batch rows + contaminated steer row do NOT evict the valid 9th match!
  const evictRes = recallContext(db, boundary, { query: 'EvictSentinel' })
  expect(evictRes).toHaveLength(1)
  expect(evictRes[0]?.id).toBe(validOlder.message.id)
  expect(recallContext(db, boundary, { workerTurnId: steeredClaimed.id })).toEqual([])
  expect(recallSource(db, boundary, 'worker', steeredClaimed.id)).toBeUndefined()

  // Verify clean leader still returns ONLY its own title, with shared body/attachments/reports/workerTurnId stripped!
  const leaderRes = recallContext(db, boundary, { query: 'LeaderCleanTopic' })
  expect(leaderRes.length).toBeGreaterThanOrEqual(1)
  expect(leaderRes[0]).toMatchObject({ body: '', attachments: '', reports: '[]' })
  expect(leaderRes[0]).not.toHaveProperty('workerTurnId')
  expect(leaderRes[0]).not.toHaveProperty('batch_contaminated')
  expect(leaderRes[0]).not.toHaveProperty('rank_score')

  // Verify BM25 title match ranks strictly ahead of newer body-only match (no 2-decimal rounding!)
  const bm25Res = recallContext(db, boundary, { query: 'PrismKernel' })
  expect(bm25Res.map((r) => r.id)).toEqual([titleMatch.message.id, bodyMatch.message.id])
  expect(bm25Res[0]).not.toHaveProperty('rank_score')

  // Verify AND->OR fallback
  const orRes = recallContext(db, boundary, { query: 'PrismKernel 架构设计 NonExistentToken' })
  expect(orRes.map((r) => r.id)).toEqual([titleMatch.message.id, bodyMatch.message.id])

  // Verify 2-char Chinese token recalls beyond 256 rows (within 4096) and mixed query works
  const shortRes = recallContext(db, boundary, { query: '星图' })
  expect(shortRes.map((r) => r.id)).toEqual([titleMatch.message.id])
  const mixedRes = recallContext(db, boundary, { query: 'PrismKernel 星图' })
  expect(mixedRes.map((r) => r.id)).toEqual([titleMatch.message.id])
  expect(recallMemorySourceExchanges(db, { sessionId: h.sessionId, watermarkSeq: maxSeq, maxSettledOrder: maxSettledOrder(db) }, { category: 'ongoing_fact', factKey: 'sec_0' })).toEqual([])
})
