import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectTurnV1 } from '@hachimi/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import {
  browserResults, browserRpcError, browserTools, startPlaywrightMcpFixture,
} from '../../../tools/hachimi-ctl/tests/support/playwright-mcp.ts'
import { openDatabase } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask, completeTask } from '../src/db/primary-tasks.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { createDesktopLease, desktopTarget } from '../src/services/desktop-lease.ts'
import { createDesktopMcpBridge, desktopMcpTarget } from '../src/services/desktop-mcp-bridge.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createMcpBroker } from '../src/services/mcp-broker.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createTurnProgress } from '../src/services/turn-progress.ts'

const shutdown = new AbortController()
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function upstream(options?: Parameters<typeof startPlaywrightMcpFixture>[0]) {
  const server = await startPlaywrightMcpFixture(options)
  cleanups.push(server.close)
  return { ...server, bridge: createDesktopMcpBridge(server.url) }
}

it('requires an explicit numeric IPv4 loopback port and the exact MCP path', () => {
  expect(desktopMcpTarget()).toBe('http://127.0.0.1:9223/mcp')
  expect(desktopMcpTarget('http://127.0.0.1:80/mcp')).toBe('http://127.0.0.1:80/mcp')
  for (const endpoint of [
    'http://localhost:9223/mcp', 'http://127.0.0.2:9223/mcp', 'https://127.0.0.1:9223/mcp',
    'http://127.0.0.1/mcp', 'http://127.0.0.1:65536/mcp', 'http://127.0.0.1:0/mcp',
    'http://127.0.0.1:9223/mcp?foo=bar', 'http://127.0.0.1:9223/mcp#test', 'http://127.0.0.1:9223/mcp/',
    'http://user@127.0.0.1:9223/mcp', ' http://127.0.0.1:9223/mcp',
  ]) expect(() => desktopMcpTarget(endpoint)).toThrow()
})

it.each(['json', 'sse'] as const)('negotiates a session and preserves MCP results over %s', async (format) => {
  const mcp = await upstream({ format })
  const signal = AbortSignal.timeout(5000)
  const session = await mcp.bridge.openSession(signal)
  cleanups.push(session.close)
  expect(mcp.requests.slice(0, 2)).toEqual([
    expect.objectContaining({ method: 'initialize', session: undefined, accept: 'application/json, text/event-stream',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'hachimi-gw', version: '1' } } }),
    expect.objectContaining({ method: 'notifications/initialized', session: 'desktop-session-1', protocol: '2025-06-18' }),
  ])
  expect(await session.listTools(signal, { cursor: 'next' })).toEqual({ tools: browserTools })
  expect(mcp.requests.at(-1)?.params).toEqual({ cursor: 'next' })
  expect(await session.callTool('browser_take_screenshot', {}, signal)).toEqual(browserResults.browser_take_screenshot)
  await expect(session.callTool('browser_invalid', undefined, signal)).rejects.toMatchObject({ rpc: browserRpcError })
  await Promise.all([session.close(), session.close()])
  expect(mcp.requests.filter(({ method }) => method === 'DELETE')).toEqual([
    expect.objectContaining({ session: 'desktop-session-1', protocol: '2025-06-18' }),
  ])
})

it('uses a stateless upstream with zero session headers and no DELETE', async () => {
  const mcp = await upstream({ stateless: true })
  const signal = AbortSignal.timeout(5000)
  const session = await mcp.bridge.openSession(signal)
  cleanups.push(session.close)
  expect(await session.listTools(signal)).toEqual({ tools: browserTools })
  await session.close()
  expect(mcp.requests.map(({ method, session }) => [method, session])).toEqual([
    ['initialize', undefined], ['notifications/initialized', undefined], ['tools/list', undefined],
  ])
})

it.each([400, 404])('renews once after HTTP %i on list and leaves further recovery to the next request', async (status) => {
  const mcp = await upstream({ expire: [status, status] })
  const signal = AbortSignal.timeout(5000)
  const session = await mcp.bridge.openSession(signal)
  cleanups.push(session.close)
  await expect(session.listTools(signal)).rejects.toMatchObject({ status })
  expect(mcp.requests.filter(({ method }) => method === 'initialize')).toHaveLength(2)
  expect(await session.listTools(signal)).toEqual({ tools: browserTools })
  expect(await session.callTool('browser_navigate', { url: 'http://example.test' }, signal)).toEqual(browserResults.browser_navigate)
  expect(mcp.requests.at(-1)?.session).toBe('desktop-session-3')
  await session.close()
  expect(mcp.requests.at(-1)).toMatchObject({ method: 'DELETE', session: 'desktop-session-3' })
})

it('aborts a pending tool call without replaying the browser action', async () => {
  const waiting = Promise.withResolvers<void>()
  const arrived = Promise.withResolvers<void>()
  const mcp = await upstream({ onCall() { arrived.resolve(); return waiting.promise } })
  const session = await mcp.bridge.openSession(shutdown.signal)
  cleanups.push(session.close, () => waiting.resolve())
  const call = new AbortController()
  const invoked = session.callTool('browser_click', { ref: 'e3' }, call.signal)
  await arrived.promise
  call.abort()
  await expect(invoked).rejects.toMatchObject({ name: 'AbortError' })
  expect(mcp.calls()).toEqual([{ name: 'browser_click', arguments: { ref: 'e3' } }])
})

