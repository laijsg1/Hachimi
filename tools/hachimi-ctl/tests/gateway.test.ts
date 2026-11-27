import { once } from 'node:events'
import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { request } from 'node:http'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  messageSchema, sessionSchema, sessionSnapshotSchema, wsFrameSchema, wsTicketSchema,
} from '@hachimi/protocol'
import type { WsFrame } from '@hachimi/protocol'
import { WebSocket } from 'ws'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { getDelivery } from '../../../apps/server/src/db/outbox.ts'
import { getPermission } from '../../../apps/server/src/db/permissions.ts'
import { getWorkerPaths } from '../../../apps/server/src/db/runtime-state.ts'
import { createIsolation, startIsolatedServer } from '../src/isolated-process.ts'
import type { IsolatedServerOptions } from '../src/isolated-process.ts'

const approvalScript = fileURLToPath(new URL('../fixtures/gateway-approval.json', import.meta.url))
const selected = { outcome: 'selected', optionId: 'opaque-once-92' }
const submission = { localId: 'local-001', text: '整理网页资料' }
const checkpoints = ['decision_before_db', 'decision_before_acp', 'turn_before_commit', 'turn_before_broadcast'] as const

let isolation: Awaited<ReturnType<typeof createIsolation>>
let instance: Awaited<ReturnType<typeof startIsolatedServer>> | undefined
let dumpPath: string
const sockets = new Set<WebSocket>()

beforeEach(async () => {
  isolation = await createIsolation()
  dumpPath = join(isolation.root, 'dump.json')
})

afterEach(async () => {
  for (const socket of sockets) socket.terminate()
  sockets.clear()
  await instance?.stop()
  instance = undefined
  await isolation.cleanup()
})

async function start(scenarioPath = approvalScript, options: IsolatedServerOptions = {}) {
  instance = await startIsolatedServer(isolation, 'http://127.0.0.1:9000', {
    authToken: 'test-gateway-bearer-970a',
    fakeAgy: { scenarioPath, dumpPath },
    ...options,
  })
}

async function api(path: string, method = 'GET', data?: unknown, authenticated = true) {
  if (!instance) throw new Error('网关未启动')
  const headers = new Headers()
  if (authenticated) headers.set('authorization', 'Bearer ' + instance.authToken)
  if (data !== undefined) headers.set('content-type', 'application/json')
  return fetch(instance.url + path, {
    method, headers, body: data === undefined ? undefined : JSON.stringify(data), signal: AbortSignal.timeout(8000),
  })
}

async function ticketUrl(state = 'background') {
  const response = await api('/api/ws-ticket', 'POST')
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('no-store')
  const { ticket } = wsTicketSchema.parse(await response.json())
  return instance?.url.replace(/^http:/u, 'ws:') + '/ws?' + new URLSearchParams({ ticket, appState: state })
}

function connect(url: string) {
  const socket = new WebSocket(url)
  sockets.add(socket)
  socket.on('error', () => undefined)
  socket.once('close', () => sockets.delete(socket))
  const frames: WsFrame[] = []
  const wire: string[] = []
  socket.on('message', (data) => {
    const json = data.toString()
    wire.push(json)
    frames.push(wsFrameSchema.parse(JSON.parse(json)))
  })
  const status = new Promise<number>((resolve, reject) => {
    socket.once('open', () => resolve(101))
    socket.once('unexpected-response', (_request, response) => {
      response.resume()
      socket.terminate()
      resolve(response.statusCode ?? 0)
    })
    socket.once('error', reject)
  })
  return { socket, status, frames, wire }
}

async function session(title = '网页调研') {
  const response = await api('/api/sessions', 'POST', { title })
  expect(response.status).toBe(201)
  return sessionSchema.parse(await response.json())
}

function urlFor(sessionId: string, action: string) {
  return '/api/sessions/' + sessionId + '/' + action
}

async function post(sessionId: string, input = submission) {
  const response = await api(urlFor(sessionId, 'messages'), 'POST', input)
  expect(response.status).toBe(200)
  return messageSchema.parse(await response.json())
}

async function snapshot(sessionId: string) {
  const response = await api(urlFor(sessionId, 'snapshot'))
  expect(response.status).toBe(200)
  return sessionSnapshotSchema.parse(await response.json())
}

