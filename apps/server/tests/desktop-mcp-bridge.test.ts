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
import { taskChainId } from '../src/db/task-chains.ts'
import { dispatchDesktop, mountDesktop } from '../src/services/broker-desktop.ts'
import { createBrokerGrants } from '../src/services/broker-grants.ts'
import { createDesktopControlClient } from '../src/services/desktop-control-client.ts'
import { builtinDesktopTools, discoverDesktopTools } from '../src/services/broker-desktop-manifest.ts'
import { createDesktopLease, desktopTarget } from '../src/services/desktop-lease.ts'
import { createDesktopMcpBridge, desktopMcpTarget } from '../src/services/desktop-mcp-bridge.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createMcpBroker } from '../src/services/mcp-broker.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createTurnProgress } from '../src/services/turn-progress.ts'

const shutdown = new AbortController()
const cleanups: (() => unknown)[] = []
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

it('sends the same scope and grant on initialize, renewal, tools/call and both DELETEs', async () => {
  const requests: Array<{ method: string; session: string | null; scope: string | null; grant: string | null }> = []
  let initialized = 0
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const headers = new Headers(init?.headers)
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { method: string; id?: number } : undefined
    const method = body?.method ?? 'DELETE'
    const session = headers.get('mcp-session-id')
    requests.push({ method, session, scope: headers.get('x-hachimi-scope-id'), grant: headers.get('x-hachimi-scope-grant-gen') })
    if (method === 'initialize') {
      return Response.json({ jsonrpc: '2.0', id: body?.id, result: { protocolVersion: '2025-03-26' } },
        { headers: { 'mcp-session-id': String(++initialized) } })
    }
    if (method === 'tools/list' && session === '1') return new Response(null, { status: 404 })
    if (body?.id) return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [] } })
    return new Response(null, { status: 204 })
  })
  try {
    const signal = shutdown.signal
    const session = await createDesktopMcpBridge(desktopMcpTarget()).openSession(signal, { scopeId: 'chain:alpha', grantGen: 7 })
    await session.listTools(signal)
    await session.callTool('browser_snapshot', {}, signal)
    await session.close()
    expect(requests.map(r => [r.method, r.session])).toEqual([
      ['initialize', null], ['notifications/initialized', '1'], ['tools/list', '1'],
      ['initialize', null], ['notifications/initialized', '2'], ['DELETE', '1'],
      ['tools/list', '2'], ['tools/call', '2'], ['DELETE', '2'],
    ])
    expect(requests.every(r => r.scope === 'chain:alpha' && r.grant === '7')).toBe(true)
  } finally { fetchMock.mockRestore() }
})

it('allows metadata discovery without a scope and discards browser_run_code_unsafe', async () => {
  const tools = ['browser_run_code_unsafe', 'browser_snapshot'].map(name => ({ name, inputSchema: {} }))
  const openSession = vi.fn(async () => ({ listTools: async () => ({ tools }), close: async () => {}, callTool: vi.fn() }))
  const manifest = await discoverDesktopTools({ openSession }, shutdown.signal)
  expect(openSession.mock.calls[0]).toHaveLength(1)
  expect(manifest.map(t => t.name)).toContain('browser_snapshot')
  expect(manifest.map(t => t.name)).not.toContain('browser_run_code_unsafe')
})

