import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { vaultEntrySchema, vaultTemplateSchema } from '@hachimi/protocol'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { serveTls } from '../../../apps/server/tests/support/tls.ts'
import { runIsolatedCommand } from '../src/isolated-process.ts'
import { appsGateway } from './support/apps-gateway.ts'
import { answerApns, localApns } from './support/apns.ts'
import { workbenchFixture } from './support/workbench.ts'

const canary = 'phase3a-isolated-api-secret-canary'
const projected = '{"data.id":"record-r7","data.display":"[已隐藏]"}'
const allow = { outcome: 'selected', optionId: 'allow_once' }
const wait = { timeout: 10_000 }
const source = (name: string) => fileURLToPath(new URL('../../../deploy/' + name, import.meta.url))

let output: string
let upstream: Awaited<ReturnType<typeof serveTls>>
let fixture: Awaited<ReturnType<typeof workbenchFixture>>
let apns: Awaited<ReturnType<typeof localApns>>
let calls: { host?: string; method?: string; path?: string; key?: string | string[]; body: string }[]

beforeEach(async () => {
  output = ''
  calls = []
  apns = await localApns((_request, stream) => answerApns(stream, 200))
  fixture = await workbenchFixture(apns.url)
  upstream = await serveTls(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) if (Buffer.isBuffer(chunk)) chunks.push(chunk)
    calls.push({ host: request.headers.host, method: request.method, path: request.url,
      key: request.headers['x-api-key'], body: Buffer.concat(chunks).toString('utf8') })
    response.writeHead(200, { 'content-type': 'application/json', 'x-private': canary })
    response.end(JSON.stringify({ data: { id: 'record-r7', display: canary, profile: { nested: canary } }, private: canary }))
  })
})

afterEach(async () => {
  await fixture.close()
  await upstream.close()
  await apns.close()
})

function call(args: object, expected: string, capture = false) {
  return { type: 'mcp_call', server: 'hachimi', name: 'vault_op_update_record', arguments: args, expect: expected, capture }
}

async function pending() {
  const get = async () => (await fixture.bootstrap()).pendingPermissions[0]
  await expect.poll(get, wait).toBeDefined()
  return (await get())!
}

async function complete(router: string) {
  await expect.poll(async () => (await fixture.workerFor(router)).executionStatus, wait).toBe('completed')
}

async function rpcFromWire(wirePath: string) {
  const wire = await readFile(wirePath, 'utf8')
  const records: { method?: string; params?: { mcpServers?: { name: string; url: string; headers: { name: string; value: string }[] }[] } }[] =
    wire.trim().split('\n').map((record) => JSON.parse(JSON.parse(record).line))
  const server = records.filter(({ method }) => method === 'session/new').flatMap(({ params }) => params?.mcpServers ?? []).findLast(({ name }) => name === 'hachimi')!
  const headers = Object.fromEntries(server.headers.map(({ name, value }) => [name, value]))
  return (url = server.url) => fetch(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), signal: AbortSignal.timeout(5000),
  })
}

