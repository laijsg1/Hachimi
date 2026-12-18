import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cronJobSchema, messageSchema, sessionSchema, wsFrameSchema, wsTicketSchema } from '@hachimi/protocol'
import type { WsFrame } from '@hachimi/protocol'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { readHeartbeatState } from '../../../apps/server/src/db/heartbeat.ts'
import { createIsolation, startIsolatedServer } from '../src/isolated-process.ts'
import type { IsolatedServerOptions } from '../src/isolated-process.ts'
import { answerApns, localApns } from './support/apns.ts'

const approval = fileURLToPath(new URL('../fixtures/gateway-approval.json', import.meta.url))
const authToken = 'gateway-secret-testing-2546'
let isolation: Awaited<ReturnType<typeof createIsolation>>
let instance: Awaited<ReturnType<typeof startIsolatedServer>>
let apns: Awaited<ReturnType<typeof localApns>> | undefined
let socket: WebSocket | undefined
let dumpPath: string

beforeEach(async () => {
  isolation = await createIsolation()
  dumpPath = join(isolation.root, 'executor.json')
})

afterEach(async () => {
  socket?.terminate()
  socket = undefined
  await instance?.stop()
  await apns?.close()
  apns = undefined
  await isolation.cleanup()
})

async function start(scenarioPath = approval, heartbeat?: IsolatedServerOptions['heartbeat']) {
  instance = await startIsolatedServer(isolation, apns?.url ?? 'http://127.0.0.1:9000', {
    authToken, fakeAgy: { scenarioPath, dumpPath }, heartbeat,
  })
}

function api(path: string, method = 'GET', data?: unknown, authenticated = true) {
  return fetch(instance.url + '/api/' + path, {
    method, headers: {
      ...(authenticated && { authorization: 'Bearer ' + authToken }),
      ...(data !== undefined && { 'content-type': 'application/json' }),
    }, body: data === undefined ? undefined : JSON.stringify(data), signal: AbortSignal.timeout(5000),
  })
}

async function connectActive() {
  const { ticket } = wsTicketSchema.parse(await (await api('ws-ticket', 'POST')).json())
  socket = new WebSocket(instance.url.replace(/^http:/u, 'ws:') + '/ws?' + new URLSearchParams({ ticket, appState: 'active' }))
  const frames: WsFrame[] = []
  socket.on('message', (data) => frames.push(wsFrameSchema.parse(JSON.parse(data.toString()))))
  await once(socket, 'open')
  return frames
}

async function createSession() {
  return sessionSchema.parse(await (await api('sessions', 'POST', { title: '网页研究' })).json())
}

async function submit(sessionId: string, localId = 'submission') {
  const response = await api('sessions/' + sessionId + '/messages', 'POST', { localId, text: '整理公开网页' })
  return messageSchema.parse(await response.json())
}

async function scenario(steps: unknown[]) {
  const path = join(isolation.root, 'scenario.json')
  await writeFile(path, JSON.stringify({ steps }))
  return path
}

function observe<T>(probe: () => T, timeout = 4000) {
  return expect.poll(probe, { timeout })
}

function soonOneShot() {
  return 'at:' + new Date(Date.now() + 2500).toISOString()
}

function delivery(db: ReturnType<typeof openDatabase>, kind: string, id: string) {
  const row = db.prepare('SELECT status, outcome FROM delivery_outbox WHERE kind = ? AND dedupe_key = ?').get(kind, id)
  return row && { status: row.status, outcome: typeof row.outcome === 'string' ? JSON.parse(row.outcome) as unknown : null }
}

