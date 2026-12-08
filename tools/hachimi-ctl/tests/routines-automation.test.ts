import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { heartbeatStatusResponseSchema, routineRunSchema, routineSchema, routinesResponseSchema } from '@hachimi/protocol'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { chunk, gate, workbenchFixture } from './support/workbench.ts'

let fixture: Awaited<ReturnType<typeof workbenchFixture>>
const poll = { timeout: 7000 }
const heartbeatOptions = { intervalMs: 100 }
const approve = {
  type: 'permission',
  toolCall: { toolCallId: 'routine-cmd', title: '执行巡检命令', kind: 'execute' },
  options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }],
  expect: { outcome: 'cancelled' },
}

beforeEach(async () => { fixture = await workbenchFixture() })
afterEach(async () => { await fixture.close() })

async function createRoutine(prompt: string) {
  const response = await fixture.api('routines', 'POST', { name: '核对例程', prompt, expression: '0 9 * * *', timeZone: 'UTC' })
  expect(response.status).toBe(201)
  return routineSchema.parse(await response.json())
}

async function runNow(id: string, idempotencyKey: string) {
  const response = await fixture.api('routines/' + id + '/run-now', 'POST', { idempotencyKey })
  expect(response.status).toBe(200)
  return routineRunSchema.parse(await response.json())
}

async function currentRun(id: string) {
  const response = await fixture.api('routines')
  const { routines } = routinesResponseSchema.parse(await response.json())
  return routines.find((routine) => routine.id === id)?.recentRuns[0]
}

async function heartbeat() {
  return heartbeatStatusResponseSchema.parse(await (await fixture.api('heartbeat')).json())
}

it('uses the same worker slot and starts a new user turn before the previously queued routine', async () => {
  await fixture.start({ steps: [], variants: [
    { startsWith: '占住工作槽', steps: [gate('blocking'), chunk('释放完成')] },
    { startsWith: '用户优先任务', steps: [gate('user-first'), chunk('用户任务完成')] },
    { startsWith: '较早入队例程', steps: [gate('routine-after'), chunk('例程任务完成')] },
    { startsWith: '执行以下后台巡检', steps: [gate('heartbeat-after'), chunk('后台检查')] },
  ] }, { heartbeat: heartbeatOptions, workerSlots: 1 })
  await fixture.send('blocker', '占住工作槽')
  await expect.poll(() => fixture.reached('blocking'), poll).toBe(true)
  const routine = await createRoutine('较早入队例程')
  const run = await runNow(routine.id, 'once')
  expect(await runNow(routine.id, 'once')).toEqual(run)
  expect(run.status).toBe('queued')
  const user = await fixture.send('user', '用户优先任务')
  expect((await fixture.workerFor(user.turn.id)).executionStatus).toBe('queued')
  await writeFile(join(fixture.isolation.workspace, 'HEARTBEAT.md'), '## Active Tasks\n- 检查公开公告')
  await fixture.release('blocking')
  await expect.poll(() => fixture.reached('user-first'), poll).toBe(true)
  expect((await currentRun(routine.id))?.status).toBe('queued')
  expect(await fixture.reached('routine-after')).toBe(false)
  expect(await fixture.reached('heartbeat-after')).toBe(false)
  await fixture.release('user-first')
  await expect.poll(() => fixture.reached('routine-after'), poll).toBe(true)
  expect((await currentRun(routine.id))?.status).toBe('running')
  expect(await fixture.reached('heartbeat-after')).toBe(false)
  await fixture.release('routine-after')
  await expect.poll(() => currentRun(routine.id), poll).toMatchObject({ id: run.id, status: 'completed' })
  await expect.poll(() => fixture.reached('heartbeat-after'), poll).toBe(true)
  await fixture.release('heartbeat-after')
  const timeline = (await fixture.bootstrap()).tailMessages
  expect(timeline.map(({ text }) => text)).toEqual(expect.arrayContaining([
    '手动试跑例程 · 核对例程', '用户任务完成', '例程任务完成',
  ]))
  expect(timeline.findIndex(({ text }) => text === '用户任务完成'))
    .toBeLessThan(timeline.findIndex(({ text }) => text === '例程任务完成'))
}, 15000)

