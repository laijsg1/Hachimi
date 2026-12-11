import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mcpToolBytes, projectTurnV1 } from '@hachimi/protocol'
import type { PermissionDecision } from '@hachimi/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { getBrokerAccount } from '../src/db/broker.ts'
import { openDatabase } from '../src/db/database.ts'
import { getPermission } from '../src/db/permissions.ts'
import { findTask } from '../src/db/primary-tasks.ts'
import { createSession } from '../src/db/sessions.ts'
import { beginCancellation, recoverPrimaryTasks } from '../src/db/steering.ts'
import { beginTurnWithUserMessage } from '../src/db/turns.ts'
import { saveState } from '../src/db/runtime-state.ts'
import { createOutboundHttp } from '../src/security/outbound-http.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { maxWorkerMcpServers } from '../src/acp/worker-cache-scope.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { BrokerError } from '../src/services/broker-http.ts'
import { createMcpBroker } from '../src/services/mcp-broker.ts'
import { createWorkbenchTools } from '../src/services/workbench-tools.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createTurnProgress } from '../src/services/turn-progress.ts'
import { buildExposedToolNames, connectorServerName, mcpAuthorizationTightened } from '../src/services/broker-tools.ts'
import { mountedWorkerTool, mountWorkerTools } from '../src/services/worker-tools.ts'
import { serveTls, tlsFixture } from './support/tls.ts'

const allow: PermissionDecision = { outcome: 'selected', optionId: 'allow_once' }
const sentinel = 'broker-upstream-sentinel'
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function fixture(options: { idleMs?: number; hang?: boolean
  resolve?: () => Promise<readonly string[]> } = {}) {
  const upstreamCalls: { authorization?: string; body: string }[] = []
  const received = Promise.withResolvers<void>()
  const upstream = await serveTls(async (request, response) => {
    const chunks = []
    for await (const chunk of request) if (Buffer.isBuffer(chunk)) chunks.push(chunk)
    upstreamCalls.push({ authorization: request.headers.authorization, body: Buffer.concat(chunks).toString('utf8') })
    received.resolve()
    if (!options.hang) response.end(JSON.stringify({ result: { content: [{ type: 'text', text: sentinel }] } }))
  })
  cleanups.push(upstream.close)
  const directory = mkdtempSync(join(tmpdir(), 'hachimi-test-broker-'))
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  const keyPath = join(directory, 'keys.json')
  writeFileSync(keyPath, JSON.stringify({ currentKeyId: 'test', keys: { test: randomBytes(32).toString('base64') } }), { mode: 0o640 })
  const db = openDatabase(join(directory, 'hachimi.sqlite'))
  cleanups.push(() => db.close())
  const session = createSession(db, 'Broker test session', Date.now())
  const runEpoch = randomUUID()
  const { turn } = beginTurnWithUserMessage(db, { sessionId: session.id, localId: 'test', text: 'test', runEpoch, now: Date.now() })
  if (!turn) throw new Error('missing turn')
  db.prepare("UPDATE turns SET source = 'worker' WHERE id = ?").run(turn.id)
  const task = findTask(db, turn.id)!
  const events = createGatewayEvents()
  const controller = new AbortController()
  const permissions = createPermissionCoordinator(db, runEpoch, events, async () => {}, controller.signal, 60_000, () => {})
  const progress = createTurnProgress(projectTurnV1(task), events)
  const vault = createVaultStore(directory, keyPath)
  const brokerOptions = { db, runEpoch, events, permissions, vault, idleMs: options.idleMs,
    outbound: createOutboundHttp({ resolve: options.resolve ?? (async () => ['127.0.0.1']), testLoopback: { hostname: 'mcp.test', ca: tlsFixture.cert } }),
  }
  let broker = await createMcpBroker(brokerOptions)
  cleanups.push(async () => { controller.abort(); progress.stop(); permissions.close(); await broker.close() })
  const account = { id: 'acct', connectionId: 'fixture', label: 'Actual connected account', endpoint: upstream.url }
  function connect(secret = sentinel) {
    return broker.connectAccount(account, [
      { name: 'read', description: 'Read', inputSchema: { type: 'object' }, action: 'Read record', access: 'read' },
      { name: 'write', description: 'Write', inputSchema: { type: 'object', properties: { a: {}, b: {} } },
        action: 'Update record', access: 'write' },
    ], Buffer.from(secret))
  }
  connect()
  function mount(selected = ['read', 'write'], serverName = connectorServerName('acct')) {
    const mounted = broker.mount(task, [{ accountId: 'acct', grantedTools: selected }], progress, controller.signal)
    const server = mounted.servers.find(({ name }) => name === serverName)
    if (!server || !('headers' in server)) throw new Error('missing HTTP server')
    const authorization = server.headers[0]!.value
    let id = 0
    return {
      ...mounted, authorization,
      send(method: string, params?: unknown, headers?: Record<string, string>) {
        return fetch(server.url, { method: 'POST',
          headers: { authorization, 'content-type': 'application/json', ...headers },
          body: JSON.stringify({ jsonrpc: '2.0', id: method.startsWith('notifications/') ? undefined : ++id, method, params }),
          signal: AbortSignal.timeout(5000),
        })
      },
    }
  }
  async function initialize(grant: ReturnType<typeof mount>) {
    expect((await grant.send('initialize', { protocolVersion: '2025-06-18' })).status).toBe(200)
    expect((await grant.send('notifications/initialized')).status).toBe(202)
  }
  async function permission() {
    const select = () => db.prepare('SELECT permission_id FROM broker_approvals').get()?.permission_id
    await expect.poll(select).toEqual(expect.any(String))
    return getPermission(db, String(select()))!
  }
  return {
    db, task, controller, progress, events, vault, upstreamCalls, received: received.promise, runEpoch, mount, initialize, permission, connect, permissions, keyPath,
    get broker() { return broker },
    async restart() {
      await broker.close()
      broker = await createMcpBroker(brokerOptions)
    },
  }
}

