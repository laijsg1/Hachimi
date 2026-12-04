import { once } from 'node:events'
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:net'
import type { Socket } from 'node:net'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { capabilitiesSchema, desktopViewsResponseSchema, desktopTicketV2ResponseSchema, desktopFocusResponseSchema, sessionSchema, sessionSnapshotSchema, wsTicketSchema } from '@hachimi/protocol'
import type { DesktopMode } from '@hachimi/protocol'
import { WebSocket } from 'ws'
import { createDesktopControlClient } from '../../../apps/server/src/services/desktop-control-client.ts'
import { startPlaywrightMcpFixture } from './support/playwright-mcp.ts'
import { createIsolation, startIsolatedServer } from '../src/isolated-process.ts'

const version = Buffer.from('RFB 003.008\n')
const security = Buffer.from([1, 1])
const securityResult = Buffer.alloc(4)
const serverInit = Buffer.alloc(24)
let isolation: Awaited<ReturnType<typeof createIsolation>>
let gateway: Awaited<ReturnType<typeof startIsolatedServer>>
let daemon: Awaited<ReturnType<typeof startPlaywrightMcpFixture>>
let listener: ReturnType<typeof createServer>
const peers = new Set<Socket>()
const browsers = new Set<WebSocket>()
const received: Buffer[] = []
const connections: Socket[] = []
const logs: string[] = []

beforeEach(async () => {
  isolation = await createIsolation()
  received.length = 0
  connections.length = 0
  logs.length = 0
  listener = createServer((socket) => {
    connections.push(socket)
    peers.add(socket)
    socket.once('close', () => peers.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.on('data', (data) => received.push(data))
    socket.write(version)
  })
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const address = listener.address()
  if (!address || typeof address === 'string') throw new Error('TCP 替身未启动')
  daemon = await startPlaywrightMcpFixture()
  gateway = await startIsolatedServer(isolation, 'http://127.0.0.1:9000', {
    vncPort: address.port, desktopMcpUrl: daemon.url,
    onOutput: (entry) => logs.push(entry),
    fakeAgy: {
      scenarioPath: fileURLToPath(new URL('../fixtures/dot-stop.json', import.meta.url)),
      dumpPath: join(isolation.root, 'agy.json'),
    },
  })
})

afterEach(async () => {
  for (const socket of browsers) socket.terminate()
  for (const socket of peers) socket.destroy()
  listener?.close()
  await gateway?.stop()
  await daemon?.close()
  await isolation?.cleanup()
})

function request(path: string, payload?: object, authenticate = true) {
  return fetch(gateway.url + '/api/' + path, {
    method: payload ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(authenticate && { Authorization: 'Bearer ' + gateway.authToken }) },
    body: payload && JSON.stringify(payload),
    signal: AbortSignal.timeout(5000),
  })
}

async function issue(mode: DesktopMode, deviceId: string) {
  const response = await request('desktop/ticket', { mode, deviceId })
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('no-store')
  return wsTicketSchema.parse(await response.json())
}

function browser(ticket: string) {
  const ws = new WebSocket(gateway.url.replace(/^http:/u, 'ws:') + '/ws/vnc?' + new URLSearchParams({ ticket }))
  browsers.add(ws)
  ws.on('error', () => undefined)
  ws.once('close', () => browsers.delete(ws))
  const status = new Promise<number>((resolve, reject) => {
    ws.once('open', () => resolve(101))
    ws.once('error', reject)
    ws.once('unexpected-response', (_request, response) => {
      response.resume()
      resolve(response.statusCode ?? 0)
      ws.terminate()
    })
  })
  const messages: Buffer[] = []
  ws.on('message', (data) => { if (Buffer.isBuffer(data)) messages.push(data) })
  return { ws, status, messages }
}

const input = () => Buffer.concat(received)
const waitInput = (value: Buffer) => expect.poll(input).toEqual(value)

async function handshakeSession(ticket: string) {
  const { ws, status, messages } = browser(ticket)
  expect(await status).toBe(101)
  await expect.poll(() => Buffer.concat(messages)).toEqual(version)
  const peer = connections.at(-1)
  if (!peer) throw new Error('TCP 连接缺失')
  ws.send(version.subarray(0, 5))
  ws.send(version.subarray(5))
  await waitInput(version)
  peer.write(security)
  await expect.poll(() => Buffer.concat(messages)).toEqual(Buffer.concat([version, security]))
  const selectNone = Buffer.from([1])
  ws.send(selectNone)
  await waitInput(Buffer.concat([version, selectNone]))
  peer.write(securityResult)
  await expect.poll(() => messages.length).toBeGreaterThanOrEqual(3)
  ws.send(Buffer.from([1]))
  const handshake = Buffer.concat([version, selectNone, Buffer.from([1])])
  await waitInput(handshake)
  peer.write(serverInit)
  await expect.poll(() => Buffer.concat(messages)).toEqual(Buffer.concat([version, security, securityResult, serverInit]))
  return { ws, handshake, peer }
}