it('expires background approval and releases the worker for the main conversation', async () => {
  await fixture.start({ steps: [], variants: [
    { startsWith: '例程审批', steps: [approve, chunk('不应提交此结果')] },
    { startsWith: '继续对话', steps: [chunk('对话仍可继续')] },
  ] }, { routinePermissionLifetimeMs: 1200, workerSlots: 1 })
  const socket = await fixture.socket(2)
  const native = await fixture.socket(1)
  const routine = await createRoutine('例程审批')
  const run = await runNow(routine.id, 'expires')
  await expect.poll(() => socket.frames.some((frame) => frame.type === 'permission.updated'
    && frame.permission.turnId === run.turnId && frame.permission.status === 'pending'), poll).toBe(true)
  const approval = socket.frames.find((frame) => frame.type === 'permission.updated'
    && frame.permission.turnId === run.turnId && frame.permission.status === 'pending')
  if (approval?.type !== 'permission.updated') throw new Error('缺少后台审批')
  const { expiresAtMs, createdAtMs, id } = approval.permission
  expect(expiresAtMs - createdAtMs).toBe(1200)
  const user = await fixture.send('still-live', '继续对话')
  await expect.poll(() => fixture.workerFor(user.turn.id), poll).toMatchObject({ executionStatus: 'completed' })
  expect(await currentRun(routine.id)).toMatchObject({ id: run.id, status: 'failed' })
  expect((await fixture.api('permissions/' + id + '/resolve', 'POST', { outcome: 'selected', optionId: 'once' })).status).toBe(410)
  expect((await fixture.bootstrap()).tailMessages.map(({ text }) => text)).not.toContain('不应提交此结果')
  await expect.poll(() => native.frames.some((frame) => frame.type === 'message.created' && frame.message.text === '对话仍可继续'), poll).toBe(true)
  expect(native.invalid).toEqual([])
  expect(native.rawFrames.every((raw) => !raw.includes('routine.updated'))).toBe(true)
  expect(socket.frames.some((frame) => frame.type === 'routine.updated' && frame.routineId === routine.id)).toBe(true)
}, 15000)

it.each(['cancel', 'steer'])('uses exact generations and preserves unknown receipt on routine %s and restart', async (action) => {
  await fixture.start({ steps: [
    { type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'write', kind: 'execute', status: 'in_progress' } },
    { type: 'effect', name: 'wrote-once' }, gate('after-write'),
  ] })
  const routine = await createRoutine('检查审批回执')
  const run = await runNow(routine.id, 'receipt')
  await expect.poll(() => fixture.reached('after-write'), poll).toBe(true)
  const path = 'primary/turns/' + run.turnId + '/' + action
  const instruction = action === 'steer' ? { instruction: '检查现有结果' } : {}
  expect((await fixture.api(path, 'POST', { expectedGeneration: 2, ...instruction })).status).toBe(409)
  expect((await fixture.api(path, 'POST', { expectedGeneration: 1, ...instruction })).status).toBe(202)
  await expect.poll(() => currentRun(routine.id), poll).toMatchObject({ id: run.id, status: 'interrupted_unknown' })
  await fixture.stop('SIGKILL')
  await fixture.start()
  expect(await runNow(routine.id, 'receipt')).toMatchObject({ id: run.id, status: 'interrupted_unknown' })
  using db = openDatabase(fixture.isolation.database)
  expect(db.prepare('SELECT status FROM operation_receipts').get()?.status).toBe('dispatched_unknown')
  expect(db.prepare('SELECT status, successor_turn_id FROM steer_queue').all()).toEqual(action === 'steer'
    ? [{ status: 'needs_review', successor_turn_id: null }] : [])
  expect(await fixture.effects()).toBe('wrote-once\n')
}, 15000)

