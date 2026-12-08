import { primaryTasksResponseSchema, routineRunSchema, routineSchema, taskPanelResponseSchema } from '@hachimi/protocol'
import { expect, it } from 'vitest'
import { threadApi } from './support/task-threads.ts'
import { gate, workbenchFixture } from './support/workbench.ts'

it('pages active panel tasks separately from legacy primary tasks and from child tasks', async () => {
  const fixture = await workbenchFixture()
  try {
    await fixture.start({ steps: [], variants: [
      { channel: 'router', startsWith: 'Hold router', steps: [gate('panel-router')] },
      { channel: 'router', startsWith: 'Start work', steps: [{ type: 'coord_call', name: 'dispatch_worker', callId: 'panel',
        input: { dispatchKey: 'panel', title: 'Panel worker', instruction: 'Start work' } }] },
      { channel: 'worker', steps: [gate('panel-worker')] },
    ] }, { routerEnabled: true, workerSlots: 1 })
    await fixture.send('worker', 'Start work')
    await expect.poll(() => fixture.reached('panel-worker'), { timeout: 5000 }).toBe(true)
    const child = await threadApi(fixture).create({ localId: 'child', title: 'Child', text: 'Child work' })
    const routine = routineSchema.parse(await (await fixture.api('routines', 'POST', {
      name: 'Daily check', prompt: 'Check progress', expression: '0 9 * * *', timeZone: 'UTC',
    })).json())
    const run = routineRunSchema.parse(await (await fixture.api('routines/' + routine.id + '/run-now', 'POST', { idempotencyKey: 'daily' })).json())
    await fixture.send('held', 'Hold router')
    await expect.poll(() => fixture.reached('panel-router'), { timeout: 5000 }).toBe(true)
    await Promise.all(Array.from({ length: 20 }, (_, index) => fixture.send('queued-' + index, 'Queued ' + index)))
    const original = primaryTasksResponseSchema.parse(await (await fixture.api('primary/tasks')).json())
    expect(original.tasks).toHaveLength(20)
    expect(original.tasks.every(({ source }) => source === 'router')).toBe(true)
    expect(original.total).toBe(24)
    async function panel(scope: string, offset: number) {
      const response = await fixture.api(scope + '/tasks?view=panel&limit=1&offset=' + offset)
      expect(response.status).toBe(200)
      return taskPanelResponseSchema.parse(await response.json())
    }
    expect(await panel('primary', 0)).toMatchObject({ total: 2, running: true, tasks: [{ id: run.turnId, source: 'routine' }] })
    expect(await panel('primary', 1)).toMatchObject({ total: 2, running: true, tasks: [{ source: 'worker' }] })
    expect(await panel('primary', 2)).toEqual({ total: 2, running: true, tasks: [] })
    expect(await panel('task-threads/' + child.taskThread.sessionId, 0)).toMatchObject({
      total: 1, running: false, tasks: [{ id: child.turn?.id, source: 'worker' }],
    })
    expect(await panel('task-threads/' + child.taskThread.sessionId, 1)).toEqual({ total: 1, running: false, tasks: [] })
  } finally {
    await fixture.close()
  }
}, 18000)
