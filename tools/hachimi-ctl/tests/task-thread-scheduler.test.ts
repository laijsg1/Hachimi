import { expect, it } from 'vitest'
import { routineRunSchema, routineSchema } from '@hachimi/protocol'
import { initializePrimary } from '../../../apps/server/src/db/workbench-state.ts'
import { completeTask } from '../../../apps/server/src/db/primary-tasks.ts'
import { admitTaskThreadMessage, createTaskThreadInTransaction } from '../../../apps/server/src/db/task-thread-admission.ts'
import { createPrimaryScheduler } from '../../../apps/server/src/services/primary-scheduler.ts'
import { openDatabase, transaction } from '../../../apps/server/src/db/database.ts'
import { createMemoryBudget, gatewayReserveBytes, routerReserveBytes, workerStartupPeakBytes, workerSteadyBytes } from '../../../apps/server/src/services/memory-budget.ts'
import { chunk, gate, workbenchFixture } from './support/workbench.ts'
import { threadApi } from './support/task-threads.ts'

const poll = { timeout: 7500 }
const permission = {
  type: 'permission', toolCall: { toolCallId: 'outside-write', kind: 'execute', title: 'External change' },
  options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
  expect: { outcome: 'selected', optionId: 'allow' },
}

const oneWorkerMemory = gatewayReserveBytes + routerReserveBytes + workerStartupPeakBytes + workerSteadyBytes

it.each([
  { label: 'single physical slot', workerSlots: 1, immediate: false },
  { label: 'two slots with one-worker memory', workerSlots: 2, workerMemoryBytes: oneWorkerMemory, immediate: false },
  { label: 'two effective slots', workerSlots: 2, immediate: true },
])('prioritizes an active child conversation over routines with $label', async ({ workerSlots, workerMemoryBytes, immediate }) => {
  const fixture = await workbenchFixture()
  try {
    await fixture.start({ steps: [], variants: [
      { startsWith: 'First routine', steps: [permission, gate('approval-drain'), chunk('First routine finished')] },
      { startsWith: 'Second routine', steps: [gate('second-routine'), chunk('Second routine finished')] },
      { startsWith: 'Human request', steps: [gate('user-task'), chunk('User task finished')] },
    ] }, { workerSlots, workerMemoryBytes })
    async function queueRoutine(name: string) {
      const routine = routineSchema.parse(await (await fixture.api('routines', 'POST', {
        name, prompt: name, expression: '0 9 * * *', timeZone: 'UTC',
      })).json())
      return routineRunSchema.parse(await (await fixture.api('routines/' + routine.id + '/run-now', 'POST', { idempotencyKey: name })).json())
    }
    const first = await queueRoutine('First routine')
    await expect.poll(async () => (await fixture.bootstrap()).pendingPermissions.length, poll).toBe(1)
    const second = await queueRoutine('Second routine')
    const threads = threadApi(fixture)
    const user = await threads.create({ localId: 'human', title: 'Human task', text: 'Human request' })
    const child = () => threads.bootstrap(user.taskThread.sessionId)
    if (immediate) await expect.poll(() => fixture.reached('user-task'), poll).toBe(true)
    else expect((await child()).taskThread.status).toBe('queued')
    const state = async (id: string | null) => (await fixture.tasks()).find((task) => task.id === id)?.executionStatus
    expect(await state(first.turnId)).toBe('running')
    expect(await state(second.turnId)).toBe('queued')
    const pending = (await fixture.bootstrap()).pendingPermissions[0]!
    expect((await fixture.api('permissions/' + pending.id + '/resolve', 'POST', { outcome: 'selected', optionId: 'allow' })).status).toBe(200)
    await expect.poll(() => fixture.reached('approval-drain'), poll).toBe(true)
    expect(await state(first.turnId)).toBe('running')
    expect(await state(second.turnId)).toBe('queued')
    expect(await fixture.reached('user-task')).toBe(immediate)
    await fixture.release('approval-drain')
    await expect.poll(() => fixture.reached('user-task'), poll).toBe(true)
    if (!immediate) expect(await state(second.turnId)).toBe('queued')
    await fixture.release('user-task')
    await expect.poll(() => fixture.reached('second-routine'), poll).toBe(true)
    await fixture.release('second-routine')
    await expect.poll(() => state(second.turnId), poll).toBe('completed')
  } finally {
    await fixture.close()
  }
}, 16000)