async function brokerFixture(initialize = true, options?: Parameters<typeof upstream>[0]) {
  const mcp = await upstream(options)
  const directory = await mkdtemp(join(tmpdir(), 'hachimi-desktop-broker-'))
  const db = openDatabase(':memory:')
  cleanups.push(() => db.close(), () => rm(directory, { recursive: true, force: true }))
  const sessionId = initializePrimary(db, 1)
  const runEpoch = 'desktop-test'
  admitPrimaryMessage(db, sessionId, { localId: 'desktop', text: 'browse', desktop: true }, {
    now: 2, runEpoch, deterministic: true, desktop: true, maxPromptBytes: 100_000,
  })
  const task = claimTask(db, sessionId, 'worker', runEpoch, 3)
  if (!task) throw new Error('worker expected')
  const events = createGatewayEvents()
  const signal = shutdown.signal
  const permissions = createPermissionCoordinator(db, runEpoch, events, async () => {}, signal, 10_000, () => {})
  const progress = createTurnProgress(projectTurnV1(task), events)
  const observe = vi.spyOn(progress, 'observe')
  const broker = await createMcpBroker({ db, runEpoch, events, permissions, vault: createVaultStore(directory) })
  cleanups.push(async () => { progress.stop(); permissions.close(); await broker.close() })
  const lease = createDesktopLease(desktopTarget('127.0.0.1:5901'))
  const mounted = broker.mountDesktop(task, { bridge: mcp.bridge, lease, tools: browserTools }, progress, signal, 2)
  cleanups.push(mounted.revoke)
  const { server } = mounted
  let nextId = 0
  function send(method: string, params?: unknown, authorization = server.headers[0]!.value,
    id = method.startsWith('notifications/') ? undefined : ++nextId) {
    return fetch(server.url, {
      method: 'POST', headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    })
  }
  if (initialize) {
    expect((await send('initialize', { protocolVersion: '2025-03-26' })).status).toBe(200)
    expect((await send('notifications/initialized')).status).toBe(202)
  }
  return { broker, db, mcp, send, lease, observe, mounted, task }
}

it('accepts the agy 1.5.18 handshake and browser tool call on one grant', async () => {
  const f = await brokerFixture(false)
  const discover = await f.send('server/discover', {})
  expect.soft({ status: discover.status, body: await discover.json() }).toEqual({
    status: 200, body: { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } },
  })

  const initialize = await f.send('initialize', { protocolVersion: '2025-03-26' })
  expect(initialize.status).toBe(200)
  expect(await initialize.json()).toMatchObject({ jsonrpc: '2.0', id: 2, result: { capabilities: { tools: {} } } })
  expect((await f.send('notifications/initialized')).status).toBe(202)
  const { server } = f.mounted
  expect((await fetch(server.url, { headers: { authorization: server.headers[0]!.value } })).status).toBe(405)

  const listed = await f.send('tools/list', {})
  expect(listed.status).toBe(200)
  expect(await listed.json()).toEqual({ jsonrpc: '2.0', id: 3, result: { tools: browserTools } })
  const roots = await f.send('notifications/roots/list_changed')
  expect.soft({ status: roots.status, body: await roots.text() }).toEqual({ status: 202, body: '' })

  const call = { name: 'browser_navigate', arguments: { url: 'http://example.test' } }
  const response = await f.send('tools/call', call)
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ jsonrpc: '2.0', id: 4, result: browserResults.browser_navigate })
  expect((await f.send('notifications/cancelled', { requestId: 4 })).status).toBe(202)
  expect(f.mcp.requests.map(({ method }) => method)).toEqual(['initialize', 'notifications/initialized', 'tools/call'])
  expect(f.mcp.calls()).toEqual([call])
})

it('preserves broker errors around discovery and ready notifications', async () => {
  const f = await brokerFixture(false)
  const call = { name: 'browser_navigate', arguments: { url: 'http://example.test' } }
  const early = await f.send('tools/call', call)
  expect(early.status).toBe(400)
  expect(await early.json()).toEqual({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'broker_session_not_ready' } })
  const earlyRoots = await f.send('notifications/roots/list_changed')
  expect(earlyRoots.status).toBe(400)
  expect(await earlyRoots.json()).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32602, message: 'broker_session_not_ready' } })
  expect((await f.send('initialize', { protocolVersion: '2025-03-26' })).status).toBe(200)
  expect((await f.send('notifications/initialized')).status).toBe(202)

  const rootsWithId = await f.send('notifications/roots/list_changed', undefined, undefined, 10)
  expect(rootsWithId.status).toBe(400)
  expect(await rootsWithId.json()).toEqual({ jsonrpc: '2.0', id: 10, error: { code: -32602, message: 'broker_method_unknown' } })
  const invalid = await f.send('tools/call', { name: call.name, arguments: [] })
  expect(invalid.status).toBe(400)
  expect(await invalid.json()).toEqual({ jsonrpc: '2.0', id: 3, error: { code: -32602, message: 'broker_params_invalid' } })

  await f.mounted.revoke()
  const revoked = await f.send('server/discover', {})
  expect(revoked.status).toBe(401)
  expect(await revoked.json()).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'broker_grant_invalid' } })
  expect(f.mcp.requests).toEqual([])
})