it('tolerates single 429 until errorLimit, persists circuit break, recovers via user PATCH, and keeps approvals private', async () => {
  const scenario = { steps: [approve, { type: 'fault', mode: 'rate_limit' }] }
  await fixture.start(scenario, { heartbeat: heartbeatOptions })
  const native = await fixture.socket(1)
  const socket = await fixture.socket(2)
  expect((await heartbeat()).status).toBe('active')
  expect((await fixture.api('heartbeat', 'PATCH', { userEnabled: false })).status).toBe(200)
  expect((await heartbeat()).status).toBe('off_by_user')
  await writeFile(join(fixture.isolation.workspace, 'HEARTBEAT.md'), '## Active Tasks\n- [检查文档](https://example.test/private)')
  expect((await fixture.api('heartbeat', 'PATCH', { userEnabled: true })).status).toBe(200)
  await expect.poll(heartbeat, poll).toMatchObject({
    status: 'circuit_broken', pauseReason: '执行器限流', lastCheck: 'paused', errors: 3, callsToday: 3, activeTasksSummary: ['检查文档'],
  })
  await expect.poll(() => native.frames.some((frame) => frame.type === 'message.created' && frame.message.text.includes('巡检已暂停')), poll).toBe(true)
  expect(native.invalid).toEqual([])
  expect(native.rawFrames.every((raw) => !raw.includes('heartbeat.updated'))).toBe(true)
  expect(socket.frames.some((frame) => frame.type === 'heartbeat.updated')).toBe(true)
  using db = openDatabase(fixture.isolation.database)
  expect(db.prepare('SELECT count(*) AS count FROM permission_requests').get()?.count).toBe(0)
  expect(await (await fixture.api('heartbeat', 'PATCH', { userEnabled: false })).json())
    .toMatchObject({ status: 'circuit_broken', userEnabled: false, errors: 3 })
  await fixture.stop()
  await fixture.start(undefined, { heartbeat: heartbeatOptions })
  expect(await heartbeat()).toMatchObject({ status: 'circuit_broken', userEnabled: false, callsToday: 3 })
  const recovered = await fixture.api('heartbeat', 'PATCH', { userEnabled: true })
  expect(recovered.status).toBe(200)
  expect(await recovered.json()).toMatchObject({ status: 'active', userEnabled: true, errors: 0, pauseReason: null })
  expect((await fixture.api('heartbeat', 'PATCH', { userEnabled: false })).status).toBe(200)
  await fixture.stop()
  await fixture.start(undefined, { heartbeat: false })
  expect(await heartbeat()).toMatchObject({ status: 'disabled_by_ops', userEnabled: false, errors: 0 })
  expect((await fixture.api('heartbeat', 'PATCH', { userEnabled: false })).status).toBe(409)
  await fixture.stop()
  await fixture.start(undefined, { heartbeat: heartbeatOptions })
  expect(await heartbeat()).toMatchObject({ status: 'off_by_user', userEnabled: false, errors: 0 })
}, 15000)

it('creates, updates and deletes local automation through worker tools without any approvals', async () => {
  const options = { heartbeat: heartbeatOptions }
  await fixture.start({ steps: [] }, options)
  const sessionId = (await fixture.bootstrap()).session.id
  const schedule = { expression: '0 9 * * *', timeZone: 'UTC', enabled: false }
  const created = await fixture.api('reminders', 'POST', { ...schedule, sessionId, message: 'old reminder' })
  expect(created.status).toBe(201)
  const { id: reminderId } = await created.json()
  const { id: routineId } = await createRoutine('old routine')
  await fixture.stop()
  const tool = (name: string, args: object, expectPrefix?: string) => ({ type: 'mcp_call', server: 'hachimi_workbench',
    name, arguments: args, expectPrefix: expectPrefix ?? '{' })
  await fixture.start({ steps: [
    tool('create_reminder', { ...schedule, message: 'new reminder' }),
    tool('update_reminder', { id: reminderId, changes: { message: 'changed' } }),
    tool('delete_reminder', { id: reminderId }, '{"removed":true}'),
    tool('create_routine', { ...schedule, name: 'new routine', prompt: 'check' }),
    tool('update_routine', { id: routineId, changes: { enabled: false } }),
    tool('delete_routine', { id: routineId }, '{"removed":true}'),
    tool('set_heartbeat_tasks', { tasks: ['检查公开文档'] }),
    tool('set_heartbeat_enabled', { userEnabled: false }),
  ] }, options)
  const { turn } = await fixture.send('local-tools', 'Update local automation')
  await expect.poll(async () => (await fixture.workerFor(turn.id)).executionStatus, poll).toBe('completed')
  expect(await (await fixture.api('reminders')).json()).toMatchObject({ reminders: [{ message: 'new reminder' }] })
  expect(await (await fixture.api('routines')).json()).toMatchObject({ routines: [{ name: 'new routine', enabled: false }] })
  expect(await heartbeat()).toMatchObject({ userEnabled: false, activeTasksSummary: ['检查公开文档'] })
  using db = openDatabase(fixture.isolation.database)
  expect(db.prepare('SELECT count(*) AS n FROM permission_requests').get()).toEqual({ n: 0 })
}, 20_000)