it.each([1, 2])('shares %i slots across Primary and threads, keeps per-thread order and binds cancellation', async (slots) => {
  const fixture = await workbenchFixture()
  try {
    await fixture.start({ steps: [], variants: [
      { startsWith: 'primary', steps: [gate('primary'), chunk('Primary complete')] },
      { startsWith: 'thread-a', steps: [permission, chunk('Approval resolved')] },
      { startsWith: 'next-a', steps: [gate('next-a'), chunk('A followup complete')] },
      { startsWith: 'thread-b', steps: [gate('thread-b'), chunk('B complete')] },
    ] }, { workerSlots: slots })
    const threads = threadApi(fixture)
    const main = await fixture.send('primary', 'primary')
    await expect.poll(() => fixture.reached('primary'), poll).toBe(true)
    const a = await threads.create({ localId: 'a', title: 'A', text: 'thread-a' })
    const b = await threads.create({ localId: 'b', title: 'B', text: 'thread-b' })
    const aId = a.taskThread.sessionId
    const bId = b.taskThread.sessionId
    const follow = await threads.send(aId, 'next', 'next-a')
    const body = { expectedGeneration: b.turn?.generation }
    expect((await fixture.api('task-threads/' + aId + '/turns/' + b.turn?.id + '/cancel', 'POST', body)).status).toBe(409)
    expect((await fixture.api('task-threads/' + aId + '/turns/' + a.turn?.id + '/steer', 'POST', {
      expectedGeneration: 9, instruction: 'stale steer',
    })).status).toBe(409)
    expect((await threads.bootstrap(bId)).taskThread.status).toBe('queued')
    expect(await fixture.reached('next-a')).toBe(false)
    if (slots === 1) {
      expect((await threads.bootstrap(aId)).taskThread.status).toBe('queued')
      expect((await threads.bootstrap(aId)).pendingPermissions).toEqual([])
    } else {
      await expect.poll(async () => (await threads.bootstrap(aId)).taskThread.status, poll).toBe('awaiting_permission')
      expect((await threads.list()).taskThreads[0]?.sessionId).toBe(aId)
    }
    const primaryWorker = await fixture.workerFor(main.turn.id)
    expect((await fixture.api('primary/turns/' + primaryWorker.id + '/cancel', 'POST', { expectedGeneration: 1 })).status).toBe(202)
    await expect.poll(async () => (await threads.bootstrap(aId)).pendingPermissions.length, poll).toBe(1)
    if (slots === 2) {
      await expect.poll(() => fixture.reached('thread-b'), poll).toBe(true)
      expect((await threads.bootstrap(aId)).taskThread.status).toBe('awaiting_permission')
      expect((await fixture.api('task-threads/' + bId + '/stop', 'POST', {
        expectedTurnId: b.turn?.id, expectedGeneration: b.turn?.generation,
      })).status).toBe(202)
      expect((await threads.bootstrap(aId)).pendingPermissions).toHaveLength(1)
    }
    const { pendingPermissions: [pending] } = await threads.bootstrap(aId)
    expect((await fixture.api('permissions/' + pending?.id + '/resolve', 'POST', {
      outcome: 'selected', optionId: 'allow',
    })).status).toBe(200)
    if (slots === 1) {
      await expect.poll(() => fixture.reached('thread-b'), poll).toBe(true)
      expect(await fixture.reached('next-a')).toBe(false)
      await fixture.release('thread-b')
    }
    await expect.poll(() => fixture.reached('next-a'), poll).toBe(true)
    expect((await threads.bootstrap(aId)).activeTasks.find(({ id }) => id === follow.turn?.id)?.executionStatus).toBe('running')
    await fixture.release('next-a')
    await expect.poll(async () => (await threads.bootstrap(aId)).taskThread.status, poll).toBe('completed')
    expect((await fixture.bootstrap('?taskThreads=1')).tailMessages.filter(({ kind }) => kind === 'task_thread_anchor')).toHaveLength(2)
    const messages = await threads.messages(aId)
    expect(messages.map(({ seq }) => seq)).toEqual([1, 2, 3, 4, 5])
    expect(messages.slice(2)).toMatchObject([
      { turnId: a.turn?.id, kind: 'worker_result', text: 'Approval resolved' },
      { turnId: a.turn?.id, kind: 'system_notice', text: expect.stringContaining('有 1 项已发起的工具操作结果待核对') },
      { turnId: follow.turn?.id, kind: 'worker_result', text: 'A followup complete' },
    ])
  } finally {
    await fixture.close()
  }
}, 17000)