it('mounts a database-backed scope without a session cache and revokes only its own generation', async () => {
  using db = openDatabase(':memory:')
  const primary = initializePrimary(db, 1)
  const runEpoch = 'scope-test'
  admitPrimaryMessage(db, primary, { localId: 'scope-test', text: 'Browse documentation', desktop: true },
    { now: 2, runEpoch, deterministic: true, desktop: true, maxPromptBytes: 100_000 })
  const task = claimTask(db, primary, 'worker', runEpoch, 3)!
  const progress = createTurnProgress(projectTurnV1(task), createGatewayEvents())
  const grants = createBrokerGrants(() => true)
  const control = createDesktopControlClient(desktopMcpTarget())
  const activate = vi.spyOn(control, 'activateScope').mockImplementation(async p => ({ ...p, incarnation: 1 }))
  const revoke = vi.spyOn(control, 'revokeScope').mockResolvedValue({ ok: true })
  const bridge = createDesktopMcpBridge(desktopMcpTarget())
  const opened = vi.spyOn(bridge, 'openSession').mockImplementation(async () => ({
    close: async () => {}, callTool: async () => ({}), listTools: async () => ({ tools: [] }),
  }))
  const lease = createDesktopLease(desktopTarget('127.0.0.1:5901'), { control })
  const mount = () => mountDesktop(db, grants, 'http://localhost/mcp', task, { tools: browserTools, lease, bridge }, progress, shutdown.signal, 0)
  const a = mount()
  const b = mount()
  try {
    for (const mounted of [a, b]) {
      const grant = grants.authenticate(mounted.server.headers[0]!.value)!
      if (!('desktopTools' in grant.binding)) throw new Error('expected desktop binding')
      await grant.binding.session(grant.signal)
    }
    const scopeId = 'chain:' + taskChainId(db, task.id)
    expect(activate.mock.calls.map(([p]) => [p.scopeId, p.grantGen, p.label])).toEqual([
      [scopeId, 1, '后台任务'], [scopeId, 2, '后台任务'],
    ])
    expect(opened.mock.calls.map(([, scope]) => scope)).toEqual([{ scopeId, grantGen: 1 }, { scopeId, grantGen: 2 }])
    await a.revoke()
    expect(revoke.mock.calls).toEqual([[{ scopeId, grantGen: 1, closeWindows: false }]])
    await b.revoke()
    expect(revoke.mock.lastCall?.[0]).toEqual({ scopeId, grantGen: 2, closeWindows: false })
  } finally {
    await Promise.all([a.revoke(), b.revoke()])
    lease.close()
    progress.stop()
  }
})

