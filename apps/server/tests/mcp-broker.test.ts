import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mcpToolBytes, projectTurnV1 } from '@hachimi/protocol'
import type { McpToolDefinition, PermissionDecision } from '@hachimi/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { browserTools } from '../../../tools/hachimi-ctl/tests/support/playwright-mcp.ts'
import { getBrokerAccount } from '../src/db/broker.ts'
import { openDatabase } from '../src/db/database.ts'
import { getPermission } from '../src/db/permissions.ts'
import { findTask } from '../src/db/primary-tasks.ts'
import { createSession } from '../src/db/sessions.ts'
import { beginCancellation, recoverPrimaryTasks } from '../src/db/steering.ts'
import { beginTurnWithUserMessage } from '../src/db/turns.ts'
import { createOutboundHttp } from '../src/security/outbound-http.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createBrokerGrants } from '../src/services/broker-grants.ts'
import { createConnectorDiscovery, discoveryDefinitions, discoveryServerName } from '../src/services/broker-discovery.ts'
import { createMcpBroker, selectWithDiscovery } from '../src/services/mcp-broker.ts'
import { createWorkbenchTools } from '../src/services/workbench-tools.ts'
import { selectBrokerTools, selectToolsWithHydrogen } from '../src/services/broker-tool-budget.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createTurnProgress } from '../src/services/turn-progress.ts'
import { connectorServerName, mcpAuthorizationTightened } from '../src/services/broker-tools.ts'
import { mountedWorkerTool, mountWorkerTools } from '../src/services/worker-tools.ts'
import { serveTls, tlsFixture } from './support/tls.ts'