it('authenticates ticket requests, rejects second controllers and replay, and forwards takeover bytes both ways', async () => {
  expect((await request('desktop/ticket', { mode: 'view', deviceId: 'device-a' }, false)).status).toBe(401)
  expect(capabilitiesSchema.parse(await (await request('capabilities')).json())).toEqual({ desktopEnabled: true })
  const deviceId = 'device-a'
  const ticket = desktopTicketV2ResponseSchema.parse(await (await request('desktop/ticket', { mode: 'takeover', deviceId, protocol: 2 })).json())
  const { leaseId } = ticket
  expect((await request('desktop/ticket', { mode: 'takeover', deviceId: 'device-b' })).status).toBe(409)
  const { ws, handshake, peer } = await handshakeSession(ticket.ticket)
  expect(await browser(ticket.ticket).status).toBe(401)
  const scopeId = crypto.randomUUID()
  const scope = await createDesktopControlClient(daemon.url).activateScope({ scopeId, label: 'test window', ownerId: scopeId, grantGen: 1 })
  const views = desktopViewsResponseSchema.parse(await (await request('desktop/views')).json())
  expect(views).toMatchObject({ leaseId, state: 'connected', views: [{ scopeId: 'main' }, { scopeId, incarnation: scope.incarnation }] })
  const pointer = Buffer.from([5, 1, 0, 37, 0, 71])
  ws.send(pointer)
  await waitInput(Buffer.concat([handshake, pointer]))
  ws.send(JSON.stringify({ type: 'hachimi.cutover', cutoverSeq: 1 }))
  const up = Buffer.from([5, 0, 0, 37, 0, 71])
  await waitInput(Buffer.concat([handshake, pointer, up]))
  // The update request is forwarded while input is closed. Seeing it on TCP proves
  // the preceding pointer was parsed before the HTTP focus acknowledgement.
  const update = Buffer.from([3, 1, 0, 0, 0, 0, 0, 1, 0, 1])
  ws.send(Buffer.concat([Buffer.from([5, 1, 0, 88, 0, 99]), update]))
  await waitInput(Buffer.concat([handshake, pointer, up, update]))
  const focus = await request('desktop/focus', { deviceId, leaseId, scopeId, expectedOwnerId: scopeId, expectedIncarnation: scope.incarnation, cutoverSeq: 1 })
  expect(focus.status).toBe(200)
  expect(desktopFocusResponseSchema.parse(await focus.json())).toMatchObject({ scopeId })
  expect(desktopViewsResponseSchema.parse(await (await request('desktop/views')).json()).focusedScopeId).toBe(scopeId)
  ws.send(pointer)
  await waitInput(Buffer.concat([handshake, pointer, up, update, pointer]))
  const closed = once(ws, 'close')
  const detached = once(peer, 'close')
  expect((await request('desktop/release', { deviceId: 'device-b' })).status).toBe(409)
  expect((await request('desktop/release', { deviceId, leaseId })).status).toBe(204)
  await Promise.all([closed, detached])
  await issue('takeover', 'device-b')
  expect(logs.join('')).not.toContain(ticket.ticket)
}, 10000)

it.each([
  ['pointer', Buffer.from([5, 1, 0, 37, 0, 71])],
  ['key', Buffer.from([4, 1, 0, 0, 0, 0, 0, 65])],
  ['clipboard', Buffer.from([6, 0, 0, 0, 0, 0, 0, 1, 65])],
  ['desktop resize', Buffer.from([251, 0, 0, 16, 0, 16, 0, 0])],
])('allows fragmented read requests and refuses a %s frame coalesced behind one', async (_name, mutation) => {
  const { ws, handshake, peer } = await handshakeSession((await issue('view', 'spectator')).ticket)
  const update = Buffer.alloc(10)
  update[0] = 3
  ws.send(update.subarray(0, 4))
  ws.send(update.subarray(4))
  const expected = Buffer.concat([handshake, update])
  await waitInput(expected)
  const closed = once(ws, 'close')
  const detached = once(peer, 'close')
  ws.send(Buffer.concat([update, mutation]))
  await Promise.all([closed, detached])
  expect([expected.toString('hex'), Buffer.concat([expected, update]).toString('hex')]).toContain(input().toString('hex'))
}, 10000)


it('protects a disconnected controller while a non-browser turn runs and permits takeover during that turn', async () => {
  const { ticket } = await issue('takeover', 'device-a')
  const { ws, status, messages } = browser(ticket)
  expect(await status).toBe(101)
  await expect.poll(() => messages.length).toBeGreaterThan(0)
  const lost = once(ws, 'close')
  const peer = connections[0]
  if (!peer) throw new Error('TCP 连接缺失')
  const detached = once(peer, 'close')
  ws.terminate()
  await Promise.all([lost, detached])
  expect((await request('desktop/ticket', { mode: 'takeover', deviceId: 'device-b' })).status).toBe(409)
  const session = sessionSchema.parse(await (await request('sessions', { title: '断线保护' })).json())
  const gate = () => access(join(isolation.gateDir, 'dot_hang.reached')).then(() => true, () => false)
  expect((await request('sessions/' + session.id + '/messages', { localId: 'queued', text: '执行普通任务' })).status).toBe(200)
  await expect.poll(gate, { timeout: 8000 }).toBe(true)
  expect((await request('desktop/release', { deviceId: 'device-a' })).status).toBe(204)
  await issue('takeover', 'device-b')
  await issue('view', 'device-b')
  expect((await request('sessions/' + session.id + '/cancel', {})).status).toBe(202)
  await expect.poll(async () => {
    const response = await request('sessions/' + session.id + '/snapshot')
    return sessionSnapshotSchema.parse(await response.json()).turn?.executionStatus
  }, { timeout: 8000 }).toBe('cancelled')
  await issue('takeover', 'device-b')
}, 20000)