it('runs a fixed authenticated HTTPS operation through Dot approval, projects output, and restores an earlier pair safely', async () => {
  const { root, database } = fixture.isolation
  const options = await appsGateway(root, upstream.url)
  const brokerUrlFile = join(root, 'broker-url')
  const startOptions = { ...options, serverArgs: [...options.serverArgs!, brokerUrlFile], onOutput: (chunk: string) => { output += chunk } }
  const args = { id: 'r7', notify: false, count: 3 }
  const invalid = [
    ...['../admin', '%2f', '?x=1', '#frag'].map((id) => call({ ...args, id }, 'HTTP 400')),
    call({ ...args, origin: 'https://other.test:9443' }, 'HTTP 400'),
    call({ ...args, port: 9443 }, 'HTTP 400'),
  ]
  await fixture.start({ steps: [], variants: [
    { channel: 'worker', startsWith: 'invalid', steps: invalid },
    { channel: 'worker', startsWith: 'approved', steps: [call(args, projected, true)] },
    { channel: 'worker', startsWith: 'pending', steps: [call(args, 'HTTP 401')] },
    { channel: 'worker', startsWith: 'restored', steps: [call(args, 'mcp_tool_unavailable')] },
  ] }, startOptions)

  const entryResponse = await fixture.api('vault/entries', 'POST', { kind: 'api_credential', label: 'Integration API', secret: canary })
  expect(entryResponse.status).toBe(201)
  const entry = vaultEntrySchema.parse(await entryResponse.json())
  const input = {
    credentialId: entry.id, name: 'update_record', label: 'Update record', description: 'Update one pinned record',
    origin: upstream.url, method: 'PATCH', pathTemplate: '/records/{id}', authPlacement: 'custom_header', authHeaderName: 'X-API-Key',
    paramSpecs: [
      { name: 'id', in: 'path', type: 'string', required: true },
      { name: 'notify', in: 'query', type: 'boolean', required: true },
      { name: 'count', in: 'body', type: 'number', required: true },
    ],
    outputFields: ['data.id', 'data.display', 'data.profile'],
  }
  const created = await fixture.api('vault/templates', 'POST', input)
  expect(created.status).toBe(201)
  const template = vaultTemplateSchema.parse(await created.json())
  expect(template.granted).toBe(false)
  const templatePath = 'vault/templates/' + template.id
  expect((await fixture.api(templatePath + '/grant', 'PATCH', { granted: true })).status).toBe(200)

  const v1 = await fixture.socket(1, 'background')
  const v2 = await fixture.socket(2, 'background')
  expect((await fixture.api('push-tokens', 'POST', { token: 'vault-scenario-device' })).status).toBe(204)
  const { turn: rejected } = await fixture.send('invalid', 'invalid vault parameters')
  await complete(rejected.id)
  expect(calls).toEqual([])
  expect((await fixture.bootstrap()).pendingPermissions).toEqual([])

  const { turn: accepted } = await fixture.send('approved', 'approved vault operation')
  const card = await pending()
  expect(card.targetSummary).toContain('Integration API')
  expect(card.targetSummary).toContain('PATCH /records/r7')
  expect(card.targetSummary).toContain(upstream.url)
  expect(card.targetSummary).not.toMatch(/SHA-256|凭据 v/u)
  expect(calls).toHaveLength(0)
  await expect.poll(() => v2.frames.some((event) => event.type === 'permission.updated' && event.permission.id === card.id), wait).toBe(true)
  await expect.poll(() => apns.requests.some(({ payload }) => JSON.stringify(payload).includes(card.id)), wait).toBe(true)
  const approval = 'permissions/' + card.id + '/resolve'
  expect((await Promise.all([fixture.api(approval, 'POST', allow), fixture.api(approval, 'POST', allow)]))
    .map(({ status }) => status).sort()).toEqual([200, 409])
  await complete(accepted.id)
  expect(calls).toEqual([{ host: 'mcp.test:' + upstream.port, method: 'PATCH', path: '/records/r7?notify=false',
    key: canary, body: '{"count":3}' }])
  const report = (await fixture.bootstrap()).tailMessages.flatMap(({ attachments }) => attachments)
    .find(({ name }) => name === 'vault_op_update_record.txt')
  expect(report).toBeDefined()
  const reportResponse = await fetch(fixture.url() + report!.url, { headers: fixture.headers })
  expect(reportResponse.status).toBe(200)
  const reportText = await reportResponse.text()
  expect(reportText).toBe(projected)
  await expect.poll(() => JSON.stringify(apns.requests), wait).toContain('"kind":"done"')

  const sqliteDir = join(root, 'sqlite-backup')
  const vaultDir = join(root, 'vault-backup')
  const wirePath = join(root, 'agy-acp-wire.jsonl')
  const ciphertext = join(root, 'vault.enc')
  const backup = await (async () => {
    await fixture.send('pending', 'pending vault operation before backup')
    const waiting = await pending()
    const restoreApproval = 'permissions/' + waiting.id + '/resolve'
    const oldGrant = await rpcFromWire(wirePath)
    expect((await oldGrant()).status).toBe(200)
    const result = await runIsolatedCommand('bash', [source('backup-vault.sh'), database, sqliteDir, vaultDir])
    expect(result, result.errors).toMatchObject({ exitCode: 0 })
    using db = openDatabase(database)
    expect(db.prepare('SELECT status FROM operation_receipts').all()).toEqual([{ status: 'succeeded' }])
    const wal = await readFile(database + '-wal')
    expect(wal.byteLength).toBeGreaterThan(0)
    await fixture.stop()
    return { manifest: result.output, wal, restoreApproval, oldGrant, permissionId: waiting.id }
  })()
  const restore = await runIsolatedCommand('bash', [source('restore-paired-backup.sh'), backup.manifest, sqliteDir, database])
  expect(restore, restore.errors).toMatchObject({ exitCode: 0 })
  await fixture.start(undefined, startOptions)
  expect((await backup.oldGrant(await readFile(brokerUrlFile, 'utf8'))).status).toBe(401)
  expect(await (await fixture.api('vault/status')).json()).toMatchObject({ epoch: 2, status: 'ready' })
  expect(await (await fixture.api('vault/templates')).json()).toMatchObject({ templates: [{ id: template.id, granted: false }] })
  expect((await fixture.bootstrap()).pendingPermissions).toEqual([])
  expect((await fixture.api(backup.restoreApproval, 'POST', allow)).status).toBe(409)
  const { turn: afterRestore } = await fixture.send('restored', 'restored vault operation without reauthorization')
  await complete(afterRestore.id)
  expect(calls).toHaveLength(1)
  using db = openDatabase(database)
  expect(db.prepare('SELECT status FROM permission_requests WHERE id = ?').get(backup.permissionId)).toEqual({ status: 'interrupted' })
  expect(db.prepare('SELECT status FROM broker_accounts WHERE id = ?').get('vault_' + entry.id)).toEqual({ status: 'reverify_required' })
  const encryption = JSON.parse(await readFile(backup.manifest, 'utf8'))
  const wire = await readFile(wirePath)
  const rawStderr = await readFile(wirePath + '.stderr')
  expect(wire.toString()).toContain('agent_message_chunk')
  expect(rawStderr.toString()).toContain(projected)
  expect(v1.rawFrames.length).toBeGreaterThan(0)
  expect(v2.rawFrames.length).toBeGreaterThan(0)
  await fixture.stop()
  const stderr = await readFile(join(root, 'agy-stderr.log'))
  const surfaces = {
    acp: [wire], sqliteWal: [await readFile(database), backup.wal], websocket: [JSON.stringify([v1.rawFrames, v2.rawFrames])],
    apns: [JSON.stringify(apns.requests)], reports: [reportText],
    backups: [await readFile(join(sqliteDir, encryption.sqlite.name)), await readFile(join(vaultDir, encryption.ciphertext.name)), await readFile(backup.manifest)],
    stderr: [rawStderr, stderr, output], ciphertext: [await readFile(ciphertext)],
  }
  for (const [surface, artifacts] of Object.entries(surfaces)) {
    for (const artifact of artifacts) expect(Buffer.from(artifact).includes(canary), surface).toBe(false)
  }
}, 35_000)