describe('Task 3 on an isolated gateway', () => {
  it('delivers permission and cron while Mac is active, cleans 410, and never repeats a committed slot on restart', async () => {
    apns = await localApns(({ token }, stream) => answerApns(stream, token === 'dead' ? 410 : 200,
      token === 'dead' ? 'Unregistered' : undefined))
    await start()
    const frames = await connectActive()
    const session = await createSession()
    const request = { sessionId: session.id, expression: soonOneShot(), timeZone: 'UTC', message: '现在核对报告' }
    expect((await api('reminders', 'GET', undefined, false)).status).toBe(401)
    expect((await api('reminders', 'POST', request, false)).status).toBe(401)
    expect((await api('reminders', 'POST', { ...request, expression: 'invalid' })).status).toBe(400)
    for (const token of ['dead', 'iphone']) expect((await api('push-tokens', 'POST', { token })).status).toBe(204)
    const original = await submit(session.id)
    const pending = () => frames.find((frame) => frame.type === 'permission.updated' && frame.permission.status === 'pending')
    await observe(pending).toBeDefined()
    const permission = pending()
    if (permission?.type !== 'permission.updated') throw new Error('缺少审批帧')
    using db = openDatabase(isolation.database)
    await observe(() => delivery(db, 'permission', permission.permission.id)).toMatchObject({
      status: 'delivered', outcome: { result: 'partial', delivered: 1, reason: 'Unregistered' },
    })
    expect(db.prepare('SELECT token FROM push_tokens').all()).toEqual([{ token: 'iphone' }])
    expect(apns.requests[0]?.headers['apns-expiration']).toBe(String(Math.floor(permission.permission.expiresAtMs / 1000)))
    expect((await api('permissions/' + permission.permission.id + '/resolve', 'POST',
      { outcome: 'selected', optionId: 'opaque-once-92' })).status).toBe(200)
    await observe(() => delivery(db, 'done', original.turnId ?? '')).toEqual({
      status: 'skipped', outcome: { result: 'suppressed', reason: 'active-ui-client' },
    })

    const added = await api('reminders', 'POST', { ...request, expression: soonOneShot() })
    expect(added.status).toBe(201)
    const job = cronJobSchema.parse(await added.json())
    const reminder = () => frames.find((frame) => frame.type === 'scheduled_reminder')
    await observe(reminder, 5000).toMatchObject({
      message: { kind: 'scheduled_reminder', text: request.message, sessionId: session.id, seq: 3 },
    })
    const frame = reminder()
    if (frame?.type !== 'scheduled_reminder') throw new Error('缺少提醒帧')
    await observe(() => delivery(db, 'scheduled_reminder', frame.runId)).toEqual({
      status: 'delivered', outcome: { result: 'sent', tokens: 1 },
    })
    expect(apns.requests.map(({ token, payload }) => ({ token, payload }))).toEqual([
      { token: 'dead', payload: expect.objectContaining({ body: { kind: 'permission', sessionId: session.id, permissionId: permission.permission.id } }) },
      { token: 'iphone', payload: expect.objectContaining({ body: { kind: 'permission', sessionId: session.id, permissionId: permission.permission.id } }) },
      { token: 'iphone', payload: expect.objectContaining({ body: { kind: 'scheduled_reminder', sessionId: session.id, runId: frame.runId } }) },
    ])
    expect((await api('reminders/' + job.id, 'PATCH', { enabled: false }, false)).status).toBe(401)
    expect((await api('reminders/' + job.id, 'DELETE', undefined, false)).status).toBe(401)
    const runs = () => db.prepare('SELECT id, scheduled_at_ms, message_id FROM cron_runs WHERE job_id = ?').all(job.id)
    const reminders = () => db.prepare("SELECT id FROM messages WHERE kind = 'scheduled_reminder'").all()
    expect(runs()).toEqual([{ id: frame.runId, scheduled_at_ms: job.nextRunAtMs, message_id: frame.message.id }])
    expect(reminders()).toEqual([{ id: frame.message.id }])
    await instance.stop('SIGKILL')
    await start()
    expect(runs()).toHaveLength(1)
    expect(reminders()).toHaveLength(1)
    expect(db.prepare("SELECT id FROM delivery_outbox WHERE kind = 'scheduled_reminder'").all()).toHaveLength(1)
    expect((await (await api('reminders')).json())).toMatchObject({ reminders: [{ id: job.id, enabled: false, nextRunAtMs: null }] })
    const recurring = cronJobSchema.parse(await (await api('reminders', 'POST', {
      sessionId: session.id, expression: '0 9 * * *', timeZone: 'UTC', message: '每日检查',
    })).json())
    expect((await (await api('reminders/' + recurring.id, 'PATCH', { enabled: false })).json()))
      .toMatchObject({ enabled: false, nextRunAtMs: null })
    expect((await api('reminders/' + recurring.id, 'DELETE')).status).toBe(204)
    expect((await api('reminders/' + job.id, 'DELETE')).status).toBe(204)
    expect(await (await api('reminders')).json()).toEqual({ reminders: [] })
    expect(runs()).toHaveLength(1)
    expect(apns.requests).toHaveLength(3)
    expect((await readFile(dumpPath + '.prompts', 'utf8')).trim().split('\n')).toHaveLength(1)
  }, 25_000)

  it('backs off transient failures and retries only the undelivered device', async () => {
    let retries = 0
    apns = await localApns(({ token }, stream) => {
      if (token === 'invalid') answerApns(stream, 400, 'BadDeviceToken')
      else if (token === 'retry' && retries++ === 0) answerApns(stream, 503, 'Shutdown')
      else answerApns(stream, 200)
    })
    const completed = await scenario([{ type: 'update', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' },
    } }])
    await start(completed)
    const session = await createSession()
    for (const token of ['iphone', 'invalid', 'retry']) expect((await api('push-tokens', 'POST', { token })).status).toBe(204)
    const original = await submit(session.id)
    using db = openDatabase(isolation.database)
    await observe(() => delivery(db, 'done', original.turnId ?? '')).toEqual({
      status: 'delivered', outcome: { result: 'partial', tokens: 3, delivered: 2, reason: 'BadDeviceToken' },
    })
    expect(db.prepare('SELECT token FROM push_tokens ORDER BY token').all()).toEqual([{ token: 'iphone' }, { token: 'retry' }])
    expect(db.prepare("SELECT attempts FROM delivery_outbox WHERE kind = 'done'").all()).toEqual([{ attempts: 2 }])
    expect(apns.requests.map(({ token }) => token)).toEqual(['iphone', 'invalid', 'retry', 'retry'])
  }, 20_000)

  it('marks an interrupted HTTP/2 attempt unknown and never resends it on startup', async () => {
    apns = await localApns(() => undefined)
    await start(await scenario([{ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } } }]))
    const session = await createSession()
    expect((await api('push-tokens', 'POST', { token: 'iphone' })).status).toBe(204)
    const original = await submit(session.id)
    await observe(() => apns?.requests.length).toBe(1)
    using db = openDatabase(isolation.database)
    expect(delivery(db, 'done', original.turnId ?? '')?.status).toBe('sending')
    await instance.stop('SIGKILL')
    await start()
    expect(delivery(db, 'done', original.turnId ?? '')).toEqual({
      status: 'unknown', outcome: { result: 'failed', reason: 'interrupted_send' },
    })
    expect(apns.requests).toHaveLength(1)
  }, 20_000)

  it('injects edited memory on first ACP prompt, protects report access and skips empty heartbeat without executing', async () => {
    const workspace = isolation.workspace
    await mkdir(join(workspace, 'memory'))
    await mkdir(join(workspace, 'reports'))
    await writeFile(join(workspace, 'HEARTBEAT.md'), '## Active Tasks\n<!--\n- 未启用任务\n-->')
    const reportName = '网页报告.md'
    const reportText = '# 核对结果\n- 两份资料'
    await writeFile(join(workspace, 'reports', reportName), reportText)
    await writeFile(join(workspace, 'private.txt'), authToken)
    await symlink(join(workspace, 'private.txt'), join(workspace, 'reports', 'private.txt'))
    const sample = await scenario([{ type: 'update', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '整理完毕，[查看报告](reports/' + reportName + ')' },
    } }])
    await writeFile(join(workspace, 'SOUL.md'), '讲清证据')
    await writeFile(join(workspace, 'memory', 'MEMORY.md'), '上次确认两个来源')
    await start(sample, { intervalMs: 150 })
    const session = await createSession()
    using db = openDatabase(isolation.database)
    await observe(() => readHeartbeatState(db)).toMatchObject({ lastCheck: 'no_tasks', calls: 0 })
    const checked = readHeartbeatState(db)?.lastCheckAtMs ?? 0
    await observe(() => readHeartbeatState(db)?.lastCheckAtMs).toBeGreaterThan(checked)
    await expect(access(dumpPath + '.prompts')).rejects.toMatchObject({ code: 'ENOENT' })
    await submit(session.id)
    await observe(() => db.prepare("SELECT attachments FROM messages WHERE role = 'assistant'").get()).toMatchObject({
      attachments: JSON.stringify([{ id: reportName, name: reportName, mediaType: 'text/markdown; charset=utf-8',
        url: '/api/workspace/files/' + encodeURIComponent(reportName) }]),
    })
    const hash = (text: string) => createHash('sha256').update(text).digest('hex')
    const dump = await readFile(dumpPath, 'utf8')
    const parsed: unknown = JSON.parse(dump)
    expect(parsed).toMatchObject({ context: [
      { name: 'SOUL.md', sha256: hash('## SOUL.md\n\n讲清证据') },
      { name: 'memory/MEMORY.md', sha256: hash('## memory/MEMORY.md\n\n上次确认两个来源') },
      { name: 'reports', sha256: expect.stringMatching(/^[a-f0-9]{64}$/u) },
    ] })
    expect(dump).not.toMatch(/HACHIMI_AUTH_TOKEN|gateway-secret-testing|讲清证据|上次确认两个来源|整理公开网页/u)
    const file = 'workspace/files/' + encodeURIComponent(reportName)
    expect((await api(file, 'GET', undefined, false)).status).toBe(401)
    const response = await api(file)
    expect(response.headers.get('content-disposition')).toContain("attachment; filename*=UTF-8''")
    expect(await response.text()).toBe(reportText)
    for (const path of ['workspace/files/..%2fprivate.txt', 'workspace/files/private.txt', 'workspace/files/no.html']) {
      expect((await api(path)).status).toBe(404)
    }
    await submit(session.id, 'second')
    await observe(async () => (await readFile(dumpPath + '.prompts', 'utf8')).trim().split('\n').length).toBe(2)
    const last: unknown = JSON.parse((await readFile(dumpPath + '.prompts', 'utf8')).trim().split('\n').at(-1) ?? '')
    expect(last).toMatchObject({ context: [] })
    expect(readHeartbeatState(db)?.calls).toBe(0)
  }, 20_000)

  it('pauses enabled heartbeat after repeated ACP rate limiting, persists across restart, and recovers on user PATCH', async () => {
    apns = await localApns((_request, stream) => answerApns(stream, 200))
    const sample = await scenario([{ type: 'fault', mode: 'rate_limit' }])
    const heartbeat = { intervalMs: 150 }
    await writeFile(join(isolation.workspace, 'HEARTBEAT.md'), '## Active Tasks\n- 核对公开网页')
    await start(sample)
    using db = openDatabase(isolation.database)
    expect((await api('push-tokens', 'POST', { token: 'iphone' })).status).toBe(204)
    const { session } = await (await api('primary/bootstrap')).json()
    await createSession()
    await instance.stop()
    await start(sample, heartbeat)
    await observe(() => readHeartbeatState(db)).toMatchObject({ lastCheck: 'paused', paused: true, calls: 3, errors: 3 })
    await observe(() => apns?.requests).toMatchObject([{
      token: 'iphone', payload: {
        aps: { alert: { body: '打开 Hachimi 查看巡检' } },
        body: { kind: 'heartbeat', sessionId: session.id },
      },
    }])
    const history = await api('sessions/' + session.id + '/messages')
    expect(await history.json()).toMatchObject({ messages: [{ text: 'Heartbeat 巡检已暂停 · 执行器限流' }] })
    await instance.stop()
    await start(sample, heartbeat)
    expect(readHeartbeatState(db)).toMatchObject({ lastCheck: 'paused', paused: true, calls: 3, errors: 3 })
    expect(apns.requests).toHaveLength(1)
    expect(await (await api('heartbeat', 'PATCH', { userEnabled: true })).json())
      .toMatchObject({ status: 'active', userEnabled: true, errors: 0, pauseReason: null })
  }, 25_000)
})