const allow: PermissionDecision = { outcome: 'selected', optionId: 'allow_once' }
const sentinel = 'broker-upstream-sentinel'
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function fixture(options: { idleMs?: number; budget?: number; hang?: boolean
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
  const brokerOptions = { db, runEpoch, events, permissions, vault, idleMs: options.idleMs, toolBudget: options.budget,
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
  function mount(selected = ['read', 'write'], extraServers: readonly (readonly McpToolDefinition[])[] = [], message = '', serverName = connectorServerName('acct')) {
    const mounted = broker.mount(task, [{ accountId: 'acct', grantedTools: selected }], progress, controller.signal, extraServers, undefined, message)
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
    db, task, controller, progress, upstreamCalls, received: received.promise, runEpoch, mount, initialize, permission, connect, permissions, keyPath,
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
  expect(listed.result.tools).toEqual([{ name: 'read', description: 'Read', inputSchema: { type: 'object' } }])
  expect((await grant.send('tools/call', { name: 'write' })).status).toBe(403)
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

it('mounts only the best matching definition and uses recency to break ties on later turns', async () => {
  const f = await fixture()
  const names = ['list_monthly_reports', 'search_quarterly_reconciliations']
  f.broker.registerTools('acct', names.map((name) => ({
    name, description: 'λ'.repeat(12_100), action: name, access: 'read', inputSchema: { type: 'object' },
  })))
  const relevant = f.mount(names, [], 'Search quarterly reconciliations')
  expect(relevant.connectorTools.at(-1)).toEqual([names[1]])
  expect(relevant.budget.bytes).toBeLessThanOrEqual(48_000)
  await f.initialize(relevant)
  const list = await relevant.send('tools/list')
  expect(await list.json()).toMatchObject({ result: { tools: [{ name: names[1] }] } })
  expect((await relevant.send('tools/call', { name: names[0] })).status).toBe(403)
  expect((await relevant.send('tools/call', { name: names[1] })).status).toBe(200)
  expect(f.upstreamCalls).toHaveLength(1)
  expect(f.mount(names).connectorTools.at(-1)).toEqual([names[1]])
  expect(f.mount(names, [], 'List monthly reports').connectorTools.at(-1)).toEqual([names[0]])
})

it('discovers a fully omitted schema and enforces scoped grants and approvals through the discovery server', async () => {
  const f = await fixture()
  const name = 'update_' + randomBytes(8).toString('hex')
  const description = 'λ'.repeat(24_100)
  const inputSchema = { type: 'object' as const, properties: { item: { type: 'string', description: sentinel } }, required: ['item'] }
  f.broker.registerTools('acct', [
    { name, description, inputSchema, action: 'Update record', access: 'write' },
    { name: 'not_granted', description: 'Not granted', inputSchema, action: 'Update record', access: 'write' },
  ])
  const grant = f.mount([name], [], '', discoveryServerName)
  expect(grant.connectorTools).toEqual([discoveryDefinitions.map(({ name }) => name)])
  expect(grant.budget.bytes).toBeLessThanOrEqual(48_000)
  await f.initialize(grant)
  async function send(name: string, args: Record<string, unknown>) {
    return grant.send('tools/call', { name, arguments: args })
  }
  const catalog = await send('list_connector_tools', { query: name })
  expect(await catalog.json()).toMatchObject({ result: { structuredContent: { tools: [{ tool_name: name, account_id: 'acct', access: 'write' }] } } })
  const full = await send('get_connector_tool', { account_id: 'acct', tool_name: name })
  const fullText = await full.text()
  expect(fullText).not.toContain(sentinel)
  expect(JSON.parse(fullText)).toMatchObject({ result: { structuredContent: { description,
    inputSchema: { properties: { item: { type: 'string', description: '[已隐藏]' } }, required: ['item'] } },
  } })
  const ungranted = { account_id: 'acct', tool_name: 'not_granted' }
  expect((await send('get_connector_tool', ungranted)).status).toBe(403)
  expect((await send('call_connector_tool', ungranted)).status).toBe(403)
  const target = { account_id: 'acct', tool_name: name, arguments: { item: 'dynamic item' } }
  const pending = send('call_connector_tool', target)
  const approval = await f.permission()
  expect(f.upstreamCalls).toEqual([])
  expect((await f.permissions.resolve(approval.id, allow)).result).toBe('resolved')
  expect((await pending).status).toBe(200)
  expect(f.upstreamCalls.map(({ body }) => JSON.parse(body).params)).toEqual([{ name, arguments: { item: 'dynamic item' } }])
  expect((await send('call_connector_tool', target)).status).toBe(409)
  const interrupted = send('call_connector_tool', { ...target, arguments: { item: 'interrupted' } })
  await expect.poll(() => f.db.prepare('SELECT count(*) as n FROM broker_approvals').get()?.n).toBe(2)
  f.broker.disconnectAccount('acct')
  expect((await interrupted).status).toBe(401)
  expect((await send('get_connector_tool', { account_id: 'acct', tool_name: name })).status).toBe(403)
  expect((await send('call_connector_tool', target)).status).toBe(403)
  expect(f.upstreamCalls).toHaveLength(1)
  await grant.revoke()
  expect((await grant.send('tools/list')).status).toBe(401)
})

it('pages through the entire authorized discovery catalog beyond the initial selector sample', async () => {
  const f = await fixture()
  const names = Array.from({ length: 208 }, () => 'list_' + randomBytes(8).toString('hex'))
  f.broker.registerTools('acct', names.map((name) => ({
    name, description: 'Read ' + 'λ'.repeat(150), access: 'read', action: 'Read record', inputSchema: { type: 'object' },
  })))
  const grant = f.mount(names, [], '', discoveryServerName)
  await f.initialize(grant)
  const actual: string[] = []
  const readPage = async (args: Record<string, unknown>) => {
    const response = await grant.send('tools/call', { name: 'list_connector_tools', arguments: args })
    expect(response.status).toBe(200)
    const body: { result: { structuredContent: { tools: { tool_name: string }[]; next_cursor?: number } } } = await response.json()
    return body.result.structuredContent
  }
  for (let cursor = 0, pageCount = 0; pageCount < 9; pageCount++) {
    const page = await readPage({ cursor })
    expect(page.tools).toHaveLength(Math.min(25, names.length - actual.length))
    actual.push(...page.tools.map(({ tool_name }) => tool_name))
    if (page.next_cursor === undefined) break
    expect(page.next_cursor).toBeGreaterThan(cursor)
    cursor = page.next_cursor
  }
  expect(actual).toEqual(names)
  const last = names.at(-1)
  expect(await readPage({ query: last })).toMatchObject({ tools: [{ tool_name: last }] })
  expect(f.upstreamCalls).toEqual([])
})

it.each(['complete', 'partial', 'slots', 'direct'] as const)('keeps workbench and desktop ahead of discovery (%s)', (mode) => {
  const inputSchema = { type: 'object' as const }
  const workbench = { name: 'read_public_url', description: 'Read ' + 'x'.repeat(400), inputSchema }
  const desktop = { name: 'browser_snapshot', description: 'Inspect ' + 'y'.repeat(400), inputSchema }
  const extras = [[workbench], [desktop]]
  const extraBytes = mcpToolBytes(workbench) + mcpToolBytes(desktop)
  const discoveryBytes = discoveryDefinitions.reduce((sum, tool) => sum + mcpToolBytes(tool), 0)
  const read = { name: 'read', description: 'Read', inputSchema }
  const limit = extraBytes + (mode === 'partial' ? mcpToolBytes(discoveryDefinitions[0]!) : discoveryBytes + mcpToolBytes(read))
  const groups = [{ account: { id: 'acct', label: 'Account' }, tools: mode === 'direct' ? [read] : [
    read, { name: 'large', description: 'z'.repeat(limit), inputSchema },
  ] }]
  const reserved = mode === 'slots' ? 30 : 0
  const select = vi.fn((extras: readonly (readonly McpToolDefinition[])[]) => selectBrokerTools(groups, extras, '', limit, () => 0, undefined, reserved))
  const mount = selectWithDiscovery(extras, reserved, select)
  expect(select).toHaveBeenCalledTimes(mode === 'direct' ? 1 : 2)
  expect(mount.extraTools).toEqual([new Set([workbench.name]), new Set([desktop.name])])
  expect(mount.discovery).toBe(mode === 'complete')
  expect(mount.selected).toEqual(mode === 'slots' ? new Map() : new Map([['acct', new Set(['read'])]]))
  expect(mount.omittedCount).toBe(mode === 'direct' ? 0 : mode === 'slots' ? 2 : 1)
  expect(mount.omittedToolkits).toEqual(mode === 'direct' ? [] : ['Account'])
  expect(mount.budget).toEqual({ limit, bytes: extraBytes + (mode === 'slots' ? 0 : mcpToolBytes(read))
    + (mode === 'complete' ? discoveryBytes : 0) })
})

it('keeps the discovery cursor stable across revoked grants and omits a revoked trailing page', async () => {
  using db = openDatabase(':memory:')
  const now = Date.now()
  const session = createSession(db, 'Discovery paging', now)
  const runEpoch = randomUUID()
  const { turn } = beginTurnWithUserMessage(db, { sessionId: session.id, localId: 'page', text: 'list', runEpoch, now })
  const task = findTask(db, turn!.id)!
  const progress = createTurnProgress(projectTurnV1(task), createGatewayEvents())
  cleanups.push(progress.stop)
  const grants = createBrokerGrants(() => true)
  cleanups.push(() => grants.revokeAll())
  const entries: Parameters<typeof createConnectorDiscovery>[0] = []
  const accounts = [randomUUID(), randomUUID(), randomUUID()]
  for (const accountId of accounts) {
    const grantedTools = ['unrelated', ...Array.from({ length: 25 }, (_, i) => 'visible_' + i)]
    const { grant } = grants.issue({ runEpoch, turnId: task.id, executionGeneration: task.generation,
      connectionId: accountId, connectedAccountId: accountId, credentialVersion: 1, grantedTools }, task, progress, new AbortController().signal)
    for (const name of grantedTools) entries.push({ grant, accountId, accountLabel: accountId,
      tool: { name, description: 'Read', action: 'Read', access: 'read', inputSchema: { type: 'object' }, transport: 'mcp' } })
  }
  const valid = vi.fn(grants.valid)
  const dispatch = createConnectorDiscovery(entries, { valid, invoke: vi.fn(), requireVault: vi.fn(), redact: (use) => use((text) => text) })
  const list = (cursor: number) => dispatch({ method: 'tools/call', params: { name: 'list_connector_tools', arguments: { query: 'visible', cursor } },
    jsonrpc: '2.0', id: 1 })
  const expected = (accountId: string) => Array.from({ length: 25 }, (_, i) => ({ account_id: accountId, tool_name: 'visible_' + i }))
  expect(await list(0)).toMatchObject({ structuredContent: { tools: expected(accounts[0]!), next_cursor: 27 } })
  expect(valid).toHaveBeenCalledTimes(2)
  grants.revokeAll(accounts[0]!)
  grants.revokeAll(accounts[2]!)
  valid.mockClear()
  const last = await list(27)
  expect(last).toMatchObject({ structuredContent: { tools: expected(accounts[1]!) } })
  expect(last).not.toHaveProperty('structuredContent.next_cursor')
  expect(valid).toHaveBeenCalledTimes(2)
})

it('counts the desktop manifest in the same budget as connector grants', async () => {
  const [navigate, snapshot] = browserTools
  const desktopBytes = mcpToolBytes(navigate!)
  const connectorBytes = mcpToolBytes({ name: 'read', description: 'Read', inputSchema: { type: 'object' } })
  const limit = desktopBytes + connectorBytes
  const f = await fixture({ budget: limit })
  expect(f.mount(['read'], [[navigate!]]).budget).toEqual({ bytes: limit, limit })
  const trimmed = f.mount(['read'], [[navigate!, snapshot!]])
  expect(trimmed.budget.bytes).toBeLessThanOrEqual(limit)
  expect(trimmed.extraTools).toEqual([new Set([navigate!.name])])
  expect(trimmed.connectorTools).toEqual([['read']])
  const partial = f.mount(['read', 'write'], [[navigate!]])
  expect(partial).toMatchObject({ discovery: false, omittedCount: 1, omittedToolkits: ['Actual connected account'] })
  expect(partial.servers.map(({ name }) => name)).toEqual([connectorServerName('acct')])
  expect(partial.connectorTools).toEqual([['read']])
  expect(f.upstreamCalls).toEqual([])
})

it('returns redacted, bounded upstream error summaries and supports Chinese + Hydrogen tool selection', async () => {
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
  grant.revoke()
  progress.stop()

  const filler = Array.from({ length: 12 }, (_, i) => ({
    name: 'NOTION_BLOCK_FILLER_' + i, description: 'λ'.repeat(4000), inputSchema: { type: 'object' as const },
  }))
  const gmail = { name: 'GMAIL_FETCH_EMAILS', description: 'Fetch recent emails', inputSchema: { type: 'object' as const } }
  const calendar = { name: 'CALENDAR_LIST_EVENTS', description: 'List calendar events', inputSchema: { type: 'object' as const } }
  const groups = [
    { account: { id: 'notion', label: 'Notion' }, tools: filler },
    { account: { id: 'gmail', label: 'Gmail' }, tools: [gmail] },
    { account: { id: 'calendar', label: 'Google Calendar' }, tools: [calendar] },
  ]
  const heuristic = selectBrokerTools(groups, [], '帮我查一下今天的邮件和日历日程', 48_000, () => 0)
  expect(heuristic.selected.get('gmail')).toEqual(new Set(['GMAIL_FETCH_EMAILS']))
  expect(heuristic.selected.get('calendar')).toEqual(new Set(['CALENDAR_LIST_EVENTS']))
  expect(heuristic.omittedCount).toBeGreaterThan(0)
  expect(heuristic.omittedToolkits).toContain('Notion')

  const timedOut = await selectToolsWithHydrogen(groups, '查邮件', new AbortController().signal, () => new Promise(() => {}), 20)
  expect(timedOut).toBeUndefined()
  const picked = await selectToolsWithHydrogen(groups, '查邮件和日历', new AbortController().signal, async () => ['GMAIL_FETCH_EMAILS', 'CALENDAR_LIST_EVENTS'])
  expect(picked).toEqual(new Set(['GMAIL_FETCH_EMAILS', 'CALENDAR_LIST_EVENTS']))
})

it('selects from 220 tools including a novel third-party app via Hydrogen even sampling and round-robin fallback', async () => {
  const bulk = Array.from({ length: 205 }, (_, i) => ({
    name: 'BULK_CONNECTOR_OP_' + i,
    description: 'Bulk operation ' + 'x'.repeat(300),
    inputSchema: { type: 'object' as const },
  }))
  const novelTools = Array.from({ length: 15 }, (_, i) => ({
    name: i === 7 ? 'KALEIDO_SYNC_LEDGER' : 'KALEIDO_LIST_NODE_' + i,
    description: i === 7 ? 'Synchronize Kaleido ledger entries' : 'Kaleido node action ' + 'y'.repeat(300),
    inputSchema: { type: 'object' as const },
  }))
  const groups = [
    { account: { id: 'bulk', label: 'BulkSuite' }, tools: bulk },
    { account: { id: 'kaleido', label: 'KaleidoLedger' }, tools: novelTools },
  ]
  expect(bulk.length + novelTools.length).toBe(220)

  let seenCatalog: readonly { accountId: string; name: string }[] = []
  const selected = await selectToolsWithHydrogen(
    groups,
    '请用那个新接入的第三方记账应用同步一下总账流水',
    new AbortController().signal,
    async (_prompt, catalog) => {
      seenCatalog = catalog
      return ['KALEIDO_SYNC_LEDGER']
    },
  )
  expect(seenCatalog).toHaveLength(200)
  expect(seenCatalog.filter((entry) => entry.accountId === 'kaleido')).toHaveLength(15)
  expect(selected).toEqual(new Set(['KALEIDO_SYNC_LEDGER']))

  // On Hydrogen timeout fallback, round-robin + recency ensures the novel app is never starved by 205 bulk tools.
  const fallback = selectBrokerTools(
    groups, [], '请用新应用处理', 48_000,
    (accountId, name) => (accountId === 'kaleido' && name === 'KALEIDO_SYNC_LEDGER' ? 1_000 : 0),
  )
  expect(fallback.selected.get('kaleido')?.has('KALEIDO_SYNC_LEDGER')).toBe(true)
  expect((fallback.selected.get('kaleido')?.size ?? 0)).toBeGreaterThan(5)
})

it('R13: keeps mcpSignature stable across different selected tool subsets and invalidates only when authorization tightens', async () => {
  const f = await fixture()
  const names = ['list_monthly_reports', 'search_quarterly_reconciliations']
  f.broker.registerTools('acct', names.map((name) => ({
    name, description: 'λ'.repeat(12_100), action: name, access: 'read', inputSchema: { type: 'object' },
  })))

  // Different per-turn selected tool subsets with identical authorized grant produce identical signature.
  const m1 = f.mount(names, [], 'List monthly reports')
  const m2 = f.mount(names, [], 'Search quarterly reconciliations')
  expect(m1.connectorTools.at(-1)).toEqual(['list_monthly_reports'])
  expect(m2.connectorTools.at(-1)).toEqual(['search_quarterly_reconciliations'])
  expect(m1.signature).toBe(m2.signature)
  expect(mcpAuthorizationTightened(m1.signature, m2.signature)).toBe(false)
  await m1.revoke()
  await m2.revoke()

  // mountWorkerTools also produces stable signature regardless of budget selection for the same authorization.
  const progress = createTurnProgress(projectTurnV1(f.task), createGatewayEvents())
  const wt1 = mountWorkerTools(f.broker, f.task, progress, f.controller.signal, {
    connectors: [{ accountId: 'acct', grantedTools: names }],
    workbench: [],
    recall: true,
    message: 'List monthly reports',
    handback: { hasExternalCall: () => false, hasAccepted: () => false, onAccepted() {} },
    onExternalCall() {},
  })
  const wt2 = mountWorkerTools(f.broker, f.task, progress, f.controller.signal, {
    connectors: [{ accountId: 'acct', grantedTools: names }],
    workbench: [],
    recall: true,
    message: 'Search quarterly reconciliations',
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
    message: 'List monthly reports',
    handback: { hasExternalCall: () => false, hasAccepted: () => false, onAccepted() {} },
    onExternalCall() {},
  })
  expect(mcpAuthorizationTightened(wt1.signature, tightenedTool.signature)).toBe(true)

  const tightenedRecall = mountWorkerTools(f.broker, f.task, progress, f.controller.signal, {
    connectors: [{ accountId: 'acct', grantedTools: names }],
    workbench: [],
    recall: false,
    message: 'List monthly reports',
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
    message: 'List monthly reports',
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
    message: 'List monthly reports',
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
