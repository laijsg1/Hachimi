import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { taskThreadBootstrapSchema } from '@hachimi/protocol'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { chunk, gate, workbenchFixture } from './support/workbench.ts'
import { threadApi } from './support/task-threads.ts'

const poll = { interval: 40, timeout: 10_000 }

it('recovers a streamed segment and delivers an interrupt with its predecessor steps', async () => {
  const fixture = await workbenchFixture()
  try {
    const title = randomUUID(), step = randomUUID(), active = randomUUID(), answer = randomUUID()
    await fixture.start({ steps: [chunk(answer)], variants: [
      { startsWith: title, steps: [chunk(step), { type: 'update', update: {
        sessionUpdate: 'tool_call', toolCallId: randomUUID(), kind: 'read', status: 'completed',
      } }, chunk(active), gate('mid-segment')] },
    ] })
    const thread = await threadApi(fixture).create({ localId: randomUUID(), title, text: title })
    const path = 'task-threads/' + thread.taskThread.sessionId
    await expect.poll(() => fixture.reached('mid-segment'), poll).toBe(true)
    const snapshot = async () => taskThreadBootstrapSchema.parse(await (await fixture.api(path + '/bootstrap?taskThreadsV3=1')).json())
    expect(await snapshot()).toMatchObject({ taskThreadsLevel: 3, activeTurnStreams: [
      { userMessageId: thread.message!.id, steps: [{ seq: 0, text: step }], activeSeq: 1, activeText: active },
    ] })
    const busy = await fixture.api(path + '/compact', 'POST', { localId: randomUUID() })
    expect(busy.status).toBe(409)
    const addition = { interrupt: true, localId: randomUUID(), text: randomUUID(), replyToMessageId: thread.message!.id }
    const post = async () => (await fixture.api(path + '/messages?taskThreadsV3=1', 'POST', addition)).json()
    const first = await post()
    expect(first.message.turnId).toBe(thread.turn!.id)
    expect((await post()).message.id).toBe(first.message.id)
    await expect.poll(async () => (await snapshot()).tailMessages.at(-1)?.text, poll).toBe(answer)
    expect((await snapshot()).tailMessages.at(-1)?.steps).toEqual([{ seq: 0, text: step }, { seq: 1, text: active }])
    for (const query of ['taskThreads=0', 'taskThreads=1', 'taskThreads=1&taskThreadsV2=1']) {
      const old = await (await fixture.api(path + '/bootstrap?' + query)).json()
      expect(old.tailMessages.at(-1)?.text).toBe(answer)
      const page = await (await fixture.api(path + '/messages?' + query)).json()
      expect(page.messages.at(-1)?.text).toBe(answer)
      expect(page.messages.at(-1)).not.toHaveProperty('steps')
      expect(old).not.toHaveProperty('activeTurnStreams')
      expect(old).not.toHaveProperty('taskThreadsLevel')
      expect(old.tailMessages.at(-1)).not.toHaveProperty('steps')
    }
    const page = await (await fixture.api(path + '/messages?taskThreadsV3=1')).json()
    expect(page.messages.at(-1)?.steps).toEqual([{ seq: 0, text: step }, { seq: 1, text: active }])
  } finally { await fixture.close() }
}, 25000)

it.each(['preempted', 'completed'] as const)('preserves sidebar order and handles manual compact when idle compaction is %s', async outcome => {
  const fixture = await workbenchFixture()
  try {
    const title = randomUUID(), answer = randomUUID()
    await fixture.start({ usage: true, compactGate: 'maintenance', steps: [chunk(answer)] }, { workerAutoCompactIdleMs: 1_500 })
    const threads = threadApi(fixture)
    const first = await threads.create({ localId: randomUUID(), title, text: title })
    const id = first.taskThread.sessionId
    await expect.poll(async () => (await threads.bootstrap(id)).taskThread.status, poll).toBe('completed')
    using db = openDatabase(fixture.isolation.database)
    const lastCall = Date.now() - 31 * 60_000
    const home = db.prepare("UPDATE session_bindings SET last_model_call_ms=?, estimated_context_tokens=65000 WHERE status='ready' AND chain_id IS NOT NULL RETURNING home_scope").get(lastCall)!
    const sidebar = () => db.prepare('SELECT last_active_at_ms,latest_preview FROM task_threads WHERE session_id=?').get(id)
    const before = sidebar()
    await expect.poll(() => fixture.reached('maintenance'), { interval: 100, timeout: 15_000 }).toBe(true)
    expect(sidebar()).toEqual(before)
    const state = () => db.prepare('SELECT auto_compacted_at_ms,auto_compact_epoch,status FROM session_bindings WHERE home_scope=?').get(home.home_scope!)
    expect(state()?.auto_compact_epoch).toEqual(expect.any(String))
    if (outcome === 'completed') {
      await fixture.release('maintenance')
      await expect.poll(state, poll).toMatchObject({ auto_compacted_at_ms: lastCall, auto_compact_epoch: null })
    }
    const path = 'task-threads/' + id
    const manual = await fixture.api(path + '/compact', 'POST', { localId: randomUUID() })
    expect(manual.status).toBe(200)
    await expect.poll(state, poll).toMatchObject({ auto_compact_epoch: null })
    const fifo = await fixture.api(path + '/messages', 'POST', { localId: randomUUID(), text: randomUUID(), interrupt: true })
    expect((await fifo.json()).turn.executionStatus).toBe('queued')
    if (outcome === 'preempted') await fixture.release('maintenance')
    await expect.poll(async () => (await threads.bootstrap(id)).tailMessages.filter(m => m.kind === 'worker_result').length, poll).toBe(2)
    const messages = (await threads.bootstrap(id)).tailMessages
    const maintenance = messages.filter(m => m.kind === 'system_notice' && m.turnId === null)
    const completed = outcome === 'completed'
    expect(maintenance.filter(m => m.text.includes('已自动压缩上下文'))).toHaveLength(completed ? 1 : 0)
    const notice = completed ? '已复用刚完成的自动上下文压缩' : '已完成上下文压缩'
    expect(messages.some(m => m.kind === 'system_notice' && m.turnId !== null && m.text.includes(notice))).toBe(true)
    expect(state()).toEqual({ auto_compacted_at_ms: completed ? lastCall : null, auto_compact_epoch: null, status: 'ready' })
    expect(db.prepare('SELECT count(*) AS n FROM session_deliveries WHERE home_scope=?').get(home.home_scope!)).toEqual({ n: completed ? 2 : 3 })
  } finally { await fixture.close() }
}, 30_000)