it('restarts with an unknown external outcome and fences the old turn and any queued steer', async () => {
  const fixture = await workbenchFixture()
  try {
    const scenario = { steps: [
      { type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'write', kind: 'execute', status: 'in_progress' } },
      gate('external-dispatched'),
    ] }
    await fixture.start(scenario)
    const threads = threadApi(fixture)
    const { taskThread, turn } = await threads.create({ localId: 'unknown', title: 'Unknown', text: 'External change' })
    await expect.poll(() => fixture.reached('external-dispatched'), poll).toBe(true)
    await expect.poll(async () => (await threads.bootstrap(taskThread.sessionId)).pendingReceipts.length, poll).toBe(1)
    await fixture.stop('SIGKILL')
    await fixture.start()
    const restored = await threads.bootstrap(taskThread.sessionId)
    expect(restored.taskThread.status).toBe('interrupted_unknown')
    expect(restored.pendingReceipts).toMatchObject([{ turnId: turn?.id, status: 'dispatched_unknown' }])
    expect((await fixture.api('task-threads/' + taskThread.sessionId + '/turns/' + turn?.id + '/steer', 'POST', {
      expectedGeneration: turn?.generation, instruction: 'replay',
    })).status).toBe(409)
    using db = openDatabase(fixture.isolation.database)
    expect(db.prepare('SELECT count(*) AS n FROM turns WHERE session_id = ?').get(taskThread.sessionId)?.n).toBe(1)
    expect((await fixture.prompts())).toHaveLength(1)
  } finally {
    await fixture.close()
  }
}, 16000)

it('leaves default sends in FIFO order when a child worker is already running', async () => {
  using db = openDatabase(':memory:')
  const epoch = crypto.randomUUID()
  const sessionId = initializePrimary(db, Date.now())
  const controller = new AbortController(), started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const budget = createMemoryBudget({ maxPhysicalWorkerSlots: 2, probe: () => ({ hostMemAvailable: Infinity, cgroupAvailable: Infinity }) })
  const options = { now: Date.now(), runEpoch: epoch, maxPromptBytes: 100_000 }
  const first = transaction(db, () => createTaskThreadInTransaction(db, sessionId, { localId: crypto.randomUUID(), text: crypto.randomUUID() },
    options, { key: crypto.randomUUID() }))
  if (first.result !== 'created') throw Error(first.result)
  const runs: string[] = []
  const scheduler = createPrimaryScheduler({ db, sessionId, epoch, shutdown: controller.signal, budget,
    async execute(task) {
      runs.push(task.id)
      if (task.id === first.turn.id) { started.resolve(); await release.promise }
      completeTask(db, task, 'completed', Date.now(), null, { text: crypto.randomUUID(), attachments: [] })
    } })
  try {
    scheduler.wake()
    await started.promise
    const queued = Array.from({ length: 2 }, () => {
      const result = admitTaskThreadMessage(db, first.taskThread.sessionId, { localId: crypto.randomUUID(), text: crypto.randomUUID() }, options)
      if (result.result !== 'created') throw Error(result.result)
      expect(result.turn.executionStatus).toBe('queued')
      expect(result.message.turnId).toBe(result.turn.id)
      scheduler.wake()
      return result.turn.id
    })
    await Promise.resolve()
    expect(runs).toEqual([first.turn.id])
    expect(db.prepare('SELECT id FROM steer_queue').all()).toEqual([])
    release.resolve()
    await expect.poll(() => runs).toEqual([first.turn.id, ...queued])
  } finally { release.resolve(); controller.abort(); await scheduler.close() }
})