it('mounts lazily on the existing broker without a vault, preserves tool content, and closes on revoke', async () => {
  const f = await brokerFixture()
  expect(f.broker.vaultStatus().status).toBe('unconfigured')
  expect(f.mounted.server).toMatchObject({ name: 'hachimi_desktop', url: f.broker.url })
  expect(f.mcp.requests).toHaveLength(0)
  expect((await f.send('tools/list', undefined, 'Bearer invalid')).status).toBe(401)
  expect(f.mcp.requests).toHaveLength(0)
  const listed = await f.send('tools/list')
  expect(await listed.json()).toMatchObject({ result: { tools: browserTools } })
  const response = await f.send('tools/call', { name: 'browser_take_screenshot', arguments: {} })
  expect(await response.json()).toMatchObject({ result: browserResults.browser_take_screenshot })
  expect(f.observe).toHaveBeenCalledWith('正在操作云电脑浏览器…')
  const error = await f.send('tools/call', { name: 'browser_invalid' })
  expect(error.status).toBe(403)
  expect(await error.json()).toMatchObject({ error: { message: 'broker_tool_denied' } })
  expect(f.mcp.requests.every(({ authorization }) => authorization === undefined)).toBe(true)
  await f.mounted.revoke()
  expect(f.mcp.requests.at(-1)).toMatchObject({ method: 'DELETE', session: 'desktop-session-1' })
  expect((await f.send('tools/call', { name: 'browser_click' })).status).toBe(401)
})

it('lists tools under manual control and makes zero browser calls until the user hands back', async () => {
  const f = await brokerFixture()
  expect(f.lease.issue('human', 'takeover')).toBeDefined()
  expect((await f.send('tools/list')).status).toBe(200)
  expect((await f.send('tools/call', { name: 'unrelated' })).status).toBe(403)
  const call = () => f.send('tools/call', { name: 'browser_click' })
  expect(await (await call()).json()).toMatchObject({
    result: { isError: true, content: [{ text: '用户正在手动控制云电脑。请等待用户交还控制后再使用浏览器。' }] },
  })
  expect(f.mcp.calls()).toEqual([])
  expect(f.lease.release('human')).toBe(true)
  expect(f.lease.issue('human', 'takeover')).toBeDefined()
  expect(f.lease.release('human')).toBe(true)
  expect(await (await call()).json()).toMatchObject({ result: browserResults.browser_click })
  expect(f.lease.issue('human', 'takeover')).toBeUndefined()
  await f.mounted.revoke()
  expect(f.lease.issue('human', 'takeover')).toBeDefined()
  expect(f.lease.release('human')).toBe(true)
})

it('revokes an initialized grant after losing turn liveness', async () => {
  const f = await brokerFixture()
  expect((await f.send('tools/list')).status).toBe(200)
  expect((await f.send('tools/call', { name: 'browser_snapshot' })).status).toBe(200)
  expect(f.lease.issue('viewer', 'takeover')).toBeUndefined()
  completeTask(f.db, f.task, 'completed', Date.now(), null)
  expect((await f.send('tools/list')).status).toBe(401)
  expect((await f.send('tools/call', { name: 'browser_click' })).status).toBe(401)
  expect(f.mcp.calls().map(({ name }) => name)).toEqual(['browser_snapshot'])
  await f.mounted.revoke()
  expect(f.mcp.requests.at(-1)?.method).toBe('DELETE')
  expect(f.lease.issue('viewer', 'takeover')).toBeDefined()
  f.lease.release('viewer')
})

it('releases the desktop when an in-flight MCP client disconnects', async () => {
  const arrived = Promise.withResolvers<void>()
  const wait = Promise.withResolvers<void>()
  const f = await brokerFixture(true, { onCall() { arrived.resolve(); return wait.promise } })
  cleanups.push(wait.resolve)
  const controller = new AbortController()
  const { url, headers } = f.mounted.server
  const pending = fetch(url, {
    method: 'POST', signal: controller.signal,
    headers: { authorization: headers[0]!.value, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_snapshot' } }),
  })
  await arrived.promise
  expect(f.lease.issue('viewer', 'takeover')).toBeUndefined()
  controller.abort()
  await expect(pending).rejects.toHaveProperty('name', 'AbortError')
  await expect.poll(() => f.lease.issue('viewer', 'takeover')).toBeDefined()
  expect(f.mcp.requests.at(-1)?.method).toBe('DELETE')
  expect(f.mcp.calls()).toHaveLength(1)
  expect((await f.send('tools/list')).status).toBe(401)
})