it('executes the granted GET directly and waits for exactly one confirmation before POST', async () => {
  const options = await appsGateway(fixture.isolation.root, upstream.url)
  const invoke = (name: string) => ({ type: 'mcp_call', server: 'hachimi', name: 'vault_op_' + name, expect: projected })
  await fixture.start({ steps: [], variants: [
    { channel: 'worker', startsWith: 'read vault', steps: [invoke('read_record')] },
    { channel: 'worker', startsWith: 'write vault', steps: [invoke('create_record')] },
  ] }, options)
  const entry = vaultEntrySchema.parse(await (await fixture.api('vault/entries', 'POST',
    { kind: 'api_credential', label: 'Integration API', secret: canary })).json())
  for (const [method, name] of [['GET', 'read_record'], ['POST', 'create_record']]) {
    const response = await fixture.api('vault/templates', 'POST', {
      credentialId: entry.id, name, method, label: name, description: name, origin: upstream.url, pathTemplate: '/records',
      authPlacement: 'custom_header', authHeaderName: 'x-api-key', outputFields: ['data.id', 'data.display'], paramSpecs: [],
    })
    expect(response.status).toBe(201)
    const { id } = vaultTemplateSchema.parse(await response.json())
    expect((await fixture.api('vault/templates/' + id + '/grant', 'PATCH', { granted: true })).status).toBe(200)
  }
  using db = openDatabase(fixture.isolation.database)
  const read = await fixture.send('get-vault', 'read vault operation')
  await complete(read.turn.id)
  expect(calls).toMatchObject([{ method: 'GET', path: '/records', key: canary, body: '' }])
  expect(db.prepare('SELECT count(*) AS total FROM permission_requests').get()).toEqual({ total: 0 })
  expect((await fixture.bootstrap()).pendingPermissions).toEqual([])
  const write = await fixture.send('post-vault', 'write vault operation')
  const approval = await pending()
  expect(approval.targetSummary).toContain('POST /records')
  expect((await fixture.bootstrap()).pendingPermissions).toHaveLength(1)
  expect(calls).toHaveLength(1)
  expect((await fixture.api('permissions/' + approval.id + '/resolve', 'POST', allow)).status).toBe(200)
  await complete(write.turn.id)
  expect(calls).toMatchObject([{ method: 'GET' }, { method: 'POST', path: '/records', key: canary, body: '' }])
  expect(db.prepare('SELECT count(*) AS total FROM permission_requests').get()).toEqual({ total: 1 })
}, 25_000)
