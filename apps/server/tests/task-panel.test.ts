import { admitWorkerFixture } from './support/worker-admission.ts'
import { expect, it } from 'vitest'
import { openDatabase, readTransaction, transaction } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { bootstrapPrimary } from '../src/db/primary-read.ts'
import { claimTask, completeTask, listTaskPanel, listTasks } from '../src/db/primary-tasks.ts'
import { createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createRoutineScheduler } from '../src/proactive/routines.ts'

it('counts and pages active background work in its own session and reports running work beyond the first page', () => {
  using db = openDatabase(':memory:')
  const primary = initializePrimary(db, 1)
  const options = { now: 2, runEpoch: 'epoch', desktop: false, maxPromptBytes: 10_000 }
  const admit = (localId: string, deterministic: boolean, now = options.now) => (deterministic ? admitWorkerFixture : admitPrimaryMessage)(db, primary, { localId, text: localId }, { ...options, now, deterministic })
  admit('completed worker', true)
  const completed = claimTask(db, primary, 'worker', options.runEpoch, options.now)!
  completeTask(db, completed, 'completed', options.now, null)
  admit('running worker', true)
  const running = claimTask(db, primary, 'worker', options.runEpoch, options.now)!
  const scheduler = createRoutineScheduler(db, primary, options.runEpoch, { admitted() {}, changed() {} }, () => 3)
  const routine = scheduler.create({ name: '例程', prompt: '核对进度', expression: '0 9 * * *', timeZone: 'UTC' })
  const run = scheduler.runNow(routine.id, 'once')!
  const workers = Array.from({ length: 20 }, (_, i) => admit('queued worker ' + i, true))
  const child = transaction(db, () => createTaskThreadInTransaction(db, primary, { localId: 'child', title: 'Child', text: '独立任务' }, options, { key: 'child' }))
  if (child.result !== 'created') throw new Error('子会话创建失败')
  for (let i = 0; i < 21; i++) admit('router ' + i, false, 4 + i * 1001)
  const router = claimTask(db, primary, 'router', options.runEpoch, 1005)!
  const panel = (session: string, offset = 0) => readTransaction(db, () => listTaskPanel(db, session, 20, offset, 4))

  const chat = bootstrapPrimary(db, primary, options.runEpoch, 50, 20, 4)
  expect(chat.activeTasksTotal).toBe(43)
  expect(chat.activeTasks).toHaveLength(20)
  expect(chat.activeTasks.every(({ source }) => source === 'router')).toBe(true)
  expect(panel(primary)).toMatchObject({ total: 22, running: true })
  expect(panel(primary).tasks).toHaveLength(20)
  expect(panel(primary).tasks[0]).toMatchObject({ id: run.turnId, source: 'routine' })
  expect(panel(primary, 20)).toMatchObject({ total: 22, running: true, tasks: [{ source: 'worker' }, { id: running.id }] })
  expect(panel(primary, 40)).toEqual({ total: 22, running: true, tasks: [] })
  expect(workers.every(({ result }) => result === 'created')).toBe(true)
  expect(panel(child.taskThread.sessionId)).toMatchObject({ total: 1, running: false, tasks: [{ id: child.turn.id }] })
  expect(listTasks(db, primary, 100, 0, true, true).tasks.some(({ id }) => id === completed.id)).toBe(true)
  expect(listTasks(db, primary, 100, 0, true, true).tasks.some(({ id }) => id === run.turnId)).toBe(false)
  completeTask(db, running, 'completed', 5, null)
  expect(panel(primary)).toMatchObject({ total: 21, running: false })
  expect(chat.activeTasks.some(({ executionStatus }) => executionStatus === 'queued')).toBe(true)
  expect(listTasks(db, primary, 100, 0).tasks).toContainEqual(expect.objectContaining({ id: router.id, executionStatus: 'running' }))
})