async function messages(sessionId: string, query: string) {
  const response = await api(urlFor(sessionId, 'messages?' + query))
  expect(response.status).toBe(200)
  const body: { messages: unknown } = await response.json()
  return messageSchema.array().parse(body.messages)
}

function decision(permissionId: string, body = selected) {
  return api('/api/permissions/' + permissionId + '/resolve', 'POST', body)
}

async function pendingPermission(frames: WsFrame[]) {
  const find = () => frames.find((frame) => frame.type === 'permission.updated' && frame.permission.status === 'pending')
  await expect.poll(find, { timeout: 4000 }).toBeDefined()
  const frame = find()
  if (frame?.type !== 'permission.updated') throw new Error('未观察到待审核事件')
  return frame.permission
}

async function gateReached(name: string) {
  await expect.poll(async () => {
    return access(join(isolation.gateDir, name + '.reached')).then(() => true, () => false)
  }, { timeout: 4000 }).toBe(true)
}

function release(name: string) {
  return writeFile(join(isolation.gateDir, name + '.release'), '')
}

async function readEffects() {
  return (await readFile(dumpPath + '.effects', 'utf8').catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return ''
    throw error
  })).trim()
}

async function promptRecords() {
  const lines = (await readFile(dumpPath + '.prompts', 'utf8')).trim().split('\n')
  return lines.map((line) => {
    const record: { pid: number } = JSON.parse(line)
    return record
  })
}

async function customScenario(steps: unknown[]) {
  const path = join(isolation.root, 'scenario.json')
  await writeFile(path, JSON.stringify({ steps }))
  return path
}