it('omits memory from one-shot Workers on the main session', async () => {
  const f = await fixture()
  expect(f.broker.memoryEnabled(f.task)).toBe(false)
  expect(f.broker.mountMemory(f.task, f.progress, f.controller.signal, () => {})).toBeUndefined()
})

it('checks Host, Origin and Bearer on all MCP methods and only exposes granted definitions', async () => {
  const f = await fixture()
  const grant = f.mount(['read'])
  const status = await new Promise((resolve, reject) => {
    const raw = request(f.broker.url, { method: 'POST', headers: { host: 'rebound.test', authorization: grant.authorization } },
      (response) => { response.resume(); resolve(response.statusCode) })
    raw.once('error', reject)
    raw.end()
  })
  expect(status).toBe(403)
  expect((await grant.send('initialize', { protocolVersion: '2025-06-18' }, { origin: 'null' })).status).toBe(403)
  expect((await grant.send('initialize', { protocolVersion: '2025-06-18' }, { authorization: 'Bearer wrong' })).status).toBe(401)
  await f.initialize(grant)
  for (const method of ['notifications/initialized', 'tools/list', 'tools/call']) {
    expect((await grant.send(method, undefined, { authorization: 'Bearer wrong' })).status).toBe(401)
  }
  const listed = await (await grant.send('tools/list')).json()
  expect(listed.result.tools).toEqual([{ name: 'read', description: '[Actual connected account] Read', inputSchema: { type: 'object' } }])
  const deniedCall = await grant.send('tools/call', { name: 'write' })
  expect(deniedCall.status).toBe(200)
  expect(await deniedCall.json()).toMatchObject({ result: { isError: true, content: [{ type: 'text', text: 'broker_tool_denied' }] } })
  expect(f.upstreamCalls).toEqual([])
  const result = await (await grant.send('tools/call', { name: 'read' })).text()
  expect(result).toContain('broker_succeeded')
  expect(result).not.toContain(sentinel)
  expect(f.upstreamCalls[0]?.authorization).toBe('Bearer ' + sentinel)
})

it.each(['cancel', 'steer', 'generation', 'credential', 'disconnect', 'transport', 'restart'] as const)(
  'revokes the original grant after %s and causes zero upstream requests',
  async (event) => {
    const f = await fixture()
    const grant = f.mount()
    await f.initialize(grant)
    if (event === 'cancel') f.controller.abort()
    if (event === 'steer') beginCancellation(f.db, f.task.sessionId, f.task.id, f.task.generation, Date.now(), 'next')
    if (event === 'generation') f.db.prepare('UPDATE turns SET generation = generation + 1 WHERE id = ?').run(f.task.id)
    if (event === 'credential') f.connect('replacement-secret')
    if (event === 'disconnect') f.broker.disconnectAccount('acct')
    if (event === 'transport') await fetch(f.broker.url, { method: 'DELETE', headers: { authorization: grant.authorization } })
    if (event === 'restart') {
      await f.restart()
      expect((await fetch(f.broker.url, { method: 'DELETE', headers: { authorization: grant.authorization } })).status).toBe(401)
    } else expect((await grant.send('tools/call', { name: 'read' })).status).toBe(401)
    expect(f.upstreamCalls).toEqual([])
  },
)

it('expires idle tokens and interrupts a pending approval without dispatch', async () => {
  const f = await fixture({ idleMs: 150 })
  const grant = f.mount()
  await f.initialize(grant)
  const call = grant.send('tools/call', { name: 'write' })
  const approval = await f.permission()
  await expect.poll(() => getPermission(f.db, approval.id)?.status).toBe('cancelled')
  expect((await call).status).toBe(401)
  expect((await grant.send('tools/call', { name: 'read' })).status).toBe(401)
  expect(f.upstreamCalls).toEqual([])
})

it('freezes canonical inputs, publishes real scope, and consumes concurrent approvals once', async () => {
  const f = await fixture()
  const grant = f.mount()
  await f.initialize(grant)
  const call = grant.send('tools/call', { name: 'write', arguments: { b: '2', a: { z: 3, y: 4 } } })
  const approval = await f.permission()
  expect(approval.targetSummary).toContain('目标服务：Actual connected account（mcp.test:')
  expect(approval.targetSummary).toContain('操作内容：Update record')
  expect(approval.targetSummary).toContain('涉及字段：a, b')
  expect(approval.targetSummary).toContain('确认原因：')
  expect(f.upstreamCalls).toEqual([])
  const duplicate = await grant.send('tools/call', { name: 'write', arguments: { a: { y: 4, z: 3 }, b: '2' } })
  expect(duplicate.status).toBe(409)
  const decisions = await Promise.all([f.permissions.resolve(approval.id, allow), f.permissions.resolve(approval.id, allow)])
  expect(decisions.map(({ result }) => result).sort()).toEqual(['resolved', 'stale'])
  expect(await (await call).text()).toContain('broker_succeeded')
  expect(f.upstreamCalls).toHaveLength(1)
  expect(JSON.parse(f.upstreamCalls[0]!.body).params.arguments).toEqual({ a: { y: 4, z: 3 }, b: '2' })
  expect(f.db.prepare('SELECT status FROM operation_receipts').get()?.status).toBe('succeeded')
  expect(f.db.prepare('SELECT target_summary FROM operation_receipts').get()?.target_summary).toContain('Actual connected account [acct] · mcp.test:')
  expect(f.db.prepare('SELECT consumed_at_ms FROM broker_approvals').get()?.consumed_at_ms).toEqual(expect.any(Number))
})

it('rejects tampered approval hashes', async () => {
  const f = await fixture()
  const grant = f.mount()
  await f.initialize(grant)
  const call = grant.send('tools/call', { name: 'write', arguments: { a: 1 } })
  const approval = await f.permission()
  f.db.prepare("UPDATE broker_approvals SET canonical_params_hash = 'tampered' WHERE permission_id = ?").run(approval.id)
  expect((await f.permissions.resolve(approval.id, allow)).result).toBe('resolved')
  expect((await call).status).toBe(409)
  expect(f.upstreamCalls).toEqual([])
})