it('uses clean thread/task titles for desktopScope labels and transport-aware wording for screencast vs vnc', async () => {
  using db = openDatabase(':memory:')
  const primary = initializePrimary(db, 1)
  const runEpoch = 'label-test'
  admitPrimaryMessage(db, primary, { localId: 'label-test', text: 'raw secret prompt instruction', desktop: true }, {
    now: 2, runEpoch, deterministic: true, desktop: true, maxPromptBytes: 100_000,
  })
  const task = claimTask(db, primary, 'worker', runEpoch, 3)!
  const progress = createTurnProgress(projectTurnV1(task), createGatewayEvents())
  const observe = vi.spyOn(progress, 'observe')
  const grants = createBrokerGrants(() => true)
  const control = createDesktopControlClient(desktopMcpTarget())
  const activate = vi.spyOn(control, 'activateScope').mockImplementation(async p => ({ ...p, incarnation: 1 }))
  vi.spyOn(control, 'revokeScope').mockResolvedValue({ ok: true })
  vi.spyOn(control, 'getStatus').mockResolvedValue({
    daemonInstanceId: 'd-1', browserEpoch: 1, controllerEpoch: 1, controlSeq: 0,
    cdpConnected: true, cdpState: 'connected', daemonFence: 'open', daemonFenceOwner: 0,
    takeoverGen: 0, focusedScopeId: 'main',
    views: [{
      scopeId: 'chain:' + taskChainId(db, task.id), label: '请求', kind: 'worker',
      ownerId: 'chain:' + taskChainId(db, task.id), incarnation: 1, tabCount: 1,
      activeUrl: 'https://example.com', activeTitle: 'Example', needsAttention: false,
      windowAlive: true, lastActiveAtMs: 1,
    }],
  })
  vi.spyOn(control, 'verifyTakeoverState').mockResolvedValue({
    alive: true, changed: false, url: 'https://example.com', title: 'Example', snapshot: '',
  })
  const bridge = createDesktopMcpBridge(desktopMcpTarget())
  vi.spyOn(bridge, 'openSession').mockResolvedValue({
    close: async () => {}, callTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }), listTools: async () => ({ tools: [] }),
  })
  const vaultDir = await mkdtemp(join(tmpdir(), 'hachimi-vault-wording-'))
  cleanups.push(() => rm(vaultDir, { recursive: true, force: true }))
  const screencastLease = createDesktopLease(desktopTarget('127.0.0.1:5901'), { control, transport: 'screencast' })
  const mounted = mountDesktop(db, grants, 'http://localhost/mcp', task, { tools: builtinDesktopTools(), lease: screencastLease, bridge }, progress, shutdown.signal, 0)
  try {
    const grant = grants.authenticate(mounted.server.headers[0]!.value)!
    if (!('desktopTools' in grant.binding)) throw new Error('expected desktop binding')

    // 1. desktopScope uses task.title ('后台任务') instead of raw turn_inputs.instruction.
    await grant.binding.session(grant.signal)
    expect(activate).toHaveBeenCalledWith(expect.objectContaining({ label: '后台任务' }), expect.any(AbortSignal))
    expect(activate.mock.calls[0]?.[0].label).not.toContain('raw secret prompt')

    // 1b. When a task thread exists, desktopScope prefers the thread title.
    const { transaction } = await import('../src/db/database.ts')
    const { createTaskThreadInTransaction } = await import('../src/db/task-thread-admission.ts')
    const createdThread = transaction(db, () => createTaskThreadInTransaction(
      db, primary,
      { localId: 'thread-1', title: '机票比价任务', text: 'raw secret thread prompt', desktop: true },
      { now: 10, runEpoch: 'thread-epoch', maxPromptBytes: 100_000, desktop: true, desktopEnabled: true },
      { key: 'k-1' },
    ))
    if (createdThread.result !== 'created' || !createdThread.turn) throw new Error('expected created thread')
    const threadMounted = mountDesktop(
      db, grants, 'http://localhost/mcp',
      { ...createdThread.turn, title: '不应该覆盖线程标题' },
      { tools: browserTools, lease: screencastLease, bridge }, progress, shutdown.signal, 0,
    )
    try {
      const threadGrant = grants.authenticate(threadMounted.server.headers[0]!.value)!
      if (!('desktopTools' in threadGrant.binding)) throw new Error('expected desktop binding')
      await threadGrant.binding.session(threadGrant.signal)
      expect(activate).toHaveBeenLastCalledWith(
        expect.objectContaining({ scopeId: 'thread:' + createdThread.taskThread.sessionId, label: '机票比价任务' }),
        expect.any(AbortSignal),
      )
    } finally {
      await threadMounted.revoke()
    }

    // 2. screencast wording for progress and takeover reply.
    const takeoverRes = await dispatchDesktop(grant, grant.binding, {
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: 'browser_request_human_takeover', arguments: { reason: 'login_required' } },
    }, grants.valid, db, createVaultStore(vaultDir), createGatewayEvents())
    expect(observe).toHaveBeenCalledWith('正在操作内置浏览器…')
    expect((takeoverRes as { content: Array<{ text: string }> }).content[0]?.text).toContain('Built-in Browser')

    // 3. screencast wording when blocked by manual control.
    const manualBinding = { ...grant.binding, acquire: () => 'manual' as const }
    await expect(dispatchDesktop(grant, manualBinding, {
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: 'browser_snapshot', arguments: {} },
    }, grants.valid, db, createVaultStore(vaultDir), createGatewayEvents())).resolves.toMatchObject({
      isError: true,
      content: [{ text: '用户正在手动控制内置浏览器。请等待用户交还控制后再使用浏览器。' }],
    })

    // 4. Neutral manifest description for takeover tool.
    const takeoverTool = builtinDesktopTools().find((t) => t.name === 'browser_request_human_takeover')
    expect(takeoverTool?.description).toContain('用户在浏览器中亲自操作')
    expect(takeoverTool?.description).not.toContain('云电脑')
  } finally {
    await mounted.revoke()
    screencastLease.close()
    progress.stop()
  }
})