describe('real gateway over REST, Native WS and ACP stdio', () => {
  it('allows a browser gateway origin to make Bearer requests without granting credentials', async () => {
    await start()
    if (!instance) throw new Error('网关未启动')
    const origin = 'http://127.0.0.1:4173'
    const response = await fetch(instance.url + '/api/sessions', {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization',
      },
    })
    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
    expect(response.headers.get('access-control-allow-headers')).toContain('authorization')
    expect(response.headers.get('access-control-allow-credentials')).toBeNull()
    const unauthenticated = await fetch(instance.url + '/api/sessions', { headers: { Origin: origin } })
    expect(unauthenticated.status).toBe(401)
    expect(unauthenticated.headers.get('access-control-allow-origin')).toBe('*')
    const authenticated = await fetch(instance.url + '/api/sessions', {
      headers: { Origin: origin, Authorization: 'Bearer ' + instance.authToken },
    })
    expect(authenticated.status).toBe(200)
    expect(authenticated.headers.get('access-control-allow-origin')).toBe('*')
  })

  it('requires Bearer, atomically redeems short tickets, folds tools and accepts one exact approval', async () => {
    const logs: string[] = []
    await start(approvalScript, { onOutput: (chunk) => logs.push(chunk) })
    expect((await api('/health', 'GET', undefined, false)).status).toBe(200)
    for (const [path, method] of [
      ['/api/sessions', 'GET'], ['/api/sessions', 'POST'], ['/api/ws-ticket', 'POST'],
      ['/api/sessions/missing/snapshot', 'GET'], ['/api/sessions/missing/messages', 'GET'],
      ['/api/sessions/missing/messages', 'POST'], ['/api/sessions/missing/cancel', 'POST'],
      ['/api/permissions/missing/resolve', 'POST'], ['/api/push-tokens', 'POST'], ['/api/push-tokens/token', 'DELETE'],
    ] as const) {
      expect((await api(path, method, undefined, false)).status).toBe(401)
    }
    const server = instance
    if (!server) throw new Error('网关未启动')
    const pathEscapeStatus = await new Promise<number | undefined>((resolve, reject) => {
      const escaped = request(server.url, { path: '/api/%2e%2e/health' }, (response) => {
        response.resume()
        resolve(response.statusCode)
      })
      escaped.once('error', reject)
      escaped.end()
    })
    expect(pathEscapeStatus).toBe(401)
    const ticket = await ticketUrl('active')
    const contenders = [connect(ticket), connect(ticket)]
    const statuses = await Promise.all(contenders.map(({ status }) => status))
    expect(statuses.toSorted()).toEqual([101, 401])
    expect(await connect(ticket).status).toBe(401)
    const first = contenders[statuses.indexOf(101)]
    if (!first) throw new Error('未建立 WS 连接')
    const second = connect(await ticketUrl('background'))
    expect(await second.status).toBe(101)
    const nativePong = once(first.socket, 'pong')
    first.socket.ping('native-heartbeat')
    expect(await nativePong).toEqual([Buffer.from('native-heartbeat')])
    first.socket.send(JSON.stringify({ version: 1, kind: 'ephemeral', type: 'app.state', state: 'inactive' }))
    first.socket.send(JSON.stringify({ version: 1, kind: 'ephemeral', type: 'ping', sentAtMs: 41 }))
    await expect.poll(() => first.frames.find((frame) => frame.type === 'pong')).toMatchObject({ sentAtMs: 41 })

    const { id, createdAtMs } = await session()
    expect(await snapshot(id)).toEqual({ sessionId: id, turn: null, pendingPermissions: [] })
    expect(await (await api('/api/sessions?changed_since=' + (createdAtMs + 5000))).json()).toMatchObject({ sessions: [{ id }] })
    expect(await (await api('/api/sessions?changed_since=' + (createdAtMs + 5001))).json()).toEqual({ sessions: [] })
    const [original, duplicate] = await Promise.all([post(id), post(id)])
    expect(original).toMatchObject({ seq: 1, localId: submission.localId })
    expect(duplicate).toEqual(original)
    expect(await post(id, { ...submission, text: '重复请求内容' })).toEqual(original)
    const permission = await pendingPermission(first.frames)
    expect(await pendingPermission(second.frames)).toEqual(permission)
    expect(permission).toMatchObject({
      action: '访问网页', targetSummary: '外部网页',
      options: [{ kind: 'allow_always', optionId: 'opaque-always-0' },
        { kind: 'allow_once', optionId: 'opaque-once-92' }, { kind: 'reject_once', optionId: 'opaque-reject-31' }],
    })
    expect(await snapshot(id)).toMatchObject({ pendingPermissions: [permission] })
    first.socket.send(JSON.stringify({ version: 1, kind: 'ephemeral', type: 'app.state', state: 'active' }))
    first.socket.send(JSON.stringify({ version: 1, kind: 'ephemeral', type: 'ping', sentAtMs: 42 }))
    await expect.poll(() => first.frames.some((frame) => frame.type === 'pong' && frame.sentAtMs === 42)).toBe(true)
    using db = openDatabase(isolation.database)
    await expect.poll(() => getDelivery(db, 'permission', permission.id))
      .toEqual({ status: 'skipped', payload: { permissionId: permission.id } })
    expect(first.frames).toContainEqual(expect.objectContaining({
      kind: 'ephemeral', type: 'dot.state', state: expect.objectContaining({ label: '正在查阅网页与资料…' }),
    }))
    expect((await decision(permission.id, { outcome: 'selected', optionId: 'allow_once' })).status).toBe(400)
    const decisions = await Promise.all([decision(permission.id), decision(permission.id)])
    expect(decisions.map(({ status }) => status).toSorted()).toEqual([200, 409])
    for (const client of [first, second]) {
      await expect.poll(() => client.frames.filter((frame) => frame.type === 'permission.updated')
        .map((frame) => frame.permission.status)).toEqual(['pending', 'approved'])
      await expect.poll(() => client.frames.find((frame) => frame.type === 'message.created' && frame.message.seq === 2))
        .toMatchObject({ message: { text: '研究完成' } })
      expect(client.wire.join('\n')).not.toMatch(/raw(?:Input|Output)|private-tool-json-9c56|tool_call_update|test-gateway-bearer/)
    }
    expect(await snapshot(id)).toMatchObject({ turn: { executionStatus: 'completed' }, pendingPermissions: [] })
    const reply = await messages(id, 'after_seq=1')
    expect(reply).toMatchObject([{ seq: 2, role: 'assistant', text: '研究完成' }])
    await expect.poll(() => getDelivery(db, 'done', permission.turnId)).toEqual({ status: 'skipped', payload: { messageId: reply[0]?.id } })
    expect(await messages(id, 'before_seq=2&limit=1')).toEqual([original])
    expect(await readEffects()).toBe('submit-once')
    expect(await promptRecords()).toHaveLength(1)
    const dump = await readFile(dumpPath, 'utf8')
    expect(dump).not.toMatch(/HACHIMI_AUTH_TOKEN|test-gateway-bearer|整理网页资料/)
    expect((await api('/api/push-tokens', 'POST', { token: 'local-device-token' })).status).toBe(204)
    expect((await api('/api/push-tokens/local-device-token', 'DELETE')).status).toBe(204)
    await server.stop()
    expect(logs.join('')).not.toContain(server.authToken)
    const credential = new URL(ticket).searchParams.get('ticket')
    if (!credential) throw new Error('未签发 WS 票据')
    expect(logs.join('')).not.toContain(credential)
  }, 12000)

  it('serializes a session, enforces the global default slot and cancels queued and hung work', async () => {
    await start(await customScenario([{ type: 'gate', name: 'hung' }, { type: 'fault', mode: 'hang' }]))
    const { id } = await session()
    const other = await session('另一个会话')
    const first = await post(id)
    await gateReached('hung')
    const queued = post(id, { localId: 'local-002', text: '同一会话的下一轮' })
    void queued.catch(() => undefined)
    await post(other.id)
    expect(await promptRecords()).toHaveLength(1)
    expect((await api(urlFor(other.id, 'cancel'), 'POST')).status).toBe(202)
    await expect.poll(async () => (await snapshot(other.id)).turn?.executionStatus).toBe('cancelled')
    expect(await promptRecords()).toHaveLength(1)
    expect((await api(urlFor(id, 'cancel'), 'POST')).status).toBe(202)
    const second = await queued
    expect(second.seq).toBe(2)
    await expect.poll(async () => (await promptRecords()).length).toBe(2)
    await release('hung')
    expect((await api(urlFor(id, 'cancel'), 'POST')).status).toBe(202)
    await expect.poll(async () => (await snapshot(id)).turn?.executionStatus).toBe('cancelled')
    expect(await messages(id, 'after_seq=0')).toEqual([first, second])
    expect((await api(urlFor(id, 'cancel'), 'POST')).status).toBe(409)
  }, 12000)

  it('distinguishes rejecting a tool, withdrawing an approval and cancelling the turn', async () => {
    const permissionStep = (toolCallId: string, expected: unknown) => ({
      type: 'permission', toolCall: { toolCallId, kind: 'edit' },
      options: [{ kind: 'reject_once', optionId: 'reject-exact', name: 'Reject once' }],
      expect: expected,
    })
    await start(await customScenario([
      permissionStep('tool-rejected', { outcome: 'selected', optionId: 'reject-exact' }),
      permissionStep('tool-withdrawn', { outcome: 'cancelled' }),
      permissionStep('tool-stopped', { outcome: 'cancelled' }),
      { type: 'fault', mode: 'hang' },
    ]))
    const { id } = await session()
    await post(id)

    async function activePermission(toolCallId: string) {
      await expect.poll(async () => {
        const current = await snapshot(id)
        return {
          executionStatus: current.turn?.executionStatus,
          pendingToolCalls: current.pendingPermissions.map((item) => item.toolCallId),
        }
      }, { timeout: 4000 }).toMatchObject({
        executionStatus: 'running', pendingToolCalls: expect.arrayContaining([toolCallId]),
      })
      const permission = (await snapshot(id)).pendingPermissions.find((item) => item.toolCallId === toolCallId)
      if (!permission) throw new Error('审批未出现')
      return permission.id
    }

    const rejected = await activePermission('tool-rejected')
    const rejectResponse = await decision(rejected, { outcome: 'selected', optionId: 'reject-exact' })
    expect(rejectResponse.status).toBe(200)
    expect(await rejectResponse.json()).toMatchObject({ status: 'rejected' })
    const withdrawn = await activePermission('tool-withdrawn')
    const withdrawResponse = await api('/api/permissions/' + withdrawn + '/resolve', 'POST', { outcome: 'cancelled' })
    expect(withdrawResponse.status).toBe(200)
    expect(await withdrawResponse.json()).toMatchObject({ status: 'cancelled' })
    const stopped = await activePermission('tool-stopped')
    expect((await api(urlFor(id, 'cancel'), 'POST')).status).toBe(202)
    await expect.poll(async () => (await snapshot(id)).turn?.executionStatus).toBe('cancelled')
    expect((await decision(stopped)).status).toBe(409)
    expect(await snapshot(id)).toMatchObject({ pendingPermissions: [] })
    expect(await messages(id, 'after_seq=1')).toEqual([])
  }, 12000)

  it('expires a live permission and sends cancellation to ACP without stopping the entire turn', async () => {
    await start(await customScenario([{
      type: 'permission', toolCall: { toolCallId: 'expired-tool', kind: 'execute' },
      options: [{ kind: 'allow_once', optionId: 'opaque-once-92', name: 'Allow once' }],
      expect: { outcome: 'cancelled' },
    }, { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已跳过工具' } } }]), {
      permissionLifetimeMs: 250,
    })
    const conn = connect(await ticketUrl())
    expect(await conn.status).toBe(101)
    const { id } = await session()
    await post(id)
    const permission = await pendingPermission(conn.frames)
    await expect.poll(() => conn.frames.find((frame) => frame.type === 'permission.updated' && frame.permission.status === 'expired'))
      .toBeDefined()
    expect((await decision(permission.id)).status).toBe(410)
    await expect.poll(async () => (await snapshot(id)).turn?.executionStatus).toBe('completed')
    expect(await snapshot(id)).toMatchObject({ pendingPermissions: [] })
    expect(await messages(id, 'after_seq=1')).toMatchObject([{ text: '已跳过工具' }])
  }, 12000)
})

describe('SIGKILL recovery on the same SQLite WAL', () => {
  it.each(checkpoints)('preserves the exact commit boundary at %s', async (checkpoint) => {
    await Promise.all(checkpoints.filter((name) => name !== checkpoint).map(release))
    await start(approvalScript, { gateDir: isolation.gateDir })
    const old = instance
    if (!old) throw new Error('网关未启动')
    const conn = connect(await ticketUrl())
    expect(await conn.status).toBe(101)
    const { id } = await session()
    const original = await post(id)
    const permission = await pendingPermission(conn.frames)
    const resolving = decision(permission.id).then((response) => response.status, () => -1)
    await gateReached(checkpoint)
    const records = await promptRecords()
    const worker = records[0]
    if (!worker) throw new Error('执行器未启动')
    const effect = checkpoint.startsWith('turn_') ? 'submit-once' : ''
    const committed = checkpoint === 'turn_before_broadcast'
    expect(await readEffects()).toBe(effect)
    expect(await snapshot(id)).toMatchObject({ turn: { executionStatus: committed ? 'completed' : 'running' } })
    expect(conn.frames.some((frame) => frame.type === 'message.created' && frame.message.role === 'assistant')).toBe(false)
    await expect(access(isolation.database + '-wal')).resolves.toBeUndefined()
    const socketClosed = once(conn.socket, 'close')
    await old.stop('SIGKILL')
    await socketClosed
    expect(await resolving).toBe(checkpoint.startsWith('decision_') ? -1 : 200)

    await start()
    expect(() => process.kill(worker.pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    const recovered = await snapshot(id)
    expect(recovered.pendingPermissions).toEqual([])
    expect(recovered.turn).toMatchObject({
      id: original.turnId, executionStatus: committed ? 'completed' : 'interrupted',
      reason: committed ? null : '执行中断，外部结果待核对',
    })
    expect((await decision(permission.id)).status).toBe(409)
    expect(await post(id)).toEqual(original)
    expect(await messages(id, 'after_seq=0')).toMatchObject(committed
      ? [original, { role: 'assistant', seq: 2, text: '研究完成' }]
      : [original])
    const replies = await messages(id, 'after_seq=1')
    expect(replies).toMatchObject(committed ? [{ seq: 2 }] : [])
    using db = openDatabase(isolation.database)
    await expect.poll(() => getDelivery(db, 'done', permission.turnId)).toEqual(committed
      ? { status: 'skipped', payload: { messageId: replies[0]?.id } } : undefined)
    expect(getDelivery(db, 'permission', permission.id)).toMatchObject({ status: 'skipped' })
    expect(getPermission(db, permission.id)?.status).toBe(checkpoint === 'decision_before_db' ? 'interrupted' : 'approved')
    expect(getWorkerPaths(db)).toEqual([])
    expect(await promptRecords()).toEqual(records)
    expect(await readEffects()).toBe(effect)
  }, 12000)
})