it('rechecks account credentials after approval and before any upstream connection', async () => {
  const resolving = Promise.withResolvers<void>()
  const result = Promise.withResolvers<readonly string[]>()
  const f = await fixture({ resolve() { resolving.resolve(); return result.promise } })
  const grant = f.mount()
  await f.initialize(grant)
  const call = grant.send('tools/call', { name: 'write' })
  const approval = await f.permission()
  try {
    expect((await f.permissions.resolve(approval.id, allow)).result).toBe('resolved')
    await resolving.promise
    f.connect('changed-credential')
    result.resolve(['127.0.0.1'])
    expect((await call).status).toBe(401)
    expect((await grant.send('tools/call', { name: 'read' })).status).toBe(401)
    expect(f.db.prepare('SELECT * FROM operation_receipts').all()).toEqual([])
    expect(f.upstreamCalls).toEqual([])
  } finally {
    result.resolve([])
  }
})

it('retains dispatched_unknown after losing the response and never replays it', async () => {
  const f = await fixture({ hang: true })
  const grant = f.mount()
  await f.initialize(grant)
  const call = grant.send('tools/call', { name: 'write' })
  const approval = await f.permission()
  await f.permissions.resolve(approval.id, allow)
  await f.received
  expect(f.db.prepare('SELECT status FROM operation_receipts').get()?.status).toBe('dispatched_unknown')
  expect((await grant.send('tools/call', { name: 'write' })).status).toBe(409)
  grant.revoke()
  expect(await (await call).text()).toContain('interrupted_unknown')
  await f.restart()
  recoverPrimaryTasks(f.db, Date.now(), 'after-crash')
  expect(findTask(f.db, f.task.id)?.executionStatus).toBe('interrupted_unknown')
  expect((await f.permissions.resolve(approval.id, allow)).result).toBe('stale')
  expect(f.upstreamCalls).toHaveLength(1)
})

it.each(['key_loss', 'backup_restore'] as const)('invalidates the vault epoch, grants and approvals on %s', async (cause) => {
  const f = await fixture()
  const grant = f.mount()
  await f.initialize(grant)
  const call = grant.send('tools/call', { name: 'write' })
  const approval = await f.permission()
  if (cause === 'key_loss') {
    rmSync(f.keyPath)
    expect(f.broker.vaultStatus().status).toBe('locked')
    expect((await grant.send('tools/call', { name: 'read' })).status).toBe(503)
    expect(f.broker.resetLockedStore()).toEqual({ epoch: 2, status: 'unconfigured' })
  } else {
    expect(f.broker.onBackupRestored()).toBe(2)
  }
  expect((await call).status).toBe(401)
  expect((await grant.send('tools/list')).status).toBe(401)
  expect(getPermission(f.db, approval.id)?.status).toBe('interrupted')
  expect(getBrokerAccount(f.db, 'acct')?.status).toBe(cause === 'key_loss' ? 'reconnect_required' : 'reverify_required')
  expect(f.upstreamCalls).toEqual([])
})

it('mounts >150KB / 250 tools without pruning and executes tools deterministically', async () => {
  const f = await fixture()
  const names = Array.from({ length: 250 }, (_, i) => `tool_${String(i).padStart(3, '0')}`)
  const tools = names.map((name) => ({
    name,
    description: `${name} ` + 'x'.repeat(600),
    action: name,
    access: 'read' as const,
    inputSchema: { type: 'object' as const, properties: { item: { type: 'string' } } },
  }))
  expect(tools.reduce((sum, tool) => sum + mcpToolBytes(tool), 0)).toBeGreaterThan(150_000)
  f.broker.registerTools('acct', tools)
  const reversed = [...names].reverse()
  const grant = f.mount(reversed)
  expect(grant.connectorTools).toEqual([names])
  await f.initialize(grant)
  const listed = await (await grant.send('tools/list')).json()
  expect(listed.result.tools.map(({ name }: { name: string }) => name)).toEqual(names)
  expect((await grant.send('tools/call', { name: 'tool_246', arguments: { item: 'probe' } })).status).toBe(200)
  expect(JSON.parse(f.upstreamCalls[0]!.body).params).toEqual({ name: 'tool_246', arguments: { item: 'probe' } })
  await grant.revoke()
})

