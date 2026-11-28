import { expect, it } from 'vitest'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { chunk, gate, workbenchFixture } from './support/workbench.ts'
import { threadApi } from './support/task-threads.ts'

const poll = { timeout: 7500 }
const permission = {
  type: 'permission', toolCall: { toolCallId: 'outside-write', kind: 'execute', title: 'External change' },
  options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
  expect: { outcome: 'selected', optionId: 'allow' },
}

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
    expect((await threads.messages(aId)).map(({ seq }) => seq)).toEqual([1, 2, 3, 4])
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
