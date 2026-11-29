import { checkLatestReopen, removeContextSchema, removeRoutineSchema } from './support/schema.ts'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectTurnV1, vaultEntrySchema, vaultTemplateCreateSchema, vaultTemplateSchema } from '@hachimi/protocol'
import type { VaultTemplateCreate } from '@hachimi/protocol'
import { afterEach, expect, it } from 'vitest'
import { openDatabase } from '../src/db/database.ts'
import { getPermission } from '../src/db/permissions.ts'
import { findTask } from '../src/db/primary-tasks.ts'
import { beginTurnWithUserMessage } from '../src/db/turns.ts'
import { createRestHandler } from '../src/http/rest.ts'
import { createGateway } from '../src/services/gateway.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { syncConnectorTools } from '../src/services/connector-tools.ts'
import { createTurnProgress } from '../src/services/turn-progress.ts'
import { serveTls, tlsFixture } from './support/tls.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { createOutboundHttp } from '../src/security/outbound-http.ts'

const password = 'unit-login-synthetic-password'
const totpSeed = 'JBSWY3DPEHPK3PXP'
const secret = 'unit-api-custody-canary'
const login = { kind: 'login', label: 'Work login', username: 'sample-user', siteOrigin: 'https://login.example.com/account', password, totpSeed }
const allow = { outcome: 'selected', optionId: 'allow_once' } as const
const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function fixture(limit?: number) {
  const directory = mkdtempSync(join(tmpdir(), 'hachimi-vault-template-'))
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  const keys = join(directory, 'keys.json')
  const key = randomBytes(32).toString('base64')
  writeFileSync(keys, JSON.stringify({ currentKeyId: 'first', keys: { first: key } }), { mode: 0o600 })
  const received: string[] = []
  const upstream = await serveTls((req, res) => {
    received.push(req.url ?? '')
    res.end(JSON.stringify({ data: { id: 'result', privateValue: secret } }))
  })
  cleanups.push(upstream.close)
  const database = join(directory, 'hachimi.sqlite')
  const gateway = await createGateway({
    path: database, token: 'vault-unit-token', vaultOpsToken: 'unit-ops-token', vaultKeysPath: keys,
    brokerToolBudget: limit, remindersEnabled: false, launch: { cwd: directory, executable: process.execPath, args: [] },
    outbound: createOutboundHttp({ resolve: async () => ['127.0.0.1'], testLoopback: { hostname: 'mcp.test', ca: tlsFixture.cert } }),
  })
  cleanups.push(() => gateway.close())
  const server = createServer(createRestHandler(gateway))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanups.push(async () => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  const { port } = server.address() as { port: number }
  const db = openDatabase(database)
  cleanups.push(() => db.close())

  function api(path: string, method = 'GET', body?: object, ops = false) {
    return fetch('http://127.0.0.1:' + port + '/api/vault/' + path, { method,
      headers: { authorization: 'Bearer ' + (ops ? 'unit-ops-token' : 'vault-unit-token'), 'content-type': 'application/json' },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(5000),
    })
  }

  async function create(operation: Partial<VaultTemplateCreate> = {}) {
    const id = vaultEntrySchema.parse(await (await api('entries', 'POST', { kind: 'api_credential', label: 'Billing', secret })).json()).id
    const template = vaultTemplateCreateSchema.parse({
      credentialId: id, name: 'get_record', label: 'Read record', description: 'Fetch one record',
      origin: upstream.url, method: 'GET', pathTemplate: '/records/{id}', authPlacement: 'bearer_header',
      paramSpecs: [{ name: 'id', in: 'path', type: 'string', required: true, maxLength: 12 }], outputFields: ['data.id'],
      ...operation,
    })
    return { id, template }
  }

  const epoch = gateway.workbench.post({ localId: 'epoch-fixture', text: 'worker fixture' }).turn!.runEpoch

  async function mount(name = 'get_record') {
    const sessionId = gateway.createSession('Broker test session').id
    const { turn } = beginTurnWithUserMessage(db, { sessionId, localId: randomUUID(), text: 'worker fixture', runEpoch: epoch, now: Date.now() })
    db.prepare("UPDATE turns SET source = 'worker' WHERE id = ?").run(turn!.id)
    const task = findTask(db, turn!.id)!
    const progress = createTurnProgress(projectTurnV1(task), createGatewayEvents())
    cleanups.push(() => progress.stop())
    const mounted = gateway.broker.mount(task, gateway.broker.connectorAccess(), progress, new AbortController().signal)
    const server = mounted.servers[0]
    if (!server || !('headers' in server)) throw new Error('missing broker HTTP connection')
    const authorization = server.headers[0]!.value
    let id = 0
    const rpc = (method: string, params?: unknown) => fetch(server.url, { method: 'POST',
      headers: { authorization, 'content-type': 'application/json' }, signal: AbortSignal.timeout(5000),
      body: JSON.stringify({ jsonrpc: '2.0', id: method.startsWith('notifications/') ? undefined : ++id, method, params }),
    })
    expect((await rpc('initialize', { protocolVersion: '2025-06-18' })).status).toBe(200)
    expect((await rpc('notifications/initialized')).status).toBe(202)
    return { call: (args: unknown) => rpc('tools/call', { name: 'vault_op_' + name, arguments: args }) }
  }

  return { api, create, database, db, directory, key, keys, received, gateway, mount }
}

it('keeps login and TOTP strictly write-only in HTTP, SQLite and WAL, even after rotation and deletion', async () => {
  const f = await fixture()
  const created = await f.api('entries', 'POST', login)
  expect(created.status).toBe(201)
  const entry = vaultEntrySchema.parse(await created.json())
  expect(entry).toMatchObject({ label: 'Work login', siteOrigin: 'https://login.example.com', hasTotp: true, version: 1 })
  expect(Object.keys(entry).sort()).toEqual(['hasTotp', 'id', 'kind', 'label', 'siteOrigin', 'updatedAtMs', 'username', 'version'])
  expect((await f.api('entries', 'POST', { ...login, totpSeed: 'invalid-0' })).status).toBe(400)
  expect((await f.api('entries', 'POST', { ...login, username: password })).status).toBe(400)
  for (const suffix of ['', '/secret', '/password', '/totp', '/code']) {
    expect((await f.api('entries/' + entry.id + suffix)).status).toBe(404)
  }
  const replacement = 'unit-rotated-password-93'
  const rotated = await f.api('entries/' + entry.id, 'PATCH', { password: replacement })
  expect(await rotated.json()).toMatchObject({ version: 2, hasTotp: true })
  const outputs = [await (await f.api('entries')).text(), await (await f.api('status')).text()]
  for (const file of [f.database, f.database + '-wal', join(f.directory, 'vault.enc')]) outputs.push(readFileSync(file).toString())
  for (const bytes of outputs) for (const marker of [password, replacement, totpSeed]) expect(bytes).not.toContain(marker)
  expect((await f.api('entries/' + entry.id, 'DELETE')).status).toBe(204)
  expect(await (await f.api('entries')).json()).toEqual({ entries: [] })
  expect(f.gateway.broker.vaultStatus().records).toHaveLength(0)
})

it('rejects invalid templates and invocation parameters before creating approval or opening an upstream request', async () => {
  const f = await fixture()
  const { template } = await f.create()
  const variants = [
    { origin: 'http://mcp.test' }, { origin: 'https://other@mcp.test' }, { origin: 'https://mcp.test:65536' },
    { origin: 'https://mcp.test:123/path' }, { origin: 'https://mcp.test?' }, { origin: 'https://mcp.test#x' },
    { origin: 'https://-bad.example' }, { origin: 'https://mcp.test%2fother.example' },
    { pathTemplate: '/../admin' }, { pathTemplate: '/%2f' }, { pathTemplate: '/bad?x=1' }, { pathTemplate: '/bad#x' },
    { outputFields: [] }, { outputFields: ['data.*'] }, { outputFields: ['headers.value'] }, { outputFields: ['body'] },
    { authPlacement: 'custom_header', authHeaderName: 'host' },
  ]
  for (const variant of variants) expect((await f.api('templates', 'POST', { ...template, ...variant })).status, JSON.stringify(variant)).toBe(400)
  const created = vaultTemplateSchema.parse(await (await f.api('templates', 'POST', template)).json())
  expect((await f.api('templates/' + created.id + '/grant', 'PATCH', { granted: true })).status).toBe(200)
  const rpc = await f.mount()
  const invalid = ['../admin', '%2f', '%2e', '?x=1', '#frag', '\\', 'contains space', 'control\u0000', 'x'.repeat(257)]
  for (const args of [...invalid.map((id) => ({ id })), { id: 'ok', origin: 'https://other:9999' }, { id: 'ok', port: 9999 }, JSON.parse('{"id":"ok","__proto__":{}}'), { id: 12 }, {}]) {
    expect((await rpc.call(args)).status, JSON.stringify(args)).toBe(400)
  }
  expect(f.db.prepare('SELECT * FROM broker_approvals').all()).toEqual([])
  expect(f.received).toEqual([])
  expect(await (await f.api('templates/' + created.id, 'PATCH', { origin: 'https://other.example:8443' })).json()).toMatchObject({ granted: false })
  expect((await rpc.call({ id: 'ok' })).status).toBe(401)
  expect(f.received).toEqual([])
})

it('revokes approval and old Broker capabilities on credential rotation, restore and key loss', async () => {
  const f = await fixture()
  const { id, template } = await f.create({ name: 'update_record', label: 'Update record', description: 'Update one record', method: 'POST' })
  const { id: operation } = vaultTemplateSchema.parse(await (await f.api('templates', 'POST', template)).json())
  const path = 'templates/' + operation + '/grant'
  await f.api(path, 'PATCH', { granted: true })
  const live = await f.mount(template.name)
  const call = live.call({ id: 'approved' })
  const approval = () => f.db.prepare('SELECT permission_id FROM broker_approvals ORDER BY rowid DESC').get()?.permission_id
  await expect.poll(approval).toEqual(expect.any(String))
  const first = String(approval())
  expect(await (await f.api('entries/' + id, 'PATCH', { secret: 'unit-new-api-credential' })).json()).toMatchObject({ version: 2 })
  expect((await call).status).toBe(401)
  expect((await live.call({ id: 'old' })).status).toBe(401)
  expect(await f.gateway.resolvePermission(first, allow)).toMatchObject({ result: 'stale' })

  const second = await f.mount(template.name)
  const pending = second.call({ id: 'restore' })
  await expect.poll(approval).not.toBe(first)
  const secondId = String(approval())
  expect(f.gateway.broker.onBackupRestored()).toBe(2)
  expect((await pending).status).toBe(401)
  expect(getPermission(f.db, secondId)?.status).toBe('interrupted')
  expect(await (await f.api('templates')).json()).toMatchObject({ templates: [{ granted: false }] })
  expect(f.received).toEqual([])

  const ciphertext = join(f.directory, 'vault.enc')
  const before = readFileSync(ciphertext)
  const next = randomBytes(32).toString('base64')
  writeFileSync(f.keys, JSON.stringify({ currentKeyId: 'next', keys: { first: f.key, next } }))
  writeFileSync(ciphertext + '.new', 'interrupted', { mode: 0o600 })
  expect((await f.api('entries')).status).toBe(200)
  expect(readFileSync(ciphertext)).toEqual(before)
  expect(await (await f.api('rotate', 'POST', undefined, true)).json()).toMatchObject({ currentKeyId: 'next', verifiedRecords: 1 })
  rmSync(f.keys)
  expect(await (await f.api('entries')).json()).toEqual({ error: 'vault_locked' })
  expect((await f.api('reset-locked', 'POST', { confirm: 'reset_locked_vault' })).status).toBe(401)
  expect(await (await f.api('reset-locked', 'POST', { confirm: 'reset_locked_vault' }, true)).json()).toEqual({ epoch: 3, status: 'unconfigured' })
  expect(f.db.prepare('SELECT * FROM vault_entries').all()).toEqual([])
  expect(f.db.prepare('SELECT * FROM vault_operation_templates').all()).toEqual([])
})

it('adds Vault tools to the same #1530 budget as Remote MCP and Composio', async () => {
  const f = await fixture(1600)
  const activeTool = (name: string) => syncConnectorTools([
    { name, description: 'λ'.repeat(290), inputSchema: { type: 'object', properties: {} } },
  ], [], (value) => value).map((tool) => ({ ...tool, granted: true }))
  f.gateway.apps.registry.register('mcp', () => [{ id: 'existing-mcp', tools: activeTool('remote_tool') }])
  f.gateway.apps.registry.register('composio', () => [{ id: 'existing-composio', tools: activeTool('composio_tool') }])
  const baseline = f.gateway.apps.registry.budget()
  expect(baseline.bytes).toBeGreaterThan(1160)
  const { template } = await f.create({ description: 'λ'.repeat(220) })
  const { id } = vaultTemplateSchema.parse(await (await f.api('templates', 'POST', template)).json())
  const denied = await f.api('templates/' + id + '/grant', 'PATCH', { granted: true })
  expect(denied.status).toBe(422)
  expect(await denied.json()).toEqual({ error: 'broker_tool_budget_exceeded' })
  expect(await (await f.api('templates')).json()).toMatchObject({ templates: [{ granted: false }], budget: baseline })
  f.gateway.apps.registry.register('mcp', () => [])
  expect((await f.api('templates/' + id + '/grant', 'PATCH', { granted: true })).status).toBe(200)
})

it('blocks startup during an incomplete paired swap and migrates existing v5 metadata losslessly', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'hachimi-vault-restore-'))
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  const database = join(directory, 'hachimi.sqlite')
  {
    using db = openDatabase(database)
    removeContextSchema(db)
    removeRoutineSchema(db)
    db.exec(`
      DROP TABLE vault_operation_templates;
      DROP TABLE vault_entries;
      DROP INDEX push_tokens_device; ALTER TABLE push_tokens DROP COLUMN device_id; DROP TABLE pairing_codes; DROP TABLE device_tokens;
      PRAGMA user_version = 5;
      INSERT INTO app_connectors VALUES ('stored-mcp', 'mcp', '{}');
      INSERT INTO kv_state VALUES ('sample', 'v5-sentinel');
    `)
  }
  const dataDir = join(directory, 'custom-data')
  const options = { path: database, dataDir, token: 'unit-restore-token', remindersEnabled: false,
    vaultKeysPath: join(directory, 'not-configured'),
    launch: { cwd: directory, executable: process.execPath, args: [] } }
  const gateway = await createGateway({ ...options, path: join(directory, 'separate.sqlite') })
  expect(gateway.vault.status().status).toBe('unconfigured')
  await gateway.close()
  const pending = join(dataDir, 'vault-restore.pending')
  writeFileSync(pending, 'e'.repeat(64), { mode: 0o600 })
  const original = readFileSync(database)
  await expect(createGateway(options)).rejects.toThrow('vault_restore_incomplete')
  expect(readFileSync(database)).toEqual(original)
  rmSync(pending)
  checkLatestReopen(database, (db) => {
    expect(db.prepare("SELECT data FROM app_connectors WHERE id = 'stored-mcp'").get()).toEqual({ data: '{}' })
    expect(db.prepare("SELECT value FROM kv_state WHERE key = 'sample'").get()).toEqual({ value: 'v5-sentinel' })
    expect(db.prepare('SELECT COUNT(*) AS count FROM vault_entries').get()).toEqual({ count: 0 })
  })
})

it('preserves ciphertext beyond a restored SQLite snapshot while collecting only journaled records', async () => {
  const f = await fixture()
  const vault = createVaultStore(f.directory, f.keys)
  const newer = vault.write({ recordId: 'newer-than-sqlite', kind: 'api_credential', bindingHash: 'e'.repeat(64) }, Buffer.from(secret))
  const orphan = vault.write({ recordId: 'interrupted-write', kind: 'api_credential', bindingHash: 'a'.repeat(64) }, Buffer.from(secret))
  f.db.prepare('INSERT INTO kv_state (key, value) VALUES (?, ?)').run('vault.cleanup.' + orphan.recordId, JSON.stringify({
    recordId: orphan.recordId, kind: orphan.kind, bindingHash: orphan.bindingHash, recordVersion: orphan.version,
  }))
  const response = await f.api('entries', 'POST', login)
  expect(response.status).toBe(201)
  expect(vault.status().records.map(({ recordId }) => recordId)).toEqual([newer.recordId, expect.any(String)])
  expect(f.db.prepare("SELECT key FROM kv_state WHERE key LIKE 'vault.cleanup.%'").all()).toEqual([])
})