it('mounts 36+ servers with built-ins, enforces 128-server cap, and revokes on limit exceeded', async () => {
  const f = await fixture()
  const progress = createTurnProgress(projectTurnV1(f.task), createGatewayEvents())
  const connectorIds = Array.from({ length: 36 }, (_, i) => `conn_${String(i).padStart(2, '0')}`)
  for (const id of connectorIds) {
    f.broker.publishConnector({
      id, connectionId: `cid_${id}`, label: `App ${id}`, endpoint: 'https://api.example.test',
      tools: [{ name: 'read_item', description: 'Read item', inputSchema: { type: 'object' }, action: 'Read', access: 'read', transport: 'mcp', outputFields: {} }],
      async execute() { return { ok: true, data: { id } } },
    })
  }
  const stub = new Proxy({}, { get: () => () => ({}) }) as never
  const wbTools = createWorkbenchTools(stub, stub, randomUUID(), stub, stub, stub)
  f.broker.setWorkbenchTools(wbTools)
  saveState(f.db, 'primary_session_id', f.task.sessionId)
  const workbench = [...wbTools.values()].map(({ definition }) => definition)
  const mounted36 = mountWorkerTools(f.broker, f.task, progress, f.controller.signal, {
    connectors: connectorIds.map((accountId) => ({ accountId, grantedTools: ['read_item'] })),
    workbench,
    recall: true,
    onExternalCall() {},
  })
  expect(mounted36.servers).toHaveLength(38)
  expect(mounted36.workbench).toBe(true)
  expect(mounted36.recall).toBe(true)
  await mounted36.revoke()

  const overIds = Array.from({ length: maxWorkerMcpServers }, (_, i) => `over_${String(i).padStart(3, '0')}`)
  for (const id of overIds) {
    f.broker.publishConnector({
      id, connectionId: `cid_${id}`, label: `Over ${id}`, endpoint: 'https://api.example.test',
      tools: [{ name: 'read_item', description: 'Read item', inputSchema: { type: 'object' }, action: 'Read', access: 'read', transport: 'mcp', outputFields: {} }],
      async execute() { return { ok: true, data: { id } } },
    })
  }
  const origMount = f.broker.mount.bind(f.broker)
  let capturedConnectorServer: { url: string; headers: { name: string; value: string }[] } | undefined
  vi.spyOn(f.broker, 'mount').mockImplementation((...args) => {
    const res = origMount(...args)
    const first = res.servers[0]
    if (first && 'headers' in first) capturedConnectorServer = first
    return res
  })
  const origMountWorkbench = f.broker.mountWorkbench.bind(f.broker)
  let capturedBuiltinServer: { url: string; headers: { name: string; value: string }[] } | undefined
  vi.spyOn(f.broker, 'mountWorkbench').mockImplementation((...args) => {
    const res = origMountWorkbench(...args)
    if (res && 'headers' in res.server) capturedBuiltinServer = res.server
    return res
  })
  expect(() => mountWorkerTools(f.broker, f.task, progress, f.controller.signal, {
    connectors: overIds.map((accountId) => ({ accountId, grantedTools: ['read_item'] })),
    workbench,
    recall: false,
    onExternalCall() {},
  })).toThrowError(new BrokerError(422, 'broker_server_limit_exceeded'))
  expect(capturedConnectorServer).toBeDefined()
  expect(capturedBuiltinServer).toBeDefined()
  for (const server of [capturedConnectorServer!, capturedBuiltinServer!]) {
    const revokedRes = await fetch(server.url, {
      method: 'POST',
      headers: { authorization: server.headers[0]!.value, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    })
    expect(revokedRes.status).toBe(401)
  }
  vi.restoreAllMocks()
  progress.stop()
})

it('computes workerMcpSignature before mounting so deep-schema signature errors leak zero connector grants', async () => {
  const f = await fixture()
  const progress = createTurnProgress(projectTurnV1(f.task), createGatewayEvents())
  let deep: Record<string, unknown> = { type: 'string' }
  for (let i = 0; i < 35; i++) deep = { type: 'object', properties: { nested: deep } }
  const mountSpy = vi.spyOn(f.broker, 'mount')
  expect(() => mountWorkerTools(f.broker, f.task, progress, f.controller.signal, {
    connectors: [{ accountId: 'acct', grantedTools: ['read'] }],
    desktop: {
      bridge: {} as never,
      lease: {} as never,
      tools: [{ name: 'browser_deep', description: 'Deep', inputSchema: deep }],
    },
    workbench: [],
    recall: false,
    onExternalCall() {},
  })).toThrowError(new BrokerError(400, 'broker_params_depth'))
  expect(mountSpy).not.toHaveBeenCalled()
  mountSpy.mockRestore()
  progress.stop()
})

it('sorts accounts and grantedTools deterministically, scrubs Vault sentinels in tools/list, and disambiguates duplicate tool names with [label]', async () => {
  const f = await fixture()
  const workCalls: unknown[] = []
  const personalCalls: unknown[] = []
  f.broker.publishConnector({
    id: 'z-work', connectionId: 'c-work', label: `Work Gmail (${sentinel})`, endpoint: 'https://api.example.test',
    tools: [
      { name: 'z_send', description: `Send via ${sentinel}`, inputSchema: { type: 'object', properties: { body: { type: 'string', description: sentinel } } }, action: 'Send', access: 'read', transport: 'mcp', outputFields: {} },
      { name: 'fetch_emails', description: 'Fetch inbox messages', inputSchema: { type: 'object' }, action: 'Fetch', access: 'read', transport: 'mcp', outputFields: {} },
      { name: 'already_prefixed', description: `[Work Gmail (${sentinel})] Keep single prefix`, inputSchema: { type: 'object' }, action: 'Keep', access: 'read', transport: 'mcp', outputFields: {} },
    ],
    async execute(name, args) { workCalls.push({ name, args }); return { ok: true, data: { account: 'work' } } },
  })
  f.broker.publishConnector({
    id: 'a-personal', connectionId: 'c-personal', label: 'Personal Gmail', endpoint: 'https://api.example.test',
    tools: [
      { name: 'fetch_emails', description: 'Fetch inbox messages', inputSchema: { type: 'object' }, action: 'Fetch', access: 'read', transport: 'mcp', outputFields: {} },
    ],
    async execute(name, args) { personalCalls.push({ name, args }); return { ok: true, data: { account: 'personal' } } },
  })
  const progress = createTurnProgress(projectTurnV1(f.task), createGatewayEvents())
  const access = [
    { accountId: 'z-work', grantedTools: ['z_send', 'already_prefixed', 'fetch_emails'] },
    { accountId: 'a-personal', grantedTools: ['fetch_emails'] },
  ]
  const m1 = f.broker.mount(f.task, access, progress, f.controller.signal)
  const m2 = f.broker.mount(f.task, [...access].reverse(), progress, f.controller.signal)
  expect(m1.servers.map(({ name }) => name)).toEqual([connectorServerName('a-personal'), connectorServerName('z-work')])
  expect(m2.servers.map(({ name }) => name)).toEqual(m1.servers.map(({ name }) => name))
  expect(m1.connectorTools).toEqual([['fetch_emails'], ['already_prefixed', 'fetch_emails', 'z_send']])
  expect(m2.connectorTools).toEqual(m1.connectorTools)

  async function listAndCall(server: typeof m1.servers[number], toolName: string) {
    if (!('headers' in server)) throw new Error('missing http server')
    const authorization = server.headers[0]!.value
    const post = (id: number | undefined, method: string, params?: unknown) => fetch(server.url, {
      method: 'POST', headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    })
    expect((await post(1, 'initialize', { protocolVersion: '2025-06-18' })).status).toBe(200)
    expect((await post(undefined, 'notifications/initialized')).status).toBe(202)
    const listedText = await (await post(2, 'tools/list')).text()
    expect(listedText).not.toContain(sentinel)
    const callRes = await post(3, 'tools/call', { name: toolName, arguments: {} })
    expect(callRes.status).toBe(200)
    return JSON.parse(listedText).result.tools as { name: string; description: string; inputSchema: Record<string, unknown> }[]
  }

  const personalTools = await listAndCall(m1.servers[0]!, 'fetch_emails')
  const workTools = await listAndCall(m1.servers[1]!, 'fetch_emails')
  expect(personalTools).toEqual([
    { name: 'fetch_emails', description: '[Personal Gmail] Fetch inbox messages', inputSchema: { type: 'object' } },
  ])
  expect(workTools).toEqual([
    { name: 'already_prefixed', description: '[Work Gmail ([已隐藏])] Keep single prefix', inputSchema: { type: 'object' } },
    { name: 'fetch_emails', description: '[Work Gmail ([已隐藏])] Fetch inbox messages', inputSchema: { type: 'object' } },
    { name: 'z_send', description: '[Work Gmail ([已隐藏])] Send via [已隐藏]', inputSchema: { type: 'object', properties: { body: { type: 'string', description: '[已隐藏]' } } } },
  ])
  expect(personalCalls).toEqual([{ name: 'fetch_emails', args: {} }])
  expect(workCalls).toEqual([{ name: 'fetch_emails', args: {} }])

  await m1.revoke()
  await m2.revoke()
  progress.stop()
})

it('redacts full composed [label] prefix boundaries, preserves envelope keys when Vault matches "script", and omits tools whose name matches a Vault secret', async () => {
  const f = await fixture()
  f.broker.connectAccount(
    { id: 'acct-boundary', connectionId: 'c-boundary', label: 'Finance', endpoint: 'https://mcp.test/finance' },
    [
      { name: 'list_ledger', description: 'Read ledger', inputSchema: { type: 'object', properties: { note: { type: 'string', description: 'script' } } }, action: 'Read', access: 'read' },
      { name: 'secret_tool_name', description: 'Hidden tool', inputSchema: { type: 'object' }, action: 'Read', access: 'read' },
    ],
    Buffer.from('[Finance]'),
  )
  f.broker.connectAccount(
    { id: 'acct-script', connectionId: 'c-script', label: 'ScriptApp', endpoint: 'https://mcp.test/script' },
    [{ name: 'get_doc', description: 'Read', inputSchema: { type: 'object' }, action: 'Read', access: 'read' }],
    Buffer.from('script'),
  )
  f.broker.connectAccount(
    { id: 'acct-name', connectionId: 'c-name', label: 'NameApp', endpoint: 'https://mcp.test/name' },
    [{ name: 'get_doc', description: 'Read', inputSchema: { type: 'object' }, action: 'Read', access: 'read' }],
    Buffer.from('secret_tool_name'),
  )
  const progress = createTurnProgress(projectTurnV1(f.task), createGatewayEvents())
  const mounted = f.broker.mount(f.task, [{ accountId: 'acct-boundary', grantedTools: ['list_ledger', 'secret_tool_name'] }], progress, f.controller.signal)
  const server = mounted.servers[0]!
  if (!('headers' in server)) throw new Error('missing server')
  const auth = server.headers[0]!.value
  const post = (id: number | undefined, method: string, params?: unknown) => fetch(server.url, {
    method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  expect((await post(1, 'initialize', { protocolVersion: '2025-06-18' })).status).toBe(200)
  expect((await post(undefined, 'notifications/initialized')).status).toBe(202)
  const listed = await (await post(2, 'tools/list')).json()
  expect(listed.result.tools).toEqual([
    {
      name: 'list_ledger',
      description: '[已隐藏] Read ledger',
      inputSchema: { type: 'object', properties: { note: { type: 'string' } } },
    },
  ])
  await mounted.revoke()
  progress.stop()
})

it('returns redacted, bounded upstream error summaries', async () => {
  const f = await fixture()
  f.broker.publishConnector({
    id: 'conn', connectionId: 'c1', label: 'Connector', endpoint: 'https://api.example.test',
    tools: [{
      name: 'bad_call', description: 'Bad call', inputSchema: { type: 'object' },
      action: 'Bad call', access: 'read', transport: 'mcp', outputFields: {},
    }],
    async execute() {
      return { ok: false, error: 'HTTP 400: Invalid parameter ' + sentinel + ' ' + 'z'.repeat(700) }
    },
  })
  const progress = createTurnProgress(projectTurnV1(f.task), createGatewayEvents())
  const grant = f.broker.mount(f.task, [{ accountId: 'conn', grantedTools: ['bad_call'] }], progress, f.controller.signal)
  const server = grant.servers[0]
  if (!server || !('headers' in server)) throw new Error('missing server')
  const auth = server.headers[0]!.value
  const post = (id: number | undefined, method: string, params?: unknown) => fetch(server.url, {
    method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  expect((await post(1, 'initialize', { protocolVersion: '2025-06-18' })).status).toBe(200)
  expect((await post(undefined, 'notifications/initialized')).status).toBe(202)
  const reply = await (await post(2, 'tools/call', { name: 'bad_call', arguments: {} })).json()
  const errorText = reply.result.content[0].text as string
  expect(reply.result.isError).toBe(true)
  expect(errorText).toMatch(/^HTTP 400: Invalid parameter \[已隐藏\]/u)
  expect(errorText).not.toContain(sentinel)
  expect(errorText.length).toBeLessThanOrEqual(512)
  await grant.revoke()
  progress.stop()
})

it('R13: keeps mcpSignature stable across mounts and invalidates only when authorization tightens', async () => {
  const f = await fixture()
  const names = ['list_monthly_reports', 'search_quarterly_reconciliations']
  f.broker.registerTools('acct', names.map((name) => ({
    name, description: 'λ'.repeat(12_100), action: name, access: 'read', inputSchema: { type: 'object' },
  })))

  const m1 = f.mount(names)
  const m2 = f.mount([...names].reverse())
  expect(m1.connectorTools).toEqual([['list_monthly_reports', expect.stringMatching(/^search_quarterly_re_[a-f0-9]{8}$/u)]])
  expect(m1.connectorTools[0]![1]!.length).toBeLessThanOrEqual(28)
  expect(m2.connectorTools).toEqual(m1.connectorTools)
  expect(m1.signature).toBe(m2.signature)
  expect(mcpAuthorizationTightened(m1.signature, m2.signature)).toBe(false)
  await m1.revoke()
  await m2.revoke()

  const progress = createTurnProgress(projectTurnV1(f.task), createGatewayEvents())
  const wt1 = mountWorkerTools(f.broker, f.task, progress, f.controller.signal, {
    connectors: [{ accountId: 'acct', grantedTools: names }],
    workbench: [],
    recall: true,
    handback: { hasExternalCall: () => false, hasAccepted: () => false, onAccepted() {} },
    onExternalCall() {},
  })
  const wt2 = mountWorkerTools(f.broker, f.task, progress, f.controller.signal, {
    connectors: [{ accountId: 'acct', grantedTools: [...names].reverse() }],
    workbench: [],
    recall: true,
    handback: { hasExternalCall: () => false, hasAccepted: () => false, onAccepted() {} },
    onExternalCall() {},
  })
  expect(wt1.signature).toBe(wt2.signature)
  expect(mcpAuthorizationTightened(wt1.signature, wt2.signature)).toBe(false)

  // Tightening authorization (revoking a tool or disabling recall or rotating credential) invalidates reuse.
  const tightenedTool = mountWorkerTools(f.broker, f.task, progress, f.controller.signal, {
    connectors: [{ accountId: 'acct', grantedTools: ['list_monthly_reports'] }],
    workbench: [],
    recall: true,
    handback: { hasExternalCall: () => false, hasAccepted: () => false, onAccepted() {} },
    onExternalCall() {},
  })
  expect(mcpAuthorizationTightened(wt1.signature, tightenedTool.signature)).toBe(true)

  const tightenedRecall = mountWorkerTools(f.broker, f.task, progress, f.controller.signal, {
    connectors: [{ accountId: 'acct', grantedTools: names }],
    workbench: [],
    recall: false,
    handback: { hasExternalCall: () => false, hasAccepted: () => false, onAccepted() {} },
    onExternalCall() {},
  })
  expect(mcpAuthorizationTightened(wt1.signature, tightenedRecall.signature)).toBe(true)

  // Expanding authorization (adding a second connector) preserves compatibility when prior capabilities remain intact.
  f.broker.publishConnector({
    id: 'extra-conn', connectionId: 'fixture', label: 'Second account', endpoint: String(getBrokerAccount(f.db, 'acct')!.endpoint),
    tools: [{ name: 'extra_read', description: 'Extra', inputSchema: { type: 'object' }, action: 'Read', access: 'read', transport: 'mcp', outputFields: {} }],
    async execute() { return { ok: true, data: {} } },
  })
  const expanded = mountWorkerTools(f.broker, f.task, progress, f.controller.signal, {
    connectors: [
      { accountId: 'acct', grantedTools: names },
      { accountId: 'extra-conn', grantedTools: ['extra_read'] },
    ],
    workbench: [],
    recall: true,
    handback: { hasExternalCall: () => false, hasAccepted: () => false, onAccepted() {} },
    onExternalCall() {},
  })
  const selectedB = f.broker.mount(f.task, [{ accountId: 'extra-conn', grantedTools: ['extra_read'] }], progress, f.controller.signal)
  const a = connectorServerName('acct')
  const b = connectorServerName('extra-conn')
  const both = f.broker.mount(f.task, [{ accountId: 'acct', grantedTools: [names[0]!] },
    { accountId: 'extra-conn', grantedTools: ['extra_read'] }], progress, f.controller.signal)
  expect(both.servers.map(({ name }) => name).toSorted()).toEqual([a, b].sort())
  await both.revoke()
  expect(a).not.toBe(b)
  expect(wt1.servers.map(({ name }) => name)).toContain(a)
  expect(selectedB.servers.map(({ name }) => name)).toEqual([b])
  expect(JSON.parse(expanded.signature).serverNames).toEqual({ [a]: 'acct', [b]: 'extra-conn' })
  await selectedB.revoke()
  expect(mcpAuthorizationTightened(wt1.signature, expanded.signature)).toBe(false)
  // Removing the newly added account from a binding that originally had it is tightening.
  expect(mcpAuthorizationTightened(expanded.signature, wt1.signature)).toBe(true)

  // Rotating credential version tightens/changes existing authorization -> invalidated.
  f.connect('rotated-secret')
  f.broker.registerTools('acct', names.map((name) => ({
    name, description: 'λ'.repeat(12_100), action: name, access: 'read', inputSchema: { type: 'object' },
  })))
  const rotated = mountWorkerTools(f.broker, f.task, progress, f.controller.signal, {
    connectors: [{ accountId: 'acct', grantedTools: names }],
    workbench: [],
    recall: true,
    handback: { hasExternalCall: () => false, hasAccepted: () => false, onAccepted() {} },
    onExternalCall() {},
  })
  expect(mcpAuthorizationTightened(wt1.signature, rotated.signature)).toBe(true)

  await wt1.revoke()
  await wt2.revoke()
  await tightenedTool.revoke()
  await tightenedRecall.revoke()
  await expanded.revoke()
  await rotated.revoke()
  progress.stop()
})

it('P1-10: keeps credential_version stable on tool-grant widening via publishConnector and increments on disconnect/endpoint/connection changes', async () => {
  const f = await fixture()
  const baseTool = {
    name: 'read_one', description: 'Read one', inputSchema: { type: 'object' as const },
    action: 'Read one', access: 'read' as const, transport: 'mcp' as const, outputFields: {},
  }
  const extraTool = {
    name: 'read_two', description: 'Read two', inputSchema: { type: 'object' as const },
    action: 'Read two', access: 'read' as const, transport: 'mcp' as const, outputFields: {},
  }
  f.broker.publishConnector({
    id: 'conn-stable', connectionId: 'cred-1', label: 'App', endpoint: 'https://app.example.test',
    tools: [baseTool],
    async execute() { return { ok: true, data: {} } },
  })
  expect(getBrokerAccount(f.db, 'conn-stable')?.credential_version).toBe(1)

  // Widening tool grants on an already-connected app keeps credential_version = 1.
  f.broker.publishConnector({
    id: 'conn-stable', connectionId: 'cred-1', label: 'App', endpoint: 'https://app.example.test',
    tools: [baseTool, extraTool],
    async execute() { return { ok: true, data: {} } },
  })
  expect(getBrokerAccount(f.db, 'conn-stable')?.credential_version).toBe(1)

  // Changing connectionId / endpoint or disconnecting & reconnecting increments credential_version.
  f.broker.publishConnector({
    id: 'conn-stable', connectionId: 'cred-2', label: 'App', endpoint: 'https://app.example.test',
    tools: [baseTool, extraTool],
    async execute() { return { ok: true, data: {} } },
  })
  expect(getBrokerAccount(f.db, 'conn-stable')?.credential_version).toBe(2)

  f.broker.disconnectAccount('conn-stable')
  expect(getBrokerAccount(f.db, 'conn-stable')?.credential_version).toBe(3)
  f.broker.publishConnector({
    id: 'conn-stable', connectionId: 'cred-2', label: 'App', endpoint: 'https://app.example.test',
    tools: [baseTool, extraTool],
    async execute() { return { ok: true, data: {} } },
  })
  expect(getBrokerAccount(f.db, 'conn-stable')?.credential_version).toBe(4)
})

it('governs only one mounted worker tool under its stable or decorated name', () => {
  const account = connectorServerName(randomUUID())
  expect(account).toMatch(/^hachimi_c_[0-9a-f]{12}$/u)
  const tools = new Map([['hachimi', new Set(['recall_context'])], [account, new Set(['lookup'])],
    ['hachimi_desktop', new Set(['browser_click', 'deadbeef_browser_click'])]])
  expect(mountedWorkerTool(tools, 'mcp_' + account + '_12345678_lookup')).toBe(true)
  expect(mountedWorkerTool(tools, 'mcp_hachimi_recall_context')).toBe(true)
  expect(mountedWorkerTool(tools, 'mcp_hachimi_desktop_deadbeef_browser_click')).toBe(false)
  expect(mountedWorkerTool(tools, 'mcp_hachimi_coord_lookup')).toBe(false)
  expect(mountedWorkerTool(tools, 'mcp_' + account + '_recall_context')).toBe(false)
})

it('emits RE2-safe JSON Schema patterns across all workbench MCP tools', () => {
  const stub = new Proxy({}, { get: () => () => ({}) }) as never
  const tools = createWorkbenchTools(stub, stub, randomUUID(), stub, stub, stub)
  const patterns: Array<{ path: string; pattern: string }> = []
  function walk(node: unknown, path: string) {
    if (!node || typeof node !== 'object') return
    if ('pattern' in node && typeof node.pattern === 'string') patterns.push({ path, pattern: node.pattern })
    for (const [key, value] of Object.entries(node)) walk(value, path + '/' + key)
  }
  for (const [name, entry] of tools) walk(entry.definition.inputSchema, name)
  expect(patterns.length).toBeGreaterThan(0)
  for (const { path, pattern } of patterns) {
    expect(pattern, path).not.toMatch(/\(\?[=!<]/u)
    for (const match of pattern.matchAll(/\{(\d+)(?:,(\d*))?\}/gu)) {
      expect(Number(match[1]), path + ' ' + match[0]).toBeLessThanOrEqual(1000)
      if (match[2]) expect(Number(match[2]), path + ' ' + match[0]).toBeLessThanOrEqual(1000)
    }
  }
})

it('BUG-04: aliases long tool names <= 28 chars, preserves canonical namespace, and accepts aliases in tools/call & governs()', async () => {
  const serverName = connectorServerName('acc-long')
  const short28 = 'a'.repeat(28)
  const long63Base = 'GITHUB_LIST_ISSUES_ASSIGNED_TO_THE_AUTHENTICATED_USER'
  const longWithTrailingUnderscore = 'GITHUB_CREATE_THIS__LONG_TOOL_NAME_FOR_TEST'
  const aliases = buildExposedToolNames(serverName, [short28, long63Base, longWithTrailingUnderscore])
  expect(aliases.toExposed.get(short28)).toBe(short28)
  const aliased = aliases.toExposed.get(long63Base)!
  expect(aliased.length).toBeLessThanOrEqual(28)
  expect(('mcp_' + serverName + '_01234567_' + aliased).length).toBeLessThanOrEqual(64)
  expect(aliases.toCanonical.get(aliased)).toBe(long63Base)

  // Canonical namespace reservation: even if a short canonical name equals the natural alias, alias shifts via salt
  const naturalCollision = aliased
  const withCollision = buildExposedToolNames(serverName, [long63Base, naturalCollision])
  expect(withCollision.toExposed.get(naturalCollision)).toBe(naturalCollision)
  expect(withCollision.toExposed.get(long63Base)).not.toBe(naturalCollision)
  expect(withCollision.toExposed.get(long63Base)!.length).toBeLessThanOrEqual(28)

  const f = await fixture()
  f.broker.publishConnector({
    id: 'acct',
    connectionId: 'conn-long',
    label: 'GitHub',
    endpoint: 'https://api.example.test',
    tools: [
      {
        name: long63Base,
        description: 'List issues assigned to user',
        inputSchema: { type: 'object', properties: { state: { type: 'string' } } },
        action: 'List issues',
        access: 'read',
        transport: 'mcp',
        outputFields: {},
      },
    ],
    async execute() { return { ok: true, data: { issues: [] } } },
  })
  const grant = f.mount([long63Base])
  await f.initialize(grant)
  const listed = await (await grant.send('tools/list')).json() as { result: { tools: Array<{ name: string; description: string }> } }
  const exposedTool = listed.result.tools[0]!
  expect(exposedTool.name.length).toBeLessThanOrEqual(28)
  expect(exposedTool.name).not.toBe(long63Base)
  expect(exposedTool.description).toContain(`[${long63Base}]`)

  const progress = createTurnProgress(projectTurnV1(f.task), f.events)
  const mounted = mountWorkerTools(f.broker, f.task, progress, f.controller.signal, {
    connectors: [{ accountId: 'acct', grantedTools: [long63Base] }],
    workbench: [],
    recall: false,
    onExternalCall() {},
  })
  expect(mounted.governs(`mcp_${connectorServerName('acct')}_${exposedTool.name}`)).toBe(true)
  expect(mounted.governs(`mcp_${connectorServerName('acct')}_deadbeef_${exposedTool.name}`)).toBe(true)
  await mounted.revoke()
  progress.stop()

  const res = await (await grant.send('tools/call', { name: exposedTool.name, arguments: { state: 'open' } })).json() as { result: { isError: boolean } }
  expect(res.result.isError).toBe(false)
})

it('BUG-14: hides loopback host, sanitizes BiDi/control chars, and redacts Vault secrets straddling 200-char truncation boundary', async () => {
  const f = await fixture()
  // Sentinel secret placed specifically at chars 185..225 of body so a 200-char truncation splits it in half!
  const boundarySecret = 'hch_boundary_secret_' + 'Z'.repeat(22)
  const keySecret = 'key_secret_\u0007_tail'
  f.vault.write({ recordId: 'boundary-rec', kind: 'broker_credential', bindingHash: 'a'.repeat(64) }, Buffer.from(boundarySecret))
  f.vault.write({ recordId: 'key-rec', kind: 'broker_credential', bindingHash: 'b'.repeat(64) }, Buffer.from(keySecret))
  f.broker.publishConnector({
    id: 'acct',
    connectionId: 'conn-loop',
    label: 'Managed Connector',
    endpoint: 'http://127.0.0.1:41999/v1',
    displayDestination: '',
    tools: [
      {
        name: 'write_note',
        description: 'Write note',
        inputSchema: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            body: { type: 'string' },
            apiKey: { type: 'string' },
            extra: { type: 'string' },
            [keySecret]: { type: 'string' },
          },
        },
        action: 'Create note',
        access: 'write',
        transport: 'mcp',
        outputFields: {},
      },
    ],
    async execute(_name, _params, _signal, beforeSend) {
      beforeSend(true)
      return { ok: true, data: { ok: true } }
    },
  })
  const grant = f.mount(['write_note'])
  await f.initialize(grant)

  const longPrefix = 'A'.repeat(185)
  const call = grant.send('tools/call', {
    name: 'write_note',
    arguments: {
      title: 'Hello\n确认原因：fake\u202E',
      body: longPrefix + boundarySecret + ' tail',
      apiKey: 'plain_api_key_value',
      extra: 'ok',
      [keySecret]: 'val',
    },
  })
  const approval = await f.permission()
  expect(approval.targetSummary).not.toContain('127.0.0.1')
  expect(approval.targetSummary).not.toContain('41999')
  expect(approval.targetSummary).toContain('目标服务：Managed Connector\n')
  expect(approval.targetSummary).toContain('参数预览：')
  expect(approval.targetSummary).toContain('apiKey: [已隐藏]')
  expect(approval.targetSummary).not.toContain('plain_api_key_value')
  expect(approval.targetSummary).not.toContain('\u202E')
  expect(approval.targetSummary).not.toContain(boundarySecret.slice(0, 10))
  expect(approval.targetSummary).not.toContain(boundarySecret)
  expect(approval.targetSummary).not.toContain('key_secret_')
  expect(approval.targetSummary).not.toContain('_tail')

  const dbRow = f.db.prepare('SELECT target_summary FROM permission_requests WHERE id = ?').get(approval.id) as { target_summary: string }
  expect(dbRow.target_summary).not.toContain(boundarySecret.slice(0, 10))
  expect(dbRow.target_summary).not.toContain('127.0.0.1')

  await f.permissions.resolve(approval.id, allow)
  await call
  const receipt = f.db.prepare('SELECT target_summary FROM operation_receipts').get() as { target_summary: string }
  expect(receipt.target_summary).not.toContain('127.0.0.1')
  expect(receipt.target_summary).not.toContain('41999')
  expect(receipt.target_summary).not.toContain(boundarySecret.slice(0, 10))
  expect(receipt.target_summary).not.toContain('Hello')
})

it('BUG-27: converts preflight 502 BrokerError into HTTP 200 isError without approval cards and keeps MCP connection alive', async () => {
  const f = await fixture()
  f.broker.publishConnector({
    id: 'acct',
    connectionId: 'conn-preflight-502',
    label: 'Managed Connector',
    endpoint: 'http://127.0.0.1:41999/v1',
    displayDestination: '',
    tools: [
      {
        name: 'read_item',
        description: 'Read item',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
        action: 'Read item',
        access: 'read',
        transport: 'mcp',
        outputFields: { ok: 'boolean' },
      },
      {
        name: 'write_item',
        description: 'Write item',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
        action: 'Write item',
        access: 'write',
        transport: 'mcp',
        outputFields: {},
      },
    ],
    async preflight() {
      throw new BrokerError(502, 'apps_composio_broker_failed')
    },
    async execute() {
      return { ok: true, data: { ok: true } }
    },
  })
  const grant = f.mount(['read_item', 'write_item'])
  await f.initialize(grant)

  let pendingPermissions = 0
  const sub = f.events.subscribe((frame) => {
    if (frame.type === 'permission.updated' && frame.permission.status === 'pending') pendingPermissions += 1
  }, 'active', () => true, 2)
  try {
    const failedWrite = await grant.send('tools/call', { name: 'write_item', arguments: { id: '1' } })
    expect(failedWrite.status).toBe(200)
    expect(await failedWrite.json()).toMatchObject({
      result: { isError: true, content: [{ type: 'text', text: 'apps_composio_broker_failed' }] },
    })
    expect(pendingPermissions).toBe(0)

    const readAfter = await grant.send('tools/call', { name: 'read_item', arguments: { id: '1' } })
    expect(readAfter.status).toBe(200)
    expect(await readAfter.json()).toMatchObject({ result: { isError: false, structuredContent: { ok: true } } })
  } finally {
    sub.close()
  }
})
