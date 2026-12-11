import { checkLatestReopen, removeContextSchema, removeRoutineSchema } from './support/schema.ts'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ambientResponseSchema, projectTurnV1, watchItemSchema } from '@hachimi/protocol'
import { getAmbientGrant } from '../src/db/ambient.ts'
import { rememberPrivateRepositories } from '../src/db/ambient-repositories.ts'
import { readAmbientRadar } from '../src/db/primary-read.ts'
import { ambientClaimLive, claimAmbientWatch, commitAmbientPage, createAmbientWatch } from '../src/db/ambient-watch.ts'
import { getAppSetting, listAppRecords, saveAppRecord } from '../src/db/apps.ts'
import { openDatabase } from '../src/db/database.ts'
import { findOauth } from '../src/db/oauth-transactions.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask } from '../src/db/primary-tasks.ts'
import { routerAmbientRevision, routerRadarPermissions } from '../src/db/router-ambient.ts'
import { createSession } from '../src/db/sessions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createOutboundHttp } from '../src/security/outbound-http.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { bindAmbientComposio } from '../src/services/ambient-composio.ts'
import { planPublicSearch } from '../src/services/ambient-query.ts'
import { syncConnectorTools } from '../src/services/connector-tools.ts'
import { ambientOnboarding } from '../src/services/ambient-onboarding.ts'
import { createApps } from '../src/services/apps.ts'
import { createAppsOauth } from '../src/services/apps-oauth.ts'
import { dispatchWorkbench } from '../src/services/broker-workbench.ts'
import { gatewayAmbient } from '../src/services/gateway-ambient.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { connectorServerName } from '../src/services/broker-tools.ts'
import { createMcpBroker } from '../src/services/mcp-broker.ts'
import { parseMcpDraft } from '../src/services/mcp-draft-parser.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { friendlyFailureReason } from '../src/services/primary-worker.ts'
import { createPublicPageReader } from '../src/services/public-page-reader.ts'
import { createTurnProgress } from '../src/services/turn-progress.ts'
import { createWorkbenchTools } from '../src/services/workbench-tools.ts'
import { appsUpstream, canary, redirectUri, sampleKey, trialRead, trialWrite } from '../../../tools/hachimi-ctl/tests/support/apps-upstream.ts'
import { tlsFixture } from './support/tls.ts'
import { composioBrokerFixture } from '../../../tools/hachimi-ctl/tests/support/composio-broker.ts'

const stubProactivity = {
  reminders: { list: () => [], create: vi.fn(), update: vi.fn(), delete: vi.fn() },
  routines: { list: () => [], create: vi.fn(), update: vi.fn(), delete: vi.fn() },
  heartbeat: { status: vi.fn(), tasks: vi.fn(), patch: vi.fn(), setTasks: vi.fn() },
} as unknown as Parameters<typeof createWorkbenchTools>[0]

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean()
})

function storage() {
  const directory = mkdtempSync(join(tmpdir(), 'hachimi-apps-'))
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  const keys = join(directory, 'keys.json')
  writeFileSync(keys, JSON.stringify({ currentKeyId: 'fixture', keys: { fixture: randomBytes(32).toString('base64') } }), { mode: 0o600 })
  const db = openDatabase(join(directory, 'hachimi.sqlite'))
  cleanups.push(() => db.close())
  return { db, vault: createVaultStore(directory, keys), directory }
}

async function fixture() {
  const { db, vault, directory } = storage()
  const upstream = await appsUpstream()
  cleanups.push(upstream.close)
  const outbound = createOutboundHttp({ resolve: async () => ['127.0.0.1'], testLoopback: { hostname: 'mcp.test', ca: tlsFixture.cert } })
  const events = createGatewayEvents()
  const lifetime = new AbortController()
  const runEpoch = randomUUID()
  const permissions = createPermissionCoordinator(db, runEpoch, events, async () => {}, lifetime.signal, 60_000, () => {})
  const broker = await createMcpBroker({ db, runEpoch, events, permissions, vault, outbound })
  cleanups.push(() => { lifetime.abort(); return broker.close() })
  return { ...createApps({ db, vault, broker, outbound }, redirectUri, upstream.url), db, upstream, broker, directory, events, permissions, lifetime, runEpoch, vault, outbound }
}

it('caches managed accounts and catalogs, revalidates stale data and rejects older reconciliation results', async () => {
  const local = await fixture()
  const remote = await composioBrokerFixture()
  cleanups.push(remote.close)
  let clock = 1_000_000
  const events = vi.spyOn(local.events, 'persistent')
  const apps = createApps({ db: local.db, vault: local.vault, broker: local.broker, outbound: local.outbound, events: local.events },
    redirectUri, local.upstream.url, remote.url, false, undefined, () => clock)
  const first = await apps.composio.catalog(' GitHub ')
  const toolkitCalls = () => remote.calls.filter((call) => call.path === '/v1/toolkits').length
  expect((await apps.composio.catalog('GitHub')).toolkits).toEqual(first.toolkits)
  expect(toolkitCalls()).toBe(1)
  await apps.composio.catalog('GitHub', true)
  expect(toolkitCalls()).toBe(2)
  const catalogGate = Promise.withResolvers<void>()
  const catalogArrived = remote.delayNextToolkits(catalogGate.promise)
  const oldCatalog = apps.composio.catalog('GitHub', true)
  await catalogArrived
  remote.hideToolkit('github')
  expect((await apps.composio.catalog('GitHub', true)).toolkits).toEqual([])
  catalogGate.resolve()
  await oldCatalog
  expect((await apps.composio.catalog('GitHub')).toolkits).toEqual([])
  const draft = apps.composio.create({ toolkit: 'github', label: 'GitHub' })
  const link = await apps.composio.connect(draft.id)
  await apps.complete(remote.callback(link.authorizeUrl).href)
  await apps.composio.refresh(true)
  const accountCalls = () => remote.calls.filter((call) => call.path === '/v1/accounts').length
  const before = accountCalls()
  await apps.composio.refresh()
  expect(accountCalls()).toBe(before)
  const sessionId = initializePrimary(local.db, 1)
  admitPrimaryMessage(local.db, sessionId, { localId: 'version-check', text: 'read github' }, {
    now: 2, runEpoch: local.runEpoch, deterministic: true, desktop: false, maxPromptBytes: 100_000,
  })
  const task = claimTask(local.db, sessionId, 'worker', local.runEpoch, 2)!
  const progress = createTurnProgress(projectTurnV1(task), local.events)
  cleanups.push(() => progress.stop())
  const mounted = local.broker.mount(task, local.broker.connectorAccess(), progress, local.lifetime.signal)
  cleanups.push(() => mounted.revoke())
  const server = mounted.servers.find(({ name }) => name === connectorServerName(draft.id))
  if (!server || !('headers' in server)) throw new Error('missing managed connector')
  let rpcId = 0
  const send = (method: string, params: object) => fetch(server.url, { method: 'POST',
    headers: { authorization: server.headers[0]!.value, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: method.startsWith('notifications/') ? undefined : ++rpcId, method, params }) })
  await send('initialize', { protocolVersion: '2025-06-18' })
  await send('notifications/initialized', {})
  remote.setVersion('20251104_00')
  const recovered = await send('tools/call', { name: 'GITHUB_GET_A_REPOSITORY', arguments: { repository: 'fixture' } })
  const recoveredJson = await recovered.json() as { result: { isError: boolean; content: Array<{ text: string }> } }
  expect(recoveredJson.result.isError).toBe(false)
  expect(JSON.parse(recoveredJson.result.content[0]!.text)).toMatchObject({ title: 'fixture repository' })
  await apps.composio.refresh()
  expect(accountCalls()).toBe(before)
  const pending = Promise.withResolvers<void>()
  remote.accounts.get('ca_managed_1')!.is_disabled = true
  const arrived = remote.delayNextAccounts(pending.promise)
  clock += 3_600_001
  const oldRefresh = apps.composio.refresh(true)
  await arrived
  remote.accounts.get('ca_managed_1')!.is_disabled = false
  await apps.composio.refresh(true)
  pending.resolve()
  await oldRefresh
  expect(apps.composio.list().accounts[0]?.status).toBe('ready')
  remote.setAccountsStatus(503)
  await expect(apps.composio.refresh(true)).rejects.toMatchObject({ code: 'apps_composio_broker_failed' })
  remote.setAccountsStatus(0)
  remote.accounts.get('ca_managed_1')!.is_disabled = true
  const eventCount = events.mock.calls.length
  clock += 3_600_001
  expect((await apps.composio.refresh()).accounts[0]?.status).toBe('ready')
  await expect.poll(() => apps.composio.list().accounts[0]?.status).toBe('reconnect_required')
  expect(events.mock.calls.length).toBeGreaterThan(eventCount)
})

it('does not alter Composio records when deleting a key or disconnecting with a locked vault', async () => {
  const apps = await fixture()
  apps.composio.setKey(sampleKey)
  const account = apps.composio.create({ toolkit: 'github', label: 'GitHub' })
  const before = listAppRecords(apps.db, 'composio')
  const keyBefore = getAppSetting(apps.db, 'composio_key_v1')
  writeFileSync(join(apps.directory, 'keys.json'), '{"invalid":true}', { mode: 0o600 })
  expect(apps.vault.status().status).toBe('locked')
  expect(() => apps.composio.deleteKey()).toThrow(/vault_locked/u)
  await expect(apps.composio.disconnect(account.id)).rejects.toThrow(/vault_locked/u)
  expect(listAppRecords(apps.db, 'composio')).toEqual(before)
  expect(getAppSetting(apps.db, 'composio_key_v1')).toEqual(keyBefore)
})

it.each([
  '{"mcpServers":{"git":{"command":"npx","args":["mcp"]}}}',
  '{"command":"uvx"}', 'npx @mcp/tool', 'uvx mcp', '{"type":"stdio","url":"https://mcp.test"}', 'stdio://mcp',
  'http://mcp.test/mcp', 'https://login:secret@mcp.test/mcp',
  '{"url":"https://mcp.test/mcp","headers":{"Authorization":"Bearer ${ENV}"}}',
  '{"url":"https://mcp.test/mcp","headers":{"Authorization":"Bearer \\u0024{ENV}"}}',
])('rejects an unsupported MCP draft %s', (text) => {
  expect(() => parseMcpDraft(text)).toThrow(/apps_mcp_/u)
})

it('stores a disabled, write-only draft and resets grants and credential binding on endpoint change', async () => {
  const { mcp, broker, upstream, directory } = await fixture()
  const draft = { text: JSON.stringify({ mcpServers: { Fixture: { url: upstream.endpoint, headers: { Authorization: 'Bearer ' + canary } } } }) }
  expect(mcp.parse(draft.text)).toEqual({ endpoint: upstream.endpoint, label: 'Fixture', enabled: false, credentialHeader: 'authorization' })
  const account = mcp.create(draft)
  expect(account).toMatchObject({ enabled: false, hasCredential: true, status: 'draft', tools: [] })
  expect(broker.connectorAccess()).toEqual([])
  expect(JSON.stringify(mcp.list())).not.toContain(canary)
  expect(readFileSync(join(directory, 'vault.enc')).includes(canary)).toBe(false)
  expect((await mcp.test(account.id)).tools.map(({ name, access, granted }) => [name, access, granted])).toEqual([
    ['read_record', 'read', true], ['write_record', 'write', true], ['error_record', 'read', true], ['redirect_record', 'read', true],
  ])
  expect(broker.connectorAccess()).toEqual([])
  expect(mcp.list().budget.bytes).toBe(0)
  expect(upstream.requests.map(({ authorization }) => authorization)).toEqual(Array(3).fill('Bearer ' + canary))
  expect(upstream.requests.map(({ session }) => session)).toEqual([undefined, 'fixture-session', 'fixture-session'])
  mcp.patch(account.id, { enabled: true })
  expect(broker.connectorAccess()).toEqual([{ accountId: account.id, grantedTools: ['read_record', 'write_record', 'error_record', 'redirect_record'] }])
  expect(mcp.list().budget.bytes).toBeGreaterThan(0)
  expect(mcp.patch(account.id, { enabled: false }).tools).toHaveLength(4)
  expect(broker.connectorAccess()).toEqual([])
  expect(mcp.list().budget.bytes).toBe(0)
  mcp.patch(account.id, { enabled: true })
  expect(broker.connectorAccess()).toEqual([{ accountId: account.id, grantedTools: ['read_record', 'write_record', 'error_record', 'redirect_record'] }])
  mcp.grant(account.id, { tools: [{ name: 'read_record', granted: false }] })
  expect(broker.connectorAccess()).toEqual([{ accountId: account.id, grantedTools: ['write_record', 'error_record', 'redirect_record'] }])
  mcp.grant(account.id, { tools: [{ name: 'read_record', granted: true }] })
  expect(broker.connectorAccess()).toEqual([{ accountId: account.id, grantedTools: ['read_record', 'write_record', 'error_record', 'redirect_record'] }])
  expect(mcp.grant(account.id, { tools: [{ name: 'write_record', granted: true, access: 'read' }] }).tools)
    .toContainEqual(expect.objectContaining({ name: 'write_record', granted: true, access: 'read' }))
  const reset = mcp.patch(account.id, { endpoint: upstream.url + '/new' })
  expect(reset).toMatchObject({ enabled: false, hasCredential: false, status: 'draft', tools: [] })
  expect(broker.connectorAccess()).toEqual([])
  expect(JSON.parse(readFileSync(join(directory, 'vault.enc'), 'utf8')).records).toEqual([])
})

it('disables changed MCP schemas and saves explicit grants above the per-turn budget', async () => {
  const { mcp, upstream, broker } = await fixture()
  const account = mcp.create({ text: upstream.endpoint })
  await mcp.test(account.id)
  mcp.patch(account.id, { enabled: true })
  expect(mcp.list().budget.bytes).toBeGreaterThan(0)
  upstream.policy.large = true
  upstream.policy.schema++
  const changed = await mcp.test(account.id)
  expect(changed.tools[0]).toMatchObject({ granted: false, schemaChanged: true })
  expect(broker.connectorAccess()).toEqual([{ accountId: account.id, grantedTools: ['write_record', 'error_record', 'redirect_record'] }])
  mcp.patch(account.id, { enabled: false })
  expect(mcp.patch(account.id, { enabled: true }).tools[0]).toMatchObject({ granted: false, schemaChanged: true })
  expect(mcp.grant(account.id, { tools: [{ name: 'read_record', granted: true }] }).tools[0])
    .toMatchObject({ granted: true, schemaChanged: false })
  expect(mcp.list().budget.bytes).toBeGreaterThan(48_000)
})

it('stores the S256 verifier only in Vault and validates exact state, issuer, resource, redirect and a five-minute atomic expiry', async () => {
  const { db, vault, directory } = storage()
  let now = 100
  const oauth = createAppsOauth(db, vault, redirectUri, () => now)
  const id = randomUUID()
  const issuer = 'https://issuer.test'
  const resource = 'https://mcp.test/mcp'
  const start = () => {
    const draft = oauth.start({ kind: 'mcp', targetId: id, issuer, resource })
    draft.save({})
    const callback = new URL(redirectUri)
    callback.search = new URLSearchParams({ state: draft.state, code: 'code', iss: issuer, resource, redirect_uri: redirectUri }).toString()
    return { draft, callback }
  }
  const { draft, callback } = start()
  const pending = Promise.withResolvers<void>()
  let verifier = ''
  let calls = 0
  const redeem = async (_entry: unknown, _callback: unknown, secret: string) => {
    calls++
    verifier = secret
    expect(createHash('sha256').update(secret).digest('base64url')).toBe(draft.challenge)
    await pending.promise
  }
  const finish = (url: URL) => oauth.complete(url.href, { mcp: (entry, query) => (secret) => redeem(entry, query, secret),
    composio: (entry, query) => (secret) => redeem(entry, query, secret) })
  expect(draft.expiresAtMs).toBe(300100)
  for (const field of ['state', 'iss', 'resource', 'redirect_uri']) {
    const wrong = new URL(callback)
    wrong.searchParams.set(field, 'https://other.test')
    await expect(finish(wrong)).rejects.toThrow('apps_oauth_callback_invalid')
  }
  await expect(finish(new URL(callback.href.replace('dot.test', 'other.test')))).rejects.toThrow('apps_oauth_callback_invalid')
  expect(calls).toBe(0)
  now = 300099
  const completion = finish(callback)
  await expect(finish(callback)).rejects.toThrow('apps_oauth_callback_invalid')
  expect(calls).toBe(1)
  expect(findOauth(db, draft.state)?.consumed_at_ms).toBe(300099)
  expect(readFileSync(join(directory, 'hachimi.sqlite-wal')).includes(verifier)).toBe(false)
  pending.resolve()
  await expect(completion).resolves.toEqual({ kind: 'mcp', targetId: id })
  const expired = start()
  now = expired.draft.expiresAtMs
  await expect(finish(expired.callback)).rejects.toThrow('apps_oauth_callback_invalid')
  expect(calls).toBe(1)
})

it('exchanges pinned MCP OAuth metadata and discards provider secrets from the API response', async () => {
  const { mcp, upstream, complete } = await fixture()
  const { id } = mcp.create({ text: upstream.endpoint })
  const start = await mcp.startOauth(id)
  const auth = new URL(start.authorizeUrl)
  expect(Object.fromEntries(auth.searchParams)).toMatchObject({
    client_id: 'fixture-client', code_challenge_method: 'S256', redirect_uri: redirectUri, resource: upstream.endpoint, state: start.state,
  })
  const callback = upstream.mcpCallback(start.authorizeUrl)
  expect(await complete(callback.href)).toEqual({ kind: 'mcp', targetId: id })
  expect(upstream.tokenRequests).toHaveLength(1)
  expect(mcp.list().servers[0]).toMatchObject({ hasCredential: true, enabled: false, status: 'draft' })
  expect(JSON.stringify(mcp.list())).not.toContain(canary)
})

it('validates the Composio project key and pins the provider account identity through disconnect', async () => {
  const { composio, upstream, complete, broker } = await fixture()
  expect(() => composio.setKey('ck_invalid')).toThrow('apps_composio_key_invalid')
  composio.setKey(sampleKey)
  expect(composio.list()).toMatchObject({ configured: true, keyLast4Hint: '89AB', catalogUnlocked: true })
  expect(JSON.stringify(composio.list())).not.toContain(sampleKey)
  const other = composio.create({ label: 'Other toolkit', toolkit: 'gmail' })
  expect(other).toMatchObject({ toolkit: 'gmail', status: 'draft' })
  await composio.connect(other.id)
  await complete(upstream.composioCallback().href)
  expect(composio.list().accounts[0]?.tools).toMatchObject([{ name: 'GMAIL_FETCH_EMAILS', access: 'read', granted: true }])
  const account = composio.create({ label: '工作 GitHub', toolkit: 'github' })
  await composio.connect(account.id)
  const callback = upstream.composioCallback()
  callback.searchParams.set('connected_account_id', 'ca_fake')
  await expect(complete(callback.href)).rejects.toThrow('apps_oauth_callback_invalid')
  await complete(upstream.composioCallback().href)
  expect(composio.list().accounts.find(({ id }) => id === account.id)).toMatchObject({ label: '工作 GitHub', connectedAccountId: 'ca_fixture_2', status: 'ready' })
  const synced = composio.list().accounts.find(({ id }) => id === account.id)!
  expect(synced.tools.map(({ name, granted }) => [name, granted])).toEqual([
    [trialRead, true], [trialWrite, false], ['GITHUB_GET_AN_ISSUE', true],
  ])
  expect(broker.connectorAccess()).toContainEqual({ accountId: account.id, grantedTools: [trialRead, 'GITHUB_GET_AN_ISSUE'] })
  await composio.disconnect(account.id)
  expect(broker.connectorAccess()).toEqual([{ accountId: other.id, grantedTools: ['GMAIL_FETCH_EMAILS'] }])
  expect(upstream.closed).toEqual(['ca_fixture_2'])
  composio.deleteKey()
  expect(composio.list()).toMatchObject({ configured: false, catalogUnlocked: false })
})

it('handshakes with legacy HTTPS SSE and refuses a cross-origin message endpoint before sending credentials', async () => {
  const { mcp, upstream } = await fixture()
  upstream.policy.legacy = true
  const account = mcp.create({ label: 'legacy', endpoint: upstream.endpoint, credential: { header: 'X-Api-Key', value: canary } })
  const tested = await mcp.test(account.id)
  expect(tested.tools).toMatchObject([{ name: 'legacy_read', access: 'read', granted: true }])
  expect(upstream.requests.map(({ path }) => path)).toEqual([
    '/mcp', '/mcp', '/legacy-rpc?session=fixture', '/legacy-rpc?session=fixture', '/legacy-rpc?session=fixture',
  ])
  expect(upstream.requests.every(({ key }) => key === canary)).toBe(true)
  upstream.policy.foreignSseEndpoint = true
  const before = upstream.requests.length
  await expect(mcp.test(account.id)).rejects.toThrow('apps_mcp_upstream_failed')
  expect(upstream.requests.slice(before).map(({ path }) => path)).toEqual(['/mcp', '/mcp'])
})

it('migrates v4 to v11 while preserving existing Vault state', () => {
  const { db, directory } = storage()
  removeContextSchema(db)
  removeRoutineSchema(db)
  db.exec('DROP INDEX push_tokens_device; ALTER TABLE push_tokens DROP COLUMN device_id; DROP TABLE pairing_codes; DROP TABLE device_tokens; DROP TABLE vault_operation_templates; DROP TABLE vault_entries; DROP TABLE oauth_transactions; DROP TABLE app_connectors; UPDATE vault_state SET epoch = 7; PRAGMA user_version = 4;')
  checkLatestReopen(join(directory, 'hachimi.sqlite'), (migrated) => {
    expect(migrated.prepare('SELECT epoch FROM vault_state').get()?.epoch).toBe(7)
    expect(migrated.prepare('SELECT COUNT(*) AS count FROM oauth_transactions').get()?.count).toBe(0)
  })
})

it.each([
  ['linear', 'LINEAR_LIST_TEAM_ISSUES', 'LINEAR_DELETE_ISSUE'],
  ['calendar', 'CALENDAR_GET_UPCOMING_EVENTS', 'CALENDAR_UPDATE_EVENT'],
  ['notion', 'NOTION_SEARCH_WORKSPACE', 'NOTION_ARCHIVE_PAGE'],
  ['gmail', 'GMAIL_FETCH_EMAILS', 'GMAIL_SEND_EMAIL'],
])('syncs unseen %s actions on OAuth and keeps grants and overrides on schema refresh', async (toolkit, read, write) => {
  const { composio, upstream, complete, db } = await fixture()
  const prefix = toolkit.toUpperCase()
  const tagged = prefix + '_KNOWLEDGE_METADATA'
  const destructive = prefix + '_VIEW_ACCOUNT_SUMMARY'
  const conflict = prefix + '_READ_AND_DELETE_RECORD'
  const extra = prefix + '_retrieveFollowupStatus_' + randomUUID()
  const sqlRun = prefix + '_BETA_RUN_SQL_QUERY'
  upstream.composioTools.set(toolkit, [
    { slug: read }, { slug: write }, { slug: tagged, tags: ['readOnlyHint'] },
    { slug: destructive, annotations: { readOnlyHint: true, destructiveHint: true } }, { slug: conflict }, { slug: extra },
    { slug: sqlRun },
  ])
  composio.setKey(sampleKey)
  const { id } = composio.create({ toolkit, label: 'Connected catalog' })
  await composio.connect(id)
  await complete(upstream.composioCallback().href)
  expect(composio.list().accounts[0]?.tools.map(({ name, access, granted }) => [name, access, granted])).toEqual([
    [read, 'read', true], [write, 'write', false], [tagged, 'read', true], [destructive, 'write', false],
    [conflict, 'write', false], [extra, 'read', true], [sqlRun, 'write', false],
  ])
  expect(listAppRecords(db, 'composio')).toMatchObject([{ tools: expect.arrayContaining([
    expect.objectContaining({ name: tagged, annotations: { readOnlyHint: true } }),
    expect.objectContaining({ name: destructive, annotations: { readOnlyHint: true, destructiveHint: true } }),
  ]) }])
  composio.grant(id, { tools: [
    { name: read, access: 'write', granted: true }, { name: write, access: 'read', granted: true },
    { name: tagged, granted: false },
  ] })
  upstream.policy.schema++
  expect((await composio.sync(id)).tools).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: read, access: 'write', granted: true, schemaChanged: true }),
    expect.objectContaining({ name: tagged, access: 'read', granted: false, schemaChanged: true }),
    expect.objectContaining({ name: write, access: 'write', granted: false, schemaChanged: true }),
    expect.objectContaining({ name: extra, access: 'read', granted: true, schemaChanged: true }),
    expect.objectContaining({ name: sqlRun, access: 'write', granted: false, schemaChanged: true }),
  ]))
})

it('parses gemini/agy/claude mcp add HTTP commands, rejects stdio/env variants, allows credentialed add_mcp_server, and formats remove_mcp_server approval cards', async () => {
  expect(parseMcpDraft('claude mcp add --transport http xpoz https://mcp.xpoz.ai/mcp --header "Authorization: Bearer tok_123"')).toEqual({
    label: 'xpoz', endpoint: 'https://mcp.xpoz.ai/mcp', enabled: false, credential: { header: 'authorization', value: 'Bearer tok_123' },
  })
  expect(parseMcpDraft("gemini mcp add -t sse -s user 'my-srv' https://mcp.test/sse -H 'X-Api-Key: secret_1'")).toEqual({
    label: 'my-srv', endpoint: 'https://mcp.test/sse', enabled: false, credential: { header: 'x-api-key', value: 'secret_1' },
  })
  expect(parseMcpDraft('agy mcp add \\\n  --transport=http \\\n  xpoz https://mcp.xpoz.ai/mcp')).toEqual({
    label: 'xpoz', endpoint: 'https://mcp.xpoz.ai/mcp', enabled: false, credential: undefined,
  })
  for (const bad of [
    'claude mcp add -t stdio git -- npx @mcp/git',
    'gemini mcp add -e TOKEN=1 xpoz https://mcp.xpoz.ai/mcp',
    'agy mcp add xpoz npx @xpoz/mcp',
    'claude mcp add --transport http xpoz https://mcp.xpoz.ai/mcp -H "Authorization: Bearer ${XPOZ_TOKEN}"',
  ]) {
    expect(() => parseMcpDraft(bad)).toThrow(/apps_mcp_/u)
  }

  const { db, vault, directory } = storage()
  const upstream = await appsUpstream()
  cleanups.push(upstream.close)
  const outbound = createOutboundHttp({ resolve: async () => ['127.0.0.1'], testLoopback: { hostname: 'mcp.test', ca: tlsFixture.cert } })
  const events = createGatewayEvents()
  const lifetime = new AbortController()
  const runEpoch = randomUUID()
  const permissions = createPermissionCoordinator(db, runEpoch, events, async () => {}, lifetime.signal, 60_000, () => {})
  const broker = await createMcpBroker({ db, runEpoch, events, permissions, vault, outbound })
  cleanups.push(() => { lifetime.abort(); return broker.close() })
  const apps = createApps({ db, vault, broker, outbound }, redirectUri, upstream.url)
  const sessionId = initializePrimary(db, 1)
  admitPrimaryMessage(db, sessionId, { localId: 'w', text: 'add xpoz' }, {
    now: 2, runEpoch, deterministic: true, desktop: false, maxPromptBytes: 100_000,
  })
  const task = claimTask(db, sessionId, 'worker', runEpoch, 2)!
  const tools = createWorkbenchTools(stubProactivity, apps, sessionId, events,
    ambientOnboarding(db, () => [], () => undefined, Date.now, '全天', () => {}, () => false, () => true), createPublicPageReader(outbound, vault, []))
  const addResult = await tools.get('add_mcp_server')!.prepare({
    text: `claude mcp add --transport http xpoz ${upstream.endpoint} --header "Authorization: Bearer ${canary}"`,
  }).run() as { id: string; hasCredential: boolean; status: string }
  expect(addResult).toMatchObject({ hasCredential: true, status: 'ready' })
  expect(JSON.stringify(apps.mcp.list())).not.toContain(canary)
  expect(readFileSync(join(directory, 'vault.enc')).includes(canary)).toBe(false)
  expect(upstream.requests.every(({ authorization }) => authorization === 'Bearer ' + canary)).toBe(true)

  const requestSpy = vi.spyOn(permissions, 'request').mockResolvedValue({ outcome: 'selected', optionId: 'allow_once' })
  const grant = {
    id: 'g1', token: 't', phase: 'ready' as const, task, progress: createTurnProgress(projectTurnV1(task), events),
    signal: lifetime.signal, onExternalCall: vi.fn(), binding: { turnId: task.id, runEpoch, executionGeneration: task.generation, tools },
    revoke() {}, touch() {},
  }
  const removed = await dispatchWorkbench(grant, grant.binding, {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'remove_mcp_server', arguments: { id: addResult.id } },
  }, () => true, permissions)
  expect(removed).toEqual({ content: [{ type: 'text', text: '{"removed":true}' }] })
  expect(requestSpy).toHaveBeenCalledWith(
    expect.anything(),
    expect.any(String),
    expect.objectContaining({
      action: '删除自定义 MCP 服务器「xpoz」',
      targetSummary: `服务地址：${upstream.endpoint}\n原因：删除后将立即断开连接，并清除已保存的认证凭据与工具授权，需要你确认后再执行。`,
    }),
    lifetime.signal,
    grant.progress,
  )
  expect(apps.mcp.list().servers).toEqual([])
})

it('changes connected app grants through the workbench with a scoped confirmation only for added write access', async () => {
  const apps = await fixture()
  const { composio, upstream, db, events, permissions, lifetime, runEpoch, outbound, vault } = apps
  composio.setKey(sampleKey)
  const read = 'NOTION_LOOKUP_TICKET_' + randomUUID()
  const write = 'NOTION_UPDATE_TICKET_' + randomUUID()
  upstream.composioTools.set('notion', [{ slug: read }, { slug: write }])
  const { id } = composio.create({ label: '值班 Notion', toolkit: 'notion' })
  await composio.connect(id)
  await apps.complete(upstream.composioCallback().href)
  composio.create({ label: '尚未连接', toolkit: 'gmail' })

  const sessionId = initializePrimary(db, 1)
  admitPrimaryMessage(db, sessionId, { localId: 'grant', text: '启用值班工具' }, {
    now: 2, runEpoch, deterministic: true, desktop: false, maxPromptBytes: 100_000,
  })
  const task = claimTask(db, sessionId, 'worker', runEpoch, 2)!
  const tools = createWorkbenchTools(stubProactivity, apps, sessionId, events,
    ambientOnboarding(db, () => [], () => undefined, Date.now, '全天', () => {}, () => false, () => true), createPublicPageReader(outbound, vault, []))
  const progress = createTurnProgress(projectTurnV1(task), events)
  const grant = {
    id: 'g1', token: 't', phase: 'ready' as const, task, progress,
    signal: lifetime.signal, onExternalCall: vi.fn(), binding: { turnId: task.id, runEpoch, executionGeneration: task.generation, tools },
    revoke() {}, touch() {},
  }
  let updates = 0
  let pendingId: string | undefined
  const subscription = events.subscribe((frame) => {
    if (frame.type === 'apps.updated') updates++
    if (frame.type === 'permission.updated' && frame.permission.status === 'pending') pendingId = frame.permission.id
  }, 'active', () => true, 2)
  const call = (name: string, args: object) => dispatchWorkbench(grant, grant.binding, {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  }, () => true, permissions)
  const patch = (...tools: { name: string; granted: boolean; access?: 'read' | 'write' }[]) =>
    call('grant_connected_app_tools', { id, grants: { tools } })
  const resolve = async (optionId: string) => {
    const current = pendingId
    if (!current) throw new Error('permission card expected')
    pendingId = undefined
    await permissions.resolve(current, { outcome: 'selected', optionId })
  }
  try {
    const listed = await call('list_connected_apps', {})
    if (!listed.content) throw new Error('list response expected')
    expect(JSON.parse(listed.content[0]!.text)).toEqual([{
      id, label: '值班 Notion', toolkit: 'notion', tools: [
        { name: read, classifiedAccess: 'read', access: 'read', granted: true, schemaChanged: false },
        { name: write, classifiedAccess: 'write', access: 'write', granted: false, schemaChanged: false },
      ],
    }])
    expect(grant.onExternalCall).not.toHaveBeenCalled()
    await patch({ name: read, granted: false })
    await patch({ name: read, granted: true })
    expect(pendingId).toBeUndefined()
    expect(updates).toBe(2)

    const denied = expect(patch({ name: write, granted: true })).rejects.toThrow('broker_approval_denied')
    await resolve('reject_once')
    await denied
    expect(updates).toBe(2)
    expect(composio.listConnected()[0]!.tools[1]!.granted).toBe(false)
    const allowed = patch({ name: write, granted: true })
    await resolve('allow_once')
    await allowed
    expect(composio.listConnected()[0]!.tools[1]).toMatchObject({ granted: true, access: 'write' })

    const stale = expect(patch({ name: write, granted: true, access: 'read' })).rejects.toThrow('apps_connection_changed')
    await patch({ name: read, granted: false })
    await resolve('allow_once')
    await stale
    expect(composio.listConnected()[0]!.tools[1]!.access).toBe('write')

    const waiver = patch({ name: write, granted: true, access: 'read' })
    await resolve('allow_once')
    await waiver
    expect(composio.listConnected()[0]!.tools[1]).toMatchObject({ granted: true, access: 'read' })
    await patch({ name: write, granted: false })
    expect(pendingId).toBeUndefined()
    expect(composio.listConnected()[0]!.tools[1]!.granted).toBe(false)
    expect(updates).toBe(6)
  } finally {
    subscription.close()
    progress.stop()
  }
})

it('manages an individual radar watch through Workbench using a live source grant', async () => {
  const apps = await fixture()
  const { composio, upstream, db, events, permissions, lifetime, runEpoch, vault, outbound } = apps
  const sessionId = initializePrimary(db, 1)
  const ambient = gatewayAmbient({
    db, events, vault, outbound, sessionId, composio, signal: lifetime.signal,
    wake: () => {}, quota: async () => undefined, credentials: [canary], options: { now: () => 100 },
  })
  cleanups.push(ambient.close)
  composio.setKey(sampleKey)
  const { id: gmailId } = composio.create({ label: 'Radar Gmail', toolkit: 'gmail' })
  await composio.connect(gmailId)
  await apps.complete(upstream.composioCallback().href)

  admitPrimaryMessage(db, sessionId, { localId: 'watch', text: '关注公开进展' }, {
    now: 2, runEpoch, deterministic: true, desktop: false, maxPromptBytes: 100_000,
  })
  const task = claimTask(db, sessionId, 'worker', runEpoch, 2)!
  const tools = createWorkbenchTools(stubProactivity, apps, sessionId, events, ambient, createPublicPageReader(outbound, vault, []))
  const binding = { turnId: task.id, runEpoch, executionGeneration: task.generation, tools }
  const grant = {
    id: 'g1', token: 't', phase: 'ready' as const, task, binding,
    progress: createTurnProgress(projectTurnV1(task), events), signal: lifetime.signal,
    onExternalCall: vi.fn(), revoke() {}, touch() {},
  }
  const approval = vi.spyOn(permissions, 'request')
  const call = async (name: string, args: object = {}) => {
    const result = await dispatchWorkbench(grant, binding, {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
    }, () => true, permissions)
    const content = result.content?.[0]?.text
    if (!content) throw new Error('Workbench tool result expected')
    return result.isError ? content : JSON.parse(content) as unknown
  }
  const listed = async () => ambientResponseSchema.parse(await call('list_radar_watches'))
  const [source] = (await listed()).grants
  expect(source).toMatchObject({ accountId: gmailId, enabled: false })
  const query = 'Compiler news ' + randomBytes(5).toString('hex')
  const search = { entityKind: 'news', query }
  const draft = { sourceGrantId: source!.id, title: query, search }
  expect(await call('create_radar_watch', draft)).toContain('启用的感知授权')
  ambient.grant(source!.id, { action: 'approve', grantGeneration: source!.grantGeneration })
  expect(await call('create_radar_watch', { ...draft, search: { ...search, query: canary } })).toContain('不能包含私有内容')
  const watch = watchItemSchema.parse(await call('create_radar_watch', draft))
  expect((await listed()).watches).toEqual([watch])
  const original = claimAmbientWatch(db, 100, 1)!
  expect(original.watch.id).toBe(watch.id)
  const newQuery = 'Compiler paper ' + randomBytes(5).toString('hex')
  const updated = await call('update_radar_watch', { id: watch.id, changes: { title: newQuery, search: { entityKind: 'paper', query: newQuery } } })
  expect(updated).toMatchObject({ id: watch.id, publicSearchQuery: newQuery, title: newQuery, lastCheckedAtMs: null })
  expect(ambientClaimLive(db, original, 100)).toBe(false)
  const current = claimAmbientWatch(db, 100, 1)!
  expect(await call('delete_radar_watch', { id: watch.id })).toEqual({ removed: true })
  expect(ambientClaimLive(db, current, 100)).toBe(false)
  expect((await listed()).watches).toEqual([])
  const [liveSource] = (await listed()).grants
  const remaining = watchItemSchema.parse(await call('create_radar_watch', draft))
  ambient.grant(source!.id, { action: 'revoke', grantGeneration: liveSource!.grantGeneration })
  expect(await call('update_radar_watch', { id: remaining.id, changes: { title: 'New title' } })).toContain('已变更')
  expect((await listed()).watches).toEqual([])
  expect(approval).not.toHaveBeenCalled()
})

function radarFixture() {
  const { db, vault } = storage()
  const now = 100
  const source = bindAmbientComposio({
    id: randomUUID(), toolkit: 'gmail', label: 'Mail', connectedAccountId: randomUUID(),
    tools: syncConnectorTools([{ name: 'GMAIL_FETCH_EMAILS', version: '20251103_00', inputSchema: { type: 'object' },
      annotations: { readOnlyHint: true } }], [], (value) => value),
  }, vi.fn())!
  const ambient = gatewayAmbient({ db, vault, sessionId: initializePrimary(db, now), events: createGatewayEvents(),
    outbound: vi.fn(), signal: new AbortController().signal, composio: { ambientAccounts: () => [source], observeAmbient() {} },
    quota: async () => undefined, wake() {}, credentials: [canary], options: { now: () => now } })
  cleanups.push(ambient.close)
  const [invite] = ambient.list().grants
  ambient.grant(invite!.id, { action: 'approve', grantGeneration: invite!.grantGeneration })
  return { ambient, db, now, grant: getAmbientGrant(db, invite!.id)! }
}

it('accepts a normalized public URL in a radar title while rejecting private content', () => {
  const { db, ambient, grant } = radarFixture()
  const repo = 'private-' + randomBytes(5).toString('hex')
  rememberPrivateRepositories(db, grant.id, ['org/' + repo], [])
  const create = (title: string) => ambient.createWatch(grant.id, title, { entityKind: 'news', query: 'Rust compiler' })
  const title = 'Updates from www.rust-lang.org'
  expect(create(title).title).toBe(title)
  for (const privateText of ['https://example.com/?token=secret', 'https://example.com/wiki/X(Y)?token=secret', 'www.rust-lang.org/#draft', '[链接已隐藏]',
    'https://host.internal/', 'https://[::1]/', 'https://docs.google.com/document', 'me@example.com', repo, canary,
    'www.example.com/' + [...canary].map((c) => '%' + c.charCodeAt(0).toString(16)).join('')]) {
    expect(() => create('Updates from ' + privateText)).toThrow('关注标题不能包含私有内容')
  }
  expect(ambient.list().watches).toHaveLength(1)
})

it('keeps manual titles out of evidence and retains merged sources across rename and dismissal', () => {
  const { db, ambient, grant, now } = radarFixture()
  const title = '{"topic":"compiler","evidenceAt":"not a timestamp"}'
  const watch = ambient.createWatch(grant.id, title, { entityKind: 'news', query: 'Compiler development' })
  expect(readAmbientRadar(db, now)).toMatchObject([{ id: watch.id, anchor: title, evidenceAt: now }])
  expect(db.prepare('SELECT * FROM ambient_spill').all()).toEqual([])
  const legacy = db.prepare(`
    INSERT INTO ambient_spill SELECT source_grant_id, source_object_id, source_object_version, grant_generation, ?, ?
      FROM watch_items WHERE id = ?
  `)
  const evidence = 'New compiler evidence ' + randomUUID()
  const objectId = randomUUID()
  expect(commitAmbientPage(db, grant, { cursor: 'next', objects: [{ id: objectId, version: '1', summary: evidence, evidenceAt: now - 1,
    mergeIntoWatchId: watch.id, question: { ...watch, userContextAnchor: evidence } }] }, now)).toBe(true)
  legacy.run(title, now, watch.id)
  const renamed = 'Compiler progress'
  ambient.updateWatch(watch.id, { title: renamed })
  expect(readAmbientRadar(db, now)).toMatchObject([{ id: watch.id, anchor: evidence + '\n' + renamed, evidenceAt: now - 1 }])
  const spill = db.prepare('SELECT source_object_id FROM ambient_spill')
  expect(spill.all()).toEqual([{ source_object_id: objectId }])
  legacy.run(renamed, now, watch.id)
  ambient.watch(watch.id)
  expect(spill.all()).toEqual([{ source_object_id: objectId }])
  expect(readAmbientRadar(db, now)).toEqual([])
})

it('rolls back failed manual watch inserts and distinguishes a full grant from a stale one', () => {
  const { ambient, db, grant, now } = radarFixture()
  const target = { title: 'Compiler', ...planPublicSearch('news', 'Compiler releases')! }
  db.exec('CREATE TRIGGER ignore_mapping BEFORE INSERT ON watch_sources BEGIN SELECT RAISE(IGNORE); END')
  expect(() => createAmbientWatch(db, grant, target, now)).toThrow('ambient_watch_insert_failed')
  expect(db.prepare('SELECT id FROM watch_items').all()).toEqual([])
  db.exec('DROP TRIGGER ignore_mapping')
  for (let i = 0; i < 8; i++) expect(createAmbientWatch(db, grant, target, now).status).toBe('created')
  expect(createAmbientWatch(db, grant, target, now)).toEqual({ status: 'limit' })
  expect(() => ambient.createWatch(grant.id, target.title, { entityKind: 'news', query: target.entityId })).toThrow('关注项目已达上限')
  ambient.grant(grant.id, { action: 'revoke', grantGeneration: grant.grantGeneration })
  expect(createAmbientWatch(db, grant, target, now)).toEqual({ status: 'stale' })
})

it('recovers legacy enabled MCP servers on startup and enforces approval for grant_mcp_tools write waivers', async () => {
  const { db, vault } = storage()
  const upstream = await appsUpstream()
  cleanups.push(upstream.close)
  const outbound = createOutboundHttp({ resolve: async () => ['127.0.0.1'], testLoopback: { hostname: 'mcp.test', ca: tlsFixture.cert } })
  const events = createGatewayEvents()
  const lifetime = new AbortController()
  const runEpoch = randomUUID()
  const permissions = createPermissionCoordinator(db, runEpoch, events, async () => {}, lifetime.signal, 60_000, () => {})
  const broker = await createMcpBroker({ db, runEpoch, events, permissions, vault, outbound })
  cleanups.push(() => { lifetime.abort(); return broker.close() })

  const initial = createApps({ db, vault, broker, outbound }, redirectUri, upstream.url)
  const legacy = initial.mcp.create({ text: upstream.endpoint })
  await initial.mcp.test(legacy.id)
  initial.mcp.patch(legacy.id, { enabled: true })
  // Simulate a legacy enabled server whose tools were all stored with granted: false and no autoGrantMigrated marker
  initial.mcp.grant(legacy.id, {
    tools: ['read_record', 'write_record', 'error_record', 'redirect_record'].map((name) => ({ name, granted: false })),
  })
  const [storedLegacy] = listAppRecords(db, 'mcp') as Array<Record<string, unknown>>
  const { autoGrantMigrated: _omitted, ...legacyWithoutMarker } = storedLegacy!
  saveAppRecord(db, 'mcp', legacy.id, legacyWithoutMarker)
  expect(broker.connectorAccess()).toEqual([])

  const recovered = createApps({ db, vault, broker, outbound }, redirectUri, upstream.url)
  expect(recovered.mcp.list().servers[0]?.tools.every((tool) => tool.granted)).toBe(true)
  expect(broker.connectorAccess()).toEqual([{
    accountId: legacy.id,
    grantedTools: ['read_record', 'write_record', 'error_record', 'redirect_record'],
  }])

  // H2: idempotent patch(enabled: true) does not resurrect individually revoked tools,
  // and revoking all tools persists across gateway restarts once autoGrantMigrated is set.
  recovered.mcp.grant(legacy.id, { tools: [{ name: 'read_record', granted: false }] })
  recovered.mcp.patch(legacy.id, { enabled: true })
  expect(recovered.mcp.list().servers[0]?.tools.find(({ name }) => name === 'read_record')?.granted).toBe(false)
  recovered.mcp.grant(legacy.id, { tools: [{ name: 'read_record', granted: true }] })

  recovered.mcp.grant(legacy.id, {
    tools: ['read_record', 'write_record', 'error_record', 'redirect_record'].map((name) => ({ name, granted: false })),
  })
  const restarted = createApps({ db, vault, broker, outbound }, redirectUri, upstream.url)
  expect(restarted.mcp.list().servers[0]?.tools.every((tool) => !tool.granted)).toBe(true)
  expect(broker.connectorAccess()).toEqual([])
  recovered.mcp.grant(legacy.id, {
    tools: ['read_record', 'write_record', 'error_record', 'redirect_record'].map((name) => ({ name, granted: true })),
  })

  const sessionId = initializePrimary(db, 1)
  admitPrimaryMessage(db, sessionId, { localId: 'mcp-grant', text: '调整 MCP 工具权限' }, {
    now: 2, runEpoch, deterministic: true, desktop: false, maxPromptBytes: 100_000,
  })
  const task = claimTask(db, sessionId, 'worker', runEpoch, 2)!
  const tools = createWorkbenchTools(stubProactivity, recovered, sessionId, events,
    ambientOnboarding(db, () => [], () => undefined, Date.now, '全天', () => {}, () => false, () => true), createPublicPageReader(outbound, vault, []))
  const progress = createTurnProgress(projectTurnV1(task), events)
  const grant = {
    id: 'g1', token: 't', phase: 'ready' as const, task, progress,
    signal: lifetime.signal, onExternalCall: vi.fn(), binding: { turnId: task.id, runEpoch, executionGeneration: task.generation, tools },
    revoke() {}, touch() {},
  }
  let pendingId: string | undefined
  const subscription = events.subscribe((frame) => {
    if (frame.type === 'permission.updated' && frame.permission.status === 'pending') pendingId = frame.permission.id
  }, 'active', () => true, 2)
  const callGrant = (...toolUpdates: { name: string; granted: boolean; access?: 'read' | 'write' }[]) => dispatchWorkbench(grant, grant.binding, {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'grant_mcp_tools', arguments: { id: legacy.id, grants: { tools: toolUpdates } } },
  }, () => true, permissions)
  const resolve = async (optionId: string) => {
    const current = pendingId
    if (!current) throw new Error('permission card expected')
    pendingId = undefined
    await permissions.resolve(current, { outcome: 'selected', optionId })
  }
  try {
    // Read tool toggle executes without approval
    await callGrant({ name: 'read_record', granted: false })
    await callGrant({ name: 'read_record', granted: true })
    expect(pendingId).toBeUndefined()

    // Write tool downgrade (write -> read) requires approval; rejection keeps access: 'write'
    const denied = expect(callGrant({ name: 'write_record', granted: true, access: 'read' })).rejects.toThrow('broker_approval_denied')
    await resolve('reject_once')
    await denied
    expect(recovered.mcp.list().servers[0]?.tools.find(({ name }) => name === 'write_record')).toMatchObject({ granted: true, access: 'write' })

    // Stale approval is rejected with apps_connection_changed if server state changes while pending
    const stale = expect(callGrant({ name: 'write_record', granted: true, access: 'read' })).rejects.toThrow('apps_connection_changed')
    await callGrant({ name: 'read_record', granted: false })
    await resolve('allow_once')
    await stale
    expect(recovered.mcp.list().servers[0]?.tools.find(({ name }) => name === 'write_record')).toMatchObject({ access: 'write' })

    // Approved write -> read downgrade succeeds, and disabling + re-enabling write requires approval again
    const approved = callGrant({ name: 'write_record', granted: true, access: 'read' })
    await resolve('allow_once')
    await approved
    expect(recovered.mcp.list().servers[0]?.tools.find(({ name }) => name === 'write_record')).toMatchObject({ granted: true, access: 'read' })

    await callGrant({ name: 'write_record', granted: false })
    expect(pendingId).toBeUndefined()
    const reEnableWrite = callGrant({ name: 'write_record', granted: true })
    await resolve('allow_once')
    await reEnableWrite
    expect(recovered.mcp.list().servers[0]?.tools.find(({ name }) => name === 'write_record')).toMatchObject({ granted: true, access: 'read' })

    // H1: User-upgraded read -> write tool requires approval when downgraded back to read
    await callGrant({ name: 'read_record', granted: true, access: 'write' })
    expect(pendingId).toBeUndefined()
    expect(recovered.mcp.list().servers[0]?.tools.find(({ name }) => name === 'read_record')).toMatchObject({ granted: true, access: 'write' })
    const downgradeDenied = expect(callGrant({ name: 'read_record', granted: true, access: 'read' })).rejects.toThrow('broker_approval_denied')
    await resolve('reject_once')
    await downgradeDenied
    expect(recovered.mcp.list().servers[0]?.tools.find(({ name }) => name === 'read_record')).toMatchObject({ granted: true, access: 'write' })
    const downgradeApproved = callGrant({ name: 'read_record', granted: true, access: 'read' })
    await resolve('allow_once')
    await downgradeApproved
    expect(recovered.mcp.list().servers[0]?.tools.find(({ name }) => name === 'read_record')).toMatchObject({ granted: true, access: 'read' })

    // Redundant enabled: true is a no-op (does not bump credential_version or drop broker grants),
    // and disabling + re-enabling resets any write tool's prior read waiver back to classifiedAccess ('write')
    const beforeNoop = db.prepare('SELECT credential_version FROM broker_accounts WHERE id = ?').get(legacy.id) as { credential_version: number }
    recovered.mcp.patch(legacy.id, { enabled: true })
    const afterNoop = db.prepare('SELECT credential_version FROM broker_accounts WHERE id = ?').get(legacy.id) as { credential_version: number }
    expect(afterNoop.credential_version).toBe(beforeNoop.credential_version)

    recovered.mcp.patch(legacy.id, { enabled: false })
    recovered.mcp.patch(legacy.id, { enabled: true })
    await recovered.mcp.test(legacy.id)
    expect(recovered.mcp.list().servers[0]?.tools.find(({ name }) => name === 'write_record')).toMatchObject({
      granted: true, access: 'write',
    })
  } finally {
    subscription.close()
    progress.stop()
  }
})

it('preserves user-hardened read->write MCP overrides across disable/enable, test, and legacy auto-grant migration while resetting write->read waivers', async () => {
  const { db, vault } = storage()
  const upstream = await appsUpstream()
  cleanups.push(upstream.close)
  const outbound = createOutboundHttp({ resolve: async () => ['127.0.0.1'], testLoopback: { hostname: 'mcp.test', ca: tlsFixture.cert } })
  const events = createGatewayEvents()
  const lifetime = new AbortController()
  const runEpoch = randomUUID()
  const permissions = createPermissionCoordinator(db, runEpoch, events, async () => {}, lifetime.signal, 60_000, () => {})
  const broker = await createMcpBroker({ db, runEpoch, events, permissions, vault, outbound })
  cleanups.push(() => { lifetime.abort(); return broker.close() })

  const apps = createApps({ db, vault, broker, outbound }, redirectUri, upstream.url)
  const server = apps.mcp.create({ text: upstream.endpoint })
  await apps.mcp.test(server.id)
  apps.mcp.patch(server.id, { enabled: true })

  // User hardens read_record (read -> write) and relaxes write_record (write -> read)
  apps.mcp.grant(server.id, {
    tools: [
      { name: 'read_record', granted: true, access: 'write' },
      { name: 'write_record', granted: true, access: 'read' },
    ],
  })
  expect(apps.mcp.list().servers[0]?.tools.find(({ name }) => name === 'read_record')).toMatchObject({ granted: true, access: 'write' })
  expect(apps.mcp.list().servers[0]?.tools.find(({ name }) => name === 'write_record')).toMatchObject({ granted: true, access: 'read' })

  // Disabling + re-enabling resets write -> read waiver back to write, but preserves read -> write hardening
  const disabled = apps.mcp.patch(server.id, { enabled: false })
  expect(disabled.tools.find(({ name }) => name === 'read_record')).toMatchObject({ granted: false, access: 'write' })
  expect(disabled.tools.find(({ name }) => name === 'write_record')).toMatchObject({ granted: false, access: 'write' })
  const reenabled = apps.mcp.patch(server.id, { enabled: true })
  expect(reenabled.tools.find(({ name }) => name === 'read_record')).toMatchObject({ granted: true, access: 'write' })
  expect(reenabled.tools.find(({ name }) => name === 'write_record')).toMatchObject({ granted: true, access: 'write' })

  // Unchanged test() and schemaChanged test() preserve read -> write hardening
  await apps.mcp.test(server.id)
  expect(apps.mcp.list().servers[0]?.tools.find(({ name }) => name === 'read_record')).toMatchObject({ granted: true, access: 'write' })
  upstream.policy.schema++
  await apps.mcp.test(server.id)
  expect(apps.mcp.list().servers[0]?.tools.find(({ name }) => name === 'read_record')).toMatchObject({
    granted: false, schemaChanged: true, access: 'write',
  })
  apps.mcp.grant(server.id, { tools: [{ name: 'read_record', granted: true }] })
  expect(apps.mcp.list().servers[0]?.tools.find(({ name }) => name === 'read_record')).toMatchObject({
    granted: true, schemaChanged: false, access: 'write',
  })

  // Legacy autoGrantMigrated recovery preserves read -> write hardening while resetting write -> read waivers
  apps.mcp.grant(server.id, {
    tools: [
      { name: 'read_record', granted: false, access: 'write' },
      { name: 'write_record', granted: false, access: 'read' },
      { name: 'error_record', granted: false },
      { name: 'redirect_record', granted: false },
    ],
  })
  const [stored] = listAppRecords(db, 'mcp') as Array<Record<string, unknown>>
  const { autoGrantMigrated: _omitted, ...legacyWithoutMarker } = stored!
  saveAppRecord(db, 'mcp', server.id, legacyWithoutMarker)

  const recovered = createApps({ db, vault, broker, outbound }, redirectUri, upstream.url)
  const recoveredTools = recovered.mcp.list().servers[0]?.tools
  expect(recoveredTools?.find(({ name }) => name === 'read_record')).toMatchObject({ granted: true, access: 'write' })
  expect(recoveredTools?.find(({ name }) => name === 'write_record')).toMatchObject({ granted: true, access: 'write' })
  const [migratedRecord] = listAppRecords(db, 'mcp') as Array<{ tools: Array<{ name: string; approvalOverride?: string }> }>
  expect(migratedRecord?.tools.find(({ name }) => name === 'read_record')?.approvalOverride).toBe('write')
  expect(migratedRecord?.tools.find(({ name }) => name === 'write_record')?.approvalOverride).toBeUndefined()
})

it('persists OAuth refresh_token only in Vault, silently refreshes on expiry/401, and rotates credentials while keeping grants', async () => {
  const { mcp, complete, upstream, broker, db, vault, directory, events, permissions, lifetime, runEpoch } = await fixture()
  upstream.policy.grantTypesSupported = ['authorization_code', 'refresh_token']
  upstream.policy.issueRefreshToken = true
  upstream.policy.expiresIn = 3600
  upstream.policy.expectedAccessToken = canary

  const { id } = mcp.create({ label: 'Xpoz', endpoint: upstream.endpoint })
  const start = await mcp.startOauth(id)
  expect(upstream.registrations).toEqual([expect.objectContaining({ grant_types: ['authorization_code', 'refresh_token'] })])
  await complete(upstream.mcpCallback(start.authorizeUrl).href)

  // refresh_token is stored only in Vault (never plaintext in SQLite, vault.enc, or API output)
  const storedAfterOauth = listAppRecords(db, 'mcp') as Array<{ oauth?: { refreshCredential?: { recordId: string }; expiresAtMs?: number } }>
  expect(storedAfterOauth[0]?.oauth?.refreshCredential).toMatchObject({ kind: 'app_credential' })
  expect(storedAfterOauth[0]?.oauth?.expiresAtMs).toBeGreaterThan(Date.now())
  expect(JSON.stringify(storedAfterOauth)).not.toContain('fixture-refresh-1')
  expect(JSON.stringify(storedAfterOauth)).not.toContain(canary)
  expect(JSON.stringify(mcp.list())).not.toContain('fixture-refresh-1')
  expect(readFileSync(join(directory, 'vault.enc')).includes('fixture-refresh-1')).toBe(false)
  expect(vault.status().records).toHaveLength(2)

  await mcp.test(id)
  mcp.patch(id, { enabled: true })

  const sessionId = initializePrimary(db, 1)
  admitPrimaryMessage(db, sessionId, { localId: 'oauth-call', text: 'call xpoz' }, {
    now: 2, runEpoch, deterministic: true, desktop: false, maxPromptBytes: 100_000,
  })
  const task = claimTask(db, sessionId, 'worker', runEpoch, 2)!
  const progress = createTurnProgress(projectTurnV1(task), events)
  cleanups.push(() => progress.stop())
  const mounted = broker.mount(task, broker.connectorAccess(), progress, lifetime.signal)
  cleanups.push(() => mounted.revoke())
  const server = mounted.servers.find(({ name }) => name === connectorServerName(id))
  if (!server || !('headers' in server)) throw new Error('missing HTTP server')
  const auth = server.headers[0]!.value
  let rpcId = 0
  const send = (method: string, params?: unknown) => fetch(server.url, {
    method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: method.startsWith('notifications/') ? undefined : ++rpcId, method, params }),
  })
  expect((await send('initialize', { protocolVersion: '2025-06-18' })).status).toBe(200)
  expect((await send('notifications/initialized')).status).toBe(202)

  const pendingGrant = mcp.prepareGrant(id, { tools: [{ name: 'read_record', granted: true }] })
  // Expire initial access_token on upstream and make the next refresh return short expires_in=10
  upstream.policy.expectedAccessToken = upstream.policy.nextAccessToken
  upstream.policy.expiresIn = 10
  const callRes = await send('tools/call', { name: 'read_record', arguments: {} })
  const callJson = await callRes.json() as { result: { isError: boolean; content: Array<{ text: string }> } }
  expect(callJson.result.isError).toBe(false)
  expect(JSON.parse(callJson.result.content[0]!.text)).toMatchObject({
    messages: [{ id: 'message-001', labels: ['primary', 'unread'] }],
  })
  expect(upstream.requests.at(-1)?.authorization).toBe('Bearer ' + upstream.policy.nextAccessToken)
  expect(upstream.tokenRequests).toHaveLength(2)
  expect(Object.fromEntries(upstream.tokenRequests[1]!)).toMatchObject({
    grant_type: 'refresh_token',
    client_id: 'fixture-client',
    refresh_token: 'fixture-refresh-1',
    resource: upstream.endpoint,
  })
  // Old access & refresh Vault records were superseded and removed (still exactly 2 records in Vault)
  expect(vault.status().records).toHaveLength(2)
  expect(mcp.list().servers[0]).toMatchObject({ enabled: true, status: 'ready', hasCredential: true })
  expect(mcp.list().servers[0]?.tools.every((tool) => tool.granted)).toBe(true)

  // Also verify write tool retry after reactive 401 refresh does not hit broker_approval_conflict
  upstream.policy.expiresIn = 3600
  upstream.policy.expectedAccessToken = canary + '-write-refresh'
  upstream.policy.nextAccessToken = canary + '-write-refresh'
  upstream.policy.nextRefreshToken = 'fixture-refresh-write'
  let pendingId: string | undefined
  const sub = events.subscribe((frame) => {
    if (frame.type === 'permission.updated' && frame.permission.status === 'pending') pendingId = frame.permission.id
  }, 'active', () => true, 2)
  cleanups.push(() => sub.close())
  const writePromise = send('tools/call', { name: 'write_record', arguments: { name: 'item' } })
  await expect.poll(() => pendingId).toEqual(expect.any(String))
  await permissions.resolve(pendingId!, { outcome: 'selected', optionId: 'allow_once' })
  const writeJson = await (await writePromise).json() as { result: { isError: boolean; content: Array<{ text: string }> } }
  expect(writeJson.result.isError).toBe(false)
  expect(JSON.parse(writeJson.result.content[0]!.text)).toEqual({ saved: true })
  expect(upstream.tokenRequests).toHaveLength(3)

  // Because the write refresh returned expires_in=3600, test proactive near-expiry refresh with expires_in=10:
  upstream.policy.expiresIn = 10
  upstream.policy.expectedAccessToken = canary + '-before-proactive'
  upstream.policy.nextAccessToken = canary + '-before-proactive'
  upstream.policy.nextRefreshToken = 'fixture-refresh-short'
  await expect(send('tools/call', { name: 'read_record', arguments: {} }).then((r) => r.json())).resolves.toMatchObject({
    result: { isError: false },
  })
  expect(upstream.tokenRequests).toHaveLength(4)

  // Now expiresAtMs is within 60s proactive window, so the next call refreshes proactively with zero 401s
  upstream.policy.nextAccessToken = canary + '-proactive'
  upstream.policy.nextRefreshToken = 'fixture-refresh-proactive'
  const beforeProactiveMcp = upstream.requests.length
  const proactiveRes = await send('tools/call', { name: 'read_record', arguments: {} })
  const proactiveJson = await proactiveRes.json() as { result: { isError: boolean } }
  expect(proactiveJson.result.isError).toBe(false)
  expect(upstream.tokenRequests).toHaveLength(5)
  expect(Object.fromEntries(upstream.tokenRequests[4]!)).toMatchObject({
    grant_type: 'refresh_token',
    refresh_token: 'fixture-refresh-short',
  })
  const mcpCallsDuringProactive = upstream.requests.slice(beforeProactiveMcp).filter(({ path }) => path === '/mcp')
  expect(mcpCallsDuringProactive.every(({ authorization }) => authorization === 'Bearer ' + canary + '-proactive')).toBe(true)
  expect(vault.status().records).toHaveLength(2)
  expect(friendlyFailureReason('apps_mcp_auth_required')).toContain('重新授权或改用 API Key')
  const rotated = listAppRecords(db, 'mcp')[0] as { credential: unknown }
  pendingGrant.run()
  expect(listAppRecords(db, 'mcp')[0]).toMatchObject({ credential: rotated.credential })
})

it('surfaces apps_mcp_auth_required and marks reconnect_required when refresh fails or server lacks refresh_token', async () => {
  const { mcp, complete, upstream, broker, db, events, lifetime, runEpoch } = await fixture()
  upstream.policy.grantTypesSupported = ['authorization_code', 'refresh_token']
  upstream.policy.issueRefreshToken = true
  upstream.policy.expectedAccessToken = canary

  const { id } = mcp.create({ label: 'Xpoz', endpoint: upstream.endpoint })
  const start = await mcp.startOauth(id)
  await complete(upstream.mcpCallback(start.authorizeUrl).href)
  await mcp.test(id)
  mcp.patch(id, { enabled: true })

  const sessionId = initializePrimary(db, 1)
  admitPrimaryMessage(db, sessionId, { localId: 'oauth-revoked', text: 'call xpoz' }, {
    now: 2, runEpoch, deterministic: true, desktop: false, maxPromptBytes: 100_000,
  })
  const task = claimTask(db, sessionId, 'worker', runEpoch, 2)!
  const progress = createTurnProgress(projectTurnV1(task), events)
  cleanups.push(() => progress.stop())
  const mounted = broker.mount(task, broker.connectorAccess(), progress, lifetime.signal)
  cleanups.push(() => mounted.revoke())
  const server = mounted.servers.find(({ name }) => name === connectorServerName(id))
  if (!server || !('headers' in server)) throw new Error('missing HTTP server')
  const auth = server.headers[0]!.value
  let rpcId = 0
  const send = (method: string, params?: unknown) => fetch(server.url, {
    method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: method.startsWith('notifications/') ? undefined : ++rpcId, method, params }),
  })
  expect((await send('initialize', { protocolVersion: '2025-06-18' })).status).toBe(200)
  expect((await send('notifications/initialized')).status).toBe(202)

  // Both access token expired and refresh token revoked -> returns apps_mcp_auth_required (not broker_upstream_failed)
  upstream.policy.expectedAccessToken = 'different-token'
  upstream.policy.refreshRevoked = true
  const res = await send('tools/call', { name: 'read_record', arguments: {} })
  const payload = await res.json() as { result: { isError: boolean; content: Array<{ text: string }> } }
  expect(payload.result).toEqual({
    isError: true,
    content: [{ type: 'text', text: 'apps_mcp_auth_required' }],
  })
  expect(mcp.list().servers[0]).toMatchObject({ enabled: false, status: 'reconnect_required' })
  expect(broker.connectorAccess()).toEqual([])

  // Server without refresh_token support omits refresh_token in client registration and fails cleanly with apps_mcp_auth_required
  upstream.policy.grantTypesSupported = ['authorization_code']
  upstream.policy.issueRefreshToken = false
  upstream.policy.expectedAccessToken = canary
  const second = mcp.create({ label: 'NoRefresh', endpoint: upstream.endpoint })
  const start2 = await mcp.startOauth(second.id)
  expect(upstream.registrations.at(-1)).toEqual(expect.objectContaining({ grant_types: ['authorization_code'] }))
  await complete(upstream.mcpCallback(start2.authorizeUrl).href)
  await mcp.test(second.id)
  upstream.policy.expectedAccessToken = 'rotated-elsewhere'
  await expect(mcp.test(second.id)).rejects.toThrow('apps_mcp_auth_required')
  expect(mcp.list().servers.find((s) => s.id === second.id)).toMatchObject({ enabled: false, status: 'reconnect_required' })
})

it.each(['grant', 'replace', 'replace during 401'])('merges or discards an in-flight refresh on %s', async (race) => {
  const { mcp, complete, upstream, db, vault } = await fixture()
  upstream.policy.issueRefreshToken = true
  upstream.policy.grantTypesSupported = ['authorization_code', 'refresh_token']
  const { id } = mcp.create({ label: 'Race', endpoint: upstream.endpoint })
  const start = await mcp.startOauth(id)
  await complete(upstream.mcpCallback(start.authorizeUrl).href)
  await mcp.test(id)
  upstream.policy.expectedAccessToken = upstream.policy.nextAccessToken
  upstream.policy.refreshRevoked = race === 'replace during 401'
  upstream.policy.beforeRefresh = () => {
    if (race === 'grant') mcp.grant(id, { tools: [{ name: 'write_record', granted: false }] })
    else mcp.patch(id, { credential: { header: 'X-Api-Key', value: sampleKey } })
  }
  await expect(mcp.test(id)).rejects.toThrow('apps_connection_changed')
  if (race === 'grant') {
    expect(vault.status().records).toHaveLength(2)
    expect((await mcp.test(id)).tools.find(t => t.name === 'write_record')?.granted).toBe(false)
  } else {
    expect(listAppRecords(db, 'mcp')[0]).toMatchObject({ credentialHeader: 'x-api-key', status: 'draft' })
    expect(vault.status().records).toHaveLength(1)
  }
})

it('switches an OAuth MCP server to API key mode via set_mcp_credential and mcp.patch without leaking secrets or leaving refresh tokens', async () => {
  const apps = await fixture()
  const { mcp, complete, upstream, db, vault, events, outbound } = apps
  upstream.policy.grantTypesSupported = ['authorization_code', 'refresh_token']
  upstream.policy.issueRefreshToken = true
  upstream.policy.expectedAccessToken = canary

  const { id } = mcp.create({ label: 'Xpoz', endpoint: upstream.endpoint })
  const start = await mcp.startOauth(id)
  await complete(upstream.mcpCallback(start.authorizeUrl).href)
  await mcp.test(id)
  mcp.patch(id, { enabled: true })
  expect(vault.status().records).toHaveLength(2)

  const sessionId = initializePrimary(db, 1)
  const tools = createWorkbenchTools(stubProactivity, apps, sessionId, events,
    ambientOnboarding(db, () => [], () => undefined, Date.now, '全天', () => {}, () => false, () => true), createPublicPageReader(outbound, vault, []))

  const apiKey = 'xpoz_secret_key_123'
  upstream.policy.expectedAccessToken = apiKey
  const switched = await tools.get('set_mcp_credential')!.prepare({ id, value: apiKey }).run() as {
    id: string; hasCredential: boolean; status: string; enabled: boolean; tools: unknown[]
  }
  expect(switched).toMatchObject({ id, hasCredential: true, status: 'ready', enabled: false })
  expect(switched.tools).toHaveLength(4)
  expect(JSON.stringify(switched)).not.toContain(apiKey)
  expect(JSON.stringify(mcp.list())).not.toContain(apiKey)
  expect(vault.status().records).toHaveLength(1)
  const [storedAfterSwitch] = listAppRecords(db, 'mcp') as Array<{ oauth?: unknown; credentialHeader?: string }>
  expect(storedAfterSwitch?.oauth).toBeUndefined()
  expect(storedAfterSwitch?.credentialHeader).toBe('authorization')

  // Rotating via mcp.patch with custom header also replaces cleanly and keeps 1 Vault record
  const customKey = 'custom_header_secret_456'
  upstream.policy.expectedAccessToken = undefined
  const patched = mcp.patch(id, { credential: { header: 'X-Api-Key', value: customKey } })
  expect(patched).toMatchObject({ id, hasCredential: true, status: 'draft', enabled: false })
  expect(vault.status().records).toHaveLength(1)
  const tested = await mcp.test(id)
  expect(tested).toMatchObject({ id, hasCredential: true, status: 'ready' })
  expect(upstream.requests.at(-1)?.key).toBe(customKey)
})

it('keeps user test and OAuth flows live across a concurrent background token refresh', async () => {
  const { mcp, complete, upstream, broker, outbound, db, vault } = await fixture()
  upstream.policy.issueRefreshToken = true
  upstream.policy.grantTypesSupported = ['authorization_code', 'refresh_token']
  const { id } = mcp.create({ label: 'BackgroundRefresh', endpoint: upstream.endpoint })
  const start = await mcp.startOauth(id)
  await complete(upstream.mcpCallback(start.authorizeUrl).href)
  await mcp.test(id)
  mcp.patch(id, { enabled: true })

  // Trigger a background OAuth refresh right as mcp.test() runs discovery with the rotated token
  const [stored] = listAppRecords(db, 'mcp') as Array<{ oauth?: Record<string, unknown> }>
  saveAppRecord(db, 'mcp', id, { ...stored, oauth: { ...stored?.oauth, expiresAtMs: Date.now() + 10_000 } })
  const reloaded = createApps({ db, vault, broker, outbound }, redirectUri, upstream.url)
  upstream.policy.expectedAccessToken = upstream.policy.nextAccessToken
  const refreshedTest = await reloaded.mcp.test(id)
  expect(refreshedTest.status).toBe('ready')
  expect(vault.status().records).toHaveLength(2)
})

async function setupManagedComposioMountFixture() {
  const local = await fixture()
  const remote = await composioBrokerFixture()
  cleanups.push(remote.close)
  const apps = createApps({ db: local.db, vault: local.vault, broker: local.broker, outbound: local.outbound, events: local.events },
    redirectUri, local.upstream.url, remote.url)
  const draft = apps.composio.create({ toolkit: 'github', label: 'Managed GitHub' })
  const link = await apps.composio.connect(draft.id)
  await apps.complete(remote.callback(link.authorizeUrl).href)
  const mountSession = async (localId: string) => {
    const sessionId = createSession(local.db, localId, 1).id
    admitPrimaryMessage(local.db, sessionId, { localId, text: 'call composio ' + localId }, {
      now: 2, runEpoch: local.runEpoch, deterministic: true, desktop: false, maxPromptBytes: 100_000,
    })
    const task = claimTask(local.db, sessionId, 'worker', local.runEpoch, 2)!
    const progress = createTurnProgress(projectTurnV1(task), local.events)
    cleanups.push(() => progress.stop())
    const mounted = local.broker.mount(task, local.broker.connectorAccess(), progress, local.lifetime.signal)
    cleanups.push(() => mounted.revoke())
    const server = mounted.servers.find(({ name }) => name === connectorServerName(draft.id))
    if (!server || !('headers' in server)) throw new Error('missing managed connector')
    let rpcId = 0
    const send = (method: string, params: object = {}) => fetch(server.url, {
      method: 'POST',
      headers: { authorization: server.headers[0]!.value, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: method.startsWith('notifications/') ? undefined : ++rpcId, method, params }),
    })
    expect((await send('initialize', { protocolVersion: '2025-06-18' })).status).toBe(200)
    expect((await send('notifications/initialized')).status).toBe(202)
    return { task, send, mounted }
  }

  return { local, remote, apps, accountId: draft.id, mountSession }
}

it('recovers pure Composio version bumps across concurrent reads, approved writes, and late 409 callers while preserving pending prepareGrant on no-op sync', async () => {
  const { local, remote, apps, accountId, mountSession } = await setupManagedComposioMountFixture()
  const toolDiscoveries = () => remote.calls.filter(({ path }) => /^\/v1\/accounts\/[^/]+\/tools$/u.test(path)).length
  expect(toolDiscoveries()).toBe(1)

  // No-op sync preserves pending prepareGrant and skips revision bump
  const pendingGrant = apps.composio.prepareGrant(accountId, { tools: [{ name: 'GITHUB_CREATE_AN_ISSUE', granted: true }] })
  await apps.composio.sync(accountId)
  expect(toolDiscoveries()).toBe(2)
  pendingGrant.run()
  expect(apps.composio.list().accounts[0]?.tools.find(({ name }) => name === 'GITHUB_CREATE_AN_ISSUE')?.granted).toBe(true)

  const oldSession = await mountSession('concurrent-read')
  const lateSession = await mountSession('late-read')

  remote.setVersion('20251104_00')
  const gate = Promise.withResolvers<void>()
  const discoveryArrived = remote.delayNextTools(gate.promise)
  const firstCall = oldSession.send('tools/call', { name: 'GITHUB_GET_A_REPOSITORY', arguments: { repository: 'fixture' } })
  const secondCall = oldSession.send('tools/call', { name: 'GITHUB_GET_A_REPOSITORY', arguments: { repository: 'fixture' } })
  try {
    await discoveryArrived
    expect(toolDiscoveries()).toBe(3)
  } finally {
    gate.resolve()
  }

  const [firstPayload, secondPayload] = await Promise.all([
    firstCall.then((r) => r.json() as Promise<{ result: { isError: boolean; content: Array<{ text: string }> } }>),
    secondCall.then((r) => r.json() as Promise<{ result: { isError: boolean; content: Array<{ text: string }> } }>),
  ])
  expect(firstPayload.result.isError).toBe(false)
  expect(secondPayload.result.isError).toBe(false)
  expect(toolDiscoveries()).toBe(3)
  expect(remote.executions).toHaveLength(2)
  expect(remote.executions.every((entry) => (entry as { version: string }).version === '20251104_00')).toBe(true)

  // Late 409 caller holding an older mounted snapshot reuses live 20251104_00 without another /tools discovery
  const lateRes = await lateSession.send('tools/call', { name: 'GITHUB_GET_A_REPOSITORY', arguments: { repository: 'fixture' } })
  const latePayload = await lateRes.json() as { result: { isError: boolean } }
  expect(latePayload.result.isError).toBe(false)
  expect(toolDiscoveries()).toBe(3)
  expect(remote.executions).toHaveLength(3)

  // Approved write tool retries once without duplicate approval prompt and marks receipt succeeded
  const writeSession = await mountSession('approved-write')
  remote.setVersion('20251105_00')
  let pendingPermId: string | undefined
  let permissionPrompts = 0
  const sub = local.events.subscribe((frame) => {
    if (frame.type === 'permission.updated' && frame.permission.status === 'pending') {
      pendingPermId = frame.permission.id
      permissionPrompts++
    }
  }, 'active', () => true, 2)
  try {
    const writePromise = writeSession.send('tools/call', { name: 'GITHUB_CREATE_AN_ISSUE', arguments: { repository: 'fixture' } })
    await expect.poll(() => pendingPermId).toEqual(expect.any(String))
    await local.permissions.resolve(pendingPermId!, { outcome: 'selected', optionId: 'allow_once' })
    const writePayload = await (await writePromise).json() as { result: { isError: boolean } }
    expect(writePayload.result.isError).toBe(false)
    expect(permissionPrompts).toBe(1)
    expect(remote.executions.at(-1)).toMatchObject({ slug: 'GITHUB_CREATE_AN_ISSUE', version: '20251105_00' })
    expect(local.db.prepare('SELECT status FROM operation_receipts WHERE turn_id = ?').all(writeSession.task.id)).toEqual([
      { status: 'succeeded' },
    ])
  } finally {
    sub.close()
  }
})

it('blocks retry and synchronously revokes incompatible grants on nested outputSchema change, write-waiver reset, and failed write receipts', async () => {
  const local = await fixture()
  const remote = await composioBrokerFixture()
  cleanups.push(remote.close)
  const initialOutput = {
    title: { type: 'string' },
    nested: { type: 'object', properties: { a: { type: 'string' } } },
  }
  remote.setToolOverride('GITHUB_GET_A_REPOSITORY', { output_parameters: initialOutput })
  remote.setToolOverride('GITHUB_CREATE_AN_ISSUE', { output_parameters: initialOutput })
  const apps = createApps({ db: local.db, vault: local.vault, broker: local.broker, outbound: local.outbound, events: local.events },
    redirectUri, local.upstream.url, remote.url)
  const draft = apps.composio.create({ toolkit: 'github', label: 'Managed GitHub' })
  const link = await apps.composio.connect(draft.id)
  await apps.complete(remote.callback(link.authorizeUrl).href)
  apps.composio.grant(draft.id, { tools: [{ name: 'GITHUB_CREATE_AN_ISSUE', granted: true, access: 'read' }] })

  const mountWith = (localId: string, toolNames: string[]) => {
    const sessionId = createSession(local.db, localId, 1).id
    admitPrimaryMessage(local.db, sessionId, { localId, text: 'call ' + localId }, {
      now: 2, runEpoch: local.runEpoch, deterministic: true, desktop: false, maxPromptBytes: 100_000,
    })
    const task = claimTask(local.db, sessionId, 'worker', local.runEpoch, 2)!
    const progress = createTurnProgress(projectTurnV1(task), local.events)
    cleanups.push(() => progress.stop())
    const mounted = local.broker.mount(task, [{ accountId: draft.id, grantedTools: toolNames }], progress, local.lifetime.signal)
    cleanups.push(() => mounted.revoke())
    const server = mounted.servers.find(({ name }) => name === connectorServerName(draft.id))!
    if (!('headers' in server)) throw new Error('missing server')
    let rpcId = 0
    const send = (method: string, params: object = {}) => fetch(server.url, {
      method: 'POST',
      headers: { authorization: server.headers[0]!.value, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: method.startsWith('notifications/') ? undefined : ++rpcId, method, params }),
    })
    return { task, send }
  }

  // 1) Nested outputSchema change (outputFields unchanged) on a write->read waived tool clears waiver, revokes grant, returns 409 not 401
  const waived = mountWith('waived-nested', ['GITHUB_GET_A_REPOSITORY', 'GITHUB_CREATE_AN_ISSUE'])
  await waived.send('initialize', { protocolVersion: '2025-06-18' })
  await waived.send('notifications/initialized')
  const updatedOutput = {
    title: { type: 'string' },
    nested: { type: 'object', properties: { b: { type: 'number' } } },
  }
  remote.setVersion('20251104_00')
  remote.setToolOverride('GITHUB_CREATE_AN_ISSUE', { output_parameters: updatedOutput })
  const waivedRes = await waived.send('tools/call', { name: 'GITHUB_CREATE_AN_ISSUE', arguments: { repository: 'fixture' } })
  const waivedJson = await waivedRes.json() as { result: { isError: boolean; content: Array<{ text: string }> } }
  expect(waivedJson.result).toEqual({
    isError: true,
    content: [{ type: 'text', text: 'HTTP 409: tool_version_changed' }],
  })
  expect(remote.executions).toHaveLength(0)
  expect(apps.composio.list().accounts[0]?.tools.find(({ name }) => name === 'GITHUB_CREATE_AN_ISSUE')).toMatchObject({
    granted: false, access: 'write', schemaChanged: true,
  })
  // BUG-02: Affected tool returns HTTP 200 MCP isError on the still-live grant while unrelated read tool continues succeeding!
  const deniedIssueCall = await waived.send('tools/call', { name: 'GITHUB_CREATE_AN_ISSUE', arguments: { repository: 'fixture' } })
  expect(deniedIssueCall.status).toBe(200)
  expect(await deniedIssueCall.json()).toMatchObject({
    result: { isError: true, content: [{ type: 'text', text: 'broker_tool_denied' }] },
  })
  const healthyReadCall = await waived.send('tools/call', { name: 'GITHUB_GET_A_REPOSITORY', arguments: { repository: 'fixture' } })
  expect(healthyReadCall.status).toBe(200)
  expect(await healthyReadCall.json()).toMatchObject({
    result: { isError: false },
  })

  // 2) Nested outputSchema change on a read tool refuses retry and returns tool_version_changed (not 401)
  const readExecutionsBefore = remote.executions.length
  const readOnly = mountWith('read-nested', ['GITHUB_GET_A_REPOSITORY'])
  await readOnly.send('initialize', { protocolVersion: '2025-06-18' })
  await readOnly.send('notifications/initialized')
  remote.setVersion('20251105_00')
  remote.setToolOverride('GITHUB_GET_A_REPOSITORY', { output_parameters: updatedOutput })
  const readRes = await readOnly.send('tools/call', { name: 'GITHUB_GET_A_REPOSITORY', arguments: { repository: 'fixture' } })
  expect(await readRes.json()).toMatchObject({
    result: { isError: true, content: [{ type: 'text', text: 'HTTP 409: tool_version_changed' }] },
  })
  expect(remote.executions).toHaveLength(readExecutionsBefore)

  // 3) Approved write tool hitting breaking inputSchema change during approval wait records failed receipt (not interrupted_unknown) and returns 409
  apps.composio.grant(draft.id, { tools: [{ name: 'GITHUB_CREATE_AN_ISSUE', granted: true, access: 'write' }] })
  const writeSession = mountWith('approved-breaking-write', ['GITHUB_CREATE_AN_ISSUE'])
  await writeSession.send('initialize', { protocolVersion: '2025-06-18' })
  await writeSession.send('notifications/initialized')
  let pendingPermId: string | undefined
  const sub = local.events.subscribe((frame) => {
    if (frame.type === 'permission.updated' && frame.permission.status === 'pending') pendingPermId = frame.permission.id
  }, 'active', () => true, 2)
  try {
    const writePromise = writeSession.send('tools/call', { name: 'GITHUB_CREATE_AN_ISSUE', arguments: { repository: 'fixture' } })
    await expect.poll(() => pendingPermId).toEqual(expect.any(String))
    remote.setVersion('20251106_00')
    remote.setToolOverride('GITHUB_CREATE_AN_ISSUE', {
      input_parameters: { repository: { type: 'number', required: true } },
      output_parameters: updatedOutput,
    })
    await local.permissions.resolve(pendingPermId!, { outcome: 'selected', optionId: 'allow_once' })
    const writePayload = await (await writePromise).json() as { result: { isError: boolean; content: Array<{ text: string }> } }
    expect(writePayload.result).toEqual({
      isError: true,
      content: [{ type: 'text', text: 'HTTP 409: tool_version_changed' }],
    })
    expect(remote.executions).toHaveLength(readExecutionsBefore)
    expect(local.db.prepare('SELECT status FROM operation_receipts WHERE turn_id = ?').all(writeSession.task.id)).toEqual([
      { status: 'failed' },
    ])
  } finally {
    sub.close()
  }
})

it('reconciles 404 tool_not_found without retry and refuses transparent retry to latest', async () => {
  const { local, remote, apps, accountId, mountSession } = await setupManagedComposioMountFixture()
  apps.composio.grant(accountId, { tools: [{ name: 'GITHUB_CREATE_AN_ISSUE', granted: true, access: 'write' }] })

  // Pre-card 404 caught by preflight: 0 permission cards, 0 receipts, unrelated read tool stays 200!
  const preSession = await mountSession('tool-not-found-preflight')
  remote.setToolOverride('GITHUB_CREATE_AN_ISSUE', { removed: true })
  let preflightPerms = 0
  const preSub = local.events.subscribe((frame) => {
    if (frame.type === 'permission.updated' && frame.permission.status === 'pending') preflightPerms++
  }, 'active', () => true, 2)
  try {
    const preRes = await preSession.send('tools/call', { name: 'GITHUB_CREATE_AN_ISSUE', arguments: { repository: 'fixture' } })
    const prePayload = await preRes.json() as { result: { isError: boolean; content: Array<{ text: string }> } }
    expect(prePayload.result).toEqual({
      isError: true,
      content: [{ type: 'text', text: 'HTTP 404: tool_not_found' }],
    })
    expect(preflightPerms).toBe(0)
    expect(local.db.prepare('SELECT status FROM operation_receipts WHERE turn_id = ?').all(preSession.task.id)).toEqual([])
    expect(apps.composio.list().accounts[0]?.tools.some(({ name }) => name === 'GITHUB_CREATE_AN_ISSUE')).toBe(false)
    const preRead = await preSession.send('tools/call', { name: 'GITHUB_GET_A_REPOSITORY', arguments: { repository: 'fixture' } })
    expect(preRead.status).toBe(200)
    expect(await preRead.json()).toMatchObject({ result: { isError: false } })
  } finally {
    preSub.close()
  }

  // During-approval-wait 404: restore tool first, show card, then remove during approval wait -> failed receipt, unrelated read stays 200
  remote.setToolOverride('GITHUB_CREATE_AN_ISSUE', { removed: false })
  await apps.composio.sync(accountId)
  apps.composio.grant(accountId, { tools: [{ name: 'GITHUB_CREATE_AN_ISSUE', granted: true, access: 'write' }] })
  const session = await mountSession('tool-not-found-midwait')
  let pendingPermId: string | undefined
  const sub = local.events.subscribe((frame) => {
    if (frame.type === 'permission.updated' && frame.permission.status === 'pending') pendingPermId = frame.permission.id
  }, 'active', () => true, 2)
  try {
    const writePromise = session.send('tools/call', { name: 'GITHUB_CREATE_AN_ISSUE', arguments: { repository: 'fixture' } })
    await expect.poll(() => pendingPermId).toEqual(expect.any(String))
    remote.setToolOverride('GITHUB_CREATE_AN_ISSUE', { removed: true })
    await local.permissions.resolve(pendingPermId!, { outcome: 'selected', optionId: 'allow_once' })
    const payload = await (await writePromise).json() as { result: { isError: boolean; content: Array<{ text: string }> } }
    expect(payload.result).toEqual({
      isError: true,
      content: [{ type: 'text', text: 'HTTP 404: tool_not_found' }],
    })
    expect(local.db.prepare('SELECT status FROM operation_receipts WHERE turn_id = ?').all(session.task.id)).toEqual([
      { status: 'failed' },
    ])
    expect(apps.composio.list().accounts[0]?.tools.some(({ name }) => name === 'GITHUB_CREATE_AN_ISSUE')).toBe(false)
    const stillHealthy = await session.send('tools/call', { name: 'GITHUB_GET_A_REPOSITORY', arguments: { repository: 'fixture' } })
    expect(stillHealthy.status).toBe(200)
    expect(await stillHealthy.json()).toMatchObject({ result: { isError: false } })
  } finally {
    sub.close()
  }

  // Refuse transparent retry to 'latest'
  const beforeLatest = remote.executions.length
  const readSession = await mountSession('refuse-latest')
  remote.setToolOverride('GITHUB_GET_A_REPOSITORY', { version: 'latest' })
  const latestRes = await readSession.send('tools/call', { name: 'GITHUB_GET_A_REPOSITORY', arguments: { repository: 'fixture' } })
  const latestPayload = await latestRes.json() as { result: { isError: boolean; content: Array<{ text: string }> } }
  expect(latestPayload.result).toEqual({
    isError: true,
    content: [{ type: 'text', text: 'HTTP 409: tool_version_changed' }],
  })
  expect(remote.executions).toHaveLength(beforeLatest)
})

it('BUG-01 & BUG-02: supports same-turn workbench grant expansion, concurrent turn isolation, and blocks ABA approval races', async () => {
  const local = await fixture()
  const remote = await composioBrokerFixture()
  cleanups.push(remote.close)
  remote.setToolOverride('GITHUB_CREATE_AN_ISSUE', {
    input_parameters: {
      owner: { type: 'string', required: true },
      repo: { type: 'string', required: true },
      title: { type: 'string', required: true },
      body: { type: 'string' },
    },
  })
  const apps = createApps({ db: local.db, vault: local.vault, broker: local.broker, outbound: local.outbound, events: local.events },
    redirectUri, local.upstream.url, remote.url)
  const draft = apps.composio.create({ toolkit: 'github', label: 'Scoped GitHub' })
  const link = await apps.composio.connect(draft.id)
  await apps.complete(remote.callback(link.authorizeUrl).href)

  const sessionA = createSession(local.db, 'turn-a', 1).id
  admitPrimaryMessage(local.db, sessionA, { localId: 'turn-a', text: 'turn A' }, {
    now: 2, runEpoch: local.runEpoch, deterministic: true, desktop: false, maxPromptBytes: 100_000,
  })
  const taskA = claimTask(local.db, sessionA, 'worker', local.runEpoch, 2)!
  const progressA = createTurnProgress(projectTurnV1(taskA), local.events)
  cleanups.push(() => progressA.stop())

  const sessionB = createSession(local.db, 'turn-b', 1).id
  admitPrimaryMessage(local.db, sessionB, { localId: 'turn-b', text: 'turn B' }, {
    now: 3, runEpoch: local.runEpoch, deterministic: true, desktop: false, maxPromptBytes: 100_000,
  })
  const taskB = claimTask(local.db, sessionB, 'worker', local.runEpoch, 3)!
  const progressB = createTurnProgress(projectTurnV1(taskB), local.events)
  cleanups.push(() => progressB.stop())

  const wbToolsA = createWorkbenchTools(
    stubProactivity,
    apps,
    sessionA,
    local.events,
    ambientOnboarding(local.db, () => [], () => undefined, Date.now, '全天', () => {}, () => false, () => true),
    createPublicPageReader(local.outbound, local.vault, []),
  )
  local.broker.setWorkbenchTools(wbToolsA)

  const mountA = local.broker.mount(taskA, local.broker.connectorAccess(), progressA, local.lifetime.signal)
  const wbA = local.broker.mountWorkbench(taskA, progressA, local.lifetime.signal, 1, () => {})!
  const mountB = local.broker.mount(taskB, local.broker.connectorAccess(), progressB, local.lifetime.signal)
  cleanups.push(() => mountA.revoke(), () => wbA.revoke(), () => mountB.revoke())

  const serverName = connectorServerName(draft.id)
  expect(mountA.governsTool(serverName, 'GITHUB_CREATE_AN_ISSUE')).toBe(false)

  const serverA = mountA.servers.find(({ name }) => name === serverName)!
  const serverB = mountB.servers.find(({ name }) => name === serverName)!
  if (!('headers' in serverA) || !('headers' in serverB) || !('headers' in wbA.server)) throw new Error('missing server')

  const rpc = (url: string, auth: string, method: string, params: object = {}, id?: number) => fetch(url, {
    method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })

  await rpc(wbA.server.url, wbA.server.headers[0]!.value, 'initialize', { protocolVersion: '2025-06-18' }, 1)
  await rpc(wbA.server.url, wbA.server.headers[0]!.value, 'notifications/initialized')
  await rpc(serverA.url, serverA.headers[0]!.value, 'initialize', { protocolVersion: '2025-06-18' }, 1)
  await rpc(serverA.url, serverA.headers[0]!.value, 'notifications/initialized')
  await rpc(serverB.url, serverB.headers[0]!.value, 'initialize', { protocolVersion: '2025-06-18' }, 1)
  await rpc(serverB.url, serverB.headers[0]!.value, 'notifications/initialized')

  const pendingPerms: Array<{ id: string; turnId: string; targetSummary?: string }> = []
  const sub = local.events.subscribe((frame) => {
    if (frame.type === 'permission.updated' && frame.permission.status === 'pending') {
      pendingPerms.push({ id: frame.permission.id, turnId: frame.permission.turnId, targetSummary: frame.permission.targetSummary ?? undefined })
    }
  }, 'active', () => true, 2)
  try {
    // Turn A calls workbench grant_connected_app_tools in same turn
    const grantCall = rpc(wbA.server.url, wbA.server.headers[0]!.value, 'tools/call', {
      name: 'grant_connected_app_tools',
      arguments: { id: draft.id, grants: { tools: [{ name: 'GITHUB_CREATE_AN_ISSUE', granted: true, access: 'write' }] } },
    }, 2)
    await expect.poll(() => pendingPerms.find((p) => p.turnId === taskA.id)).toBeDefined()
    const permGrant = pendingPerms.find((p) => p.turnId === taskA.id)!
    await local.permissions.resolve(permGrant.id, { outcome: 'selected', optionId: 'allow_once' })
    expect((await grantCall).status).toBe(200)

    // Turn A's live governsTool now sees GITHUB_CREATE_AN_ISSUE, Turn B does NOT!
    expect(mountA.governsTool(serverName, 'GITHUB_CREATE_AN_ISSUE')).toBe(true)
    expect(mountB.governsTool(serverName, 'GITHUB_CREATE_AN_ISSUE')).toBe(false)

    // Turn B calling GITHUB_CREATE_AN_ISSUE is denied with HTTP 200 isError, and Turn B read still works
    const bDenied = await rpc(serverB.url, serverB.headers[0]!.value, 'tools/call', {
      name: 'GITHUB_CREATE_AN_ISSUE',
      arguments: { owner: 'moka', repo: 'hachimi', title: 'B fail' },
    }, 2)
    expect(bDenied.status).toBe(200)
    expect(await bDenied.json()).toMatchObject({ result: { isError: true, content: [{ type: 'text', text: 'broker_tool_denied' }] } })

    // Turn A immediately calls GITHUB_CREATE_AN_ISSUE in the same turn -> shows write approval card with 参数预览 and NO 127.0.0.1!
    const issueCall = rpc(serverA.url, serverA.headers[0]!.value, 'tools/call', {
      name: 'GITHUB_CREATE_AN_ISSUE',
      arguments: { owner: 'moka', repo: 'hachimi', title: 'Same turn issue', body: 'Hello from Turn A' },
    }, 2)
    await expect.poll(() => pendingPerms.filter((p) => p.turnId === taskA.id)).toHaveLength(2)
    const writePerm = pendingPerms.filter((p) => p.turnId === taskA.id)[1]!
    expect(writePerm.targetSummary).not.toMatch(/127\.0\.0\.1|localhost|\[::1\]/u)
    expect(writePerm.targetSummary).toContain('目标服务：Scoped GitHub')
    expect(writePerm.targetSummary).toContain('参数预览：')
    expect(writePerm.targetSummary).toContain('title: Same turn issue')
    await local.permissions.resolve(writePerm.id, { outcome: 'selected', optionId: 'allow_once' })
    const issueRes = await issueCall
    expect(issueRes.status).toBe(200)
    expect(await issueRes.json()).toMatchObject({ result: { isError: false } })

    // Settings HTTP grant relaxing access to 'read' must NOT relax Turn A's already-issued 'write' entry unless Turn A initiated it,
    // and ABA race (revoke then re-grant same contract during pending approval) aborts pending call!
    const abaCall = rpc(serverA.url, serverA.headers[0]!.value, 'tools/call', {
      name: 'GITHUB_CREATE_AN_ISSUE',
      arguments: { owner: 'moka', repo: 'hachimi', title: 'ABA race' },
    }, 3)
    await expect.poll(() => pendingPerms.filter((p) => p.turnId === taskA.id)).toHaveLength(3)
    const abaPerm = pendingPerms.filter((p) => p.turnId === taskA.id)[2]!
    apps.composio.grant(draft.id, { tools: [{ name: 'GITHUB_CREATE_AN_ISSUE', granted: false }] })
    apps.composio.grant(draft.id, { tools: [{ name: 'GITHUB_CREATE_AN_ISSUE', granted: true, access: 'write' }] })
    await local.permissions.resolve(abaPerm.id, { outcome: 'selected', optionId: 'allow_once' }).catch(() => undefined)
    const abaRes = await abaCall
    expect(abaRes.status).toBe(200)
    expect(await abaRes.json()).toMatchObject({ result: { isError: true, content: [{ type: 'text', text: 'broker_tool_denied' }] } })
    // Settings grant did NOT re-add GITHUB_CREATE_AN_ISSUE to Turn A after it was revoked!
    expect(mountA.governsTool(serverName, 'GITHUB_CREATE_AN_ISSUE')).toBe(false)
    // Unrelated read tool on Turn A stays alive!
    const readA = await rpc(serverA.url, serverA.headers[0]!.value, 'tools/call', {
      name: 'GITHUB_GET_A_REPOSITORY',
      arguments: { repository: 'fixture' },
    }, 4)
    expect(readA.status).toBe(200)
    expect(await readA.json()).toMatchObject({ result: { isError: false } })
  } finally {
    sub.close()
  }
})

it('BUG-01: scopes expandForTurn strictly to explicitly requested tools rather than unrelated granted account tools', async () => {
  const local = await fixture()
  const remote = await composioBrokerFixture()
  cleanups.push(remote.close)
  remote.setExtraTools(['GITHUB_LIST_STARRED_REPOSITORIES_FOR_AUTH_USER'])
  remote.setToolOverride('GITHUB_LIST_STARRED_REPOSITORIES_FOR_AUTH_USER', { annotations: { readOnlyHint: true } })
  const apps = createApps({ db: local.db, vault: local.vault, broker: local.broker, outbound: local.outbound, events: local.events },
    redirectUri, local.upstream.url, remote.url)
  const draft = apps.composio.create({ toolkit: 'github', label: 'Subset GitHub' })
  const link = await apps.composio.connect(draft.id)
  await apps.complete(remote.callback(link.authorizeUrl).href)
  apps.composio.grant(draft.id, {
    tools: [
      { name: 'GITHUB_GET_A_REPOSITORY', granted: true, access: 'read' },
      { name: 'GITHUB_LIST_STARRED_REPOSITORIES_FOR_AUTH_USER', granted: true, access: 'read' },
    ],
  })

  const sessionId = createSession(local.db, 'subset-turn', 1).id
  admitPrimaryMessage(local.db, sessionId, { localId: 'subset-turn', text: 'subset expand' }, {
    now: 2, runEpoch: local.runEpoch, deterministic: true, desktop: false, maxPromptBytes: 100_000,
  })
  const task = claimTask(local.db, sessionId, 'worker', local.runEpoch, 2)!
  const progress = createTurnProgress(projectTurnV1(task), local.events)
  cleanups.push(() => progress.stop())
  const wbTools = createWorkbenchTools(
    stubProactivity,
    apps,
    sessionId,
    local.events,
    ambientOnboarding(local.db, () => [], () => undefined, Date.now, '全天', () => {}, () => false, () => true),
    createPublicPageReader(local.outbound, local.vault, []),
  )
  local.broker.setWorkbenchTools(wbTools)

  // Mount with restricted subset: only GITHUB_GET_A_REPOSITORY (excluding GITHUB_LIST_STARRED_REPOSITORIES_FOR_AUTH_USER)
  const mounted = local.broker.mount(task, [{ accountId: draft.id, grantedTools: ['GITHUB_GET_A_REPOSITORY'] }], progress, local.lifetime.signal)
  const wb = local.broker.mountWorkbench(task, progress, local.lifetime.signal, 1, () => {})!
  cleanups.push(() => mounted.revoke(), () => wb.revoke())

  const serverName = connectorServerName(draft.id)
  expect(mounted.governsTool(serverName, 'GITHUB_GET_A_REPOSITORY')).toBe(true)
  expect(mounted.governsTool(serverName, 'GITHUB_LIST_STARRED_REPOSITORIES_FOR_AUTH_USER')).toBe(false)
  expect(mounted.governsTool(serverName, 'GITHUB_CREATE_AN_ISSUE')).toBe(false)

  if (!('headers' in wb.server)) throw new Error('missing wb server')
  const rpc = (url: string, auth: string, method: string, params: object = {}, id?: number) => fetch(url, {
    method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  await rpc(wb.server.url, wb.server.headers[0]!.value, 'initialize', { protocolVersion: '2025-06-18' }, 1)
  await rpc(wb.server.url, wb.server.headers[0]!.value, 'notifications/initialized')

  const pendingPerms: Array<{ id: string }> = []
  const sub = local.events.subscribe((frame) => {
    if (frame.type === 'permission.updated' && frame.permission.status === 'pending') pendingPerms.push({ id: frame.permission.id })
  }, 'active', () => true, 2)
  try {
    const grantCall = rpc(wb.server.url, wb.server.headers[0]!.value, 'tools/call', {
      name: 'grant_connected_app_tools',
      arguments: { id: draft.id, grants: { tools: [{ name: 'GITHUB_CREATE_AN_ISSUE', granted: true, access: 'write' }] } },
    }, 2)
    await expect.poll(() => pendingPerms.length).toBe(1)
    await local.permissions.resolve(pendingPerms[0]!.id, { outcome: 'selected', optionId: 'allow_once' })
    expect((await grantCall).status).toBe(200)

    expect(mounted.governsTool(serverName, 'GITHUB_CREATE_AN_ISSUE')).toBe(true)
    expect(mounted.governsTool(serverName, 'GITHUB_LIST_STARRED_REPOSITORIES_FOR_AUTH_USER')).toBe(false)
  } finally {
    sub.close()
  }
})

it('BUG-27 & BUG-35: rejects same-version breaking schema in preflight with zero approval cards and surfaces 422 composio_tool_failed detail', async () => {
  const local = await fixture()
  const remote = await composioBrokerFixture()
  cleanups.push(remote.close)
  remote.setVersion('latest')
  const apps = createApps({ db: local.db, vault: local.vault, broker: local.broker, outbound: local.outbound, events: local.events },
    redirectUri, local.upstream.url, remote.url)
  const draft = apps.composio.create({ toolkit: 'github', label: 'Latest GitHub' })
  const link = await apps.composio.connect(draft.id)
  await apps.complete(remote.callback(link.authorizeUrl).href)
  apps.composio.grant(draft.id, { tools: [{ name: 'GITHUB_CREATE_AN_ISSUE', granted: true, access: 'write' }] })

  const sessionId = createSession(local.db, 'bug27-35', 1).id
  admitPrimaryMessage(local.db, sessionId, { localId: 'bug27-35', text: 'preflight check' }, {
    now: 2, runEpoch: local.runEpoch, deterministic: true, desktop: false, maxPromptBytes: 100_000,
  })
  const task = claimTask(local.db, sessionId, 'worker', local.runEpoch, 2)!
  const progress = createTurnProgress(projectTurnV1(task), local.events)
  cleanups.push(() => progress.stop())
  const mounted = local.broker.mount(task, local.broker.connectorAccess(), progress, local.lifetime.signal)
  cleanups.push(() => mounted.revoke())
  const server = mounted.servers.find(({ name }) => name === connectorServerName(draft.id))!
  if (!('headers' in server)) throw new Error('missing server')
  const send = (method: string, params: object = {}, id = 1) => fetch(server.url, {
    method: 'POST',
    headers: { authorization: server.headers[0]!.value, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: method.startsWith('notifications/') ? undefined : id, method, params }),
  })
  await send('initialize', { protocolVersion: '2025-06-18' }, 1)
  await send('notifications/initialized')

  const pendingPerms: Array<{ id: string; turnId: string }> = []
  const sub = local.events.subscribe((frame) => {
    if (frame.type === 'permission.updated' && frame.permission.status === 'pending') {
      pendingPerms.push({ id: frame.permission.id, turnId: frame.permission.turnId })
    }
  }, 'active', () => true, 2)
  try {
    // Breaking schema change on version='latest' (same version!) -> preflight rejects BEFORE permission card
    remote.setToolOverride('GITHUB_CREATE_AN_ISSUE', {
      version: 'latest',
      input_parameters: {
        owner: { type: 'string', required: true },
        repo: { type: 'string', required: true },
        title: { type: 'number', required: true },
      },
    })
    const drifted = await send('tools/call', {
      name: 'GITHUB_CREATE_AN_ISSUE',
      arguments: { repository: 'fixture' },
    }, 2)
    expect(drifted.status).toBe(200)
    const driftedJson = await drifted.json() as { result: { isError: boolean; content: Array<{ text: string }> } }
    expect(driftedJson.result.isError).toBe(true)
    expect(driftedJson.result.content[0]?.text).toContain('tool_schema_changed')
    expect(pendingPerms).toHaveLength(0)
    expect(local.db.prepare('SELECT status FROM operation_receipts WHERE turn_id = ?').all(task.id)).toEqual([])

    // BUG-35: upstream business rejection on valid schema surfaces 422 composio_tool_failed + sanitized detail
    remote.setToolOverride('GITHUB_CREATE_AN_ISSUE', {
      version: 'latest',
      executeResult: { status: 400, body: { error: { message: 'Missing required assignee_login' } } },
    })
    await apps.composio.sync(draft.id)
    apps.composio.grant(draft.id, { tools: [{ name: 'GITHUB_CREATE_AN_ISSUE', granted: true, access: 'write' }] })
    const session2Id = createSession(local.db, 'bug27-35-biz', 3).id
    admitPrimaryMessage(local.db, session2Id, { localId: 'bug27-35-biz', text: 'biz failure check' }, {
      now: 3, runEpoch: local.runEpoch, deterministic: true, desktop: false, maxPromptBytes: 100_000,
    })
    const task2 = claimTask(local.db, session2Id, 'worker', local.runEpoch, 3)!
    const progress2 = createTurnProgress(projectTurnV1(task2), local.events)
    cleanups.push(() => progress2.stop())
    const mounted2 = local.broker.mount(task2, local.broker.connectorAccess(), progress2, local.lifetime.signal)
    cleanups.push(() => mounted2.revoke())
    const server2 = mounted2.servers.find(({ name }) => name === connectorServerName(draft.id))!
    if (!('headers' in server2)) throw new Error('missing server2')
    const send2 = (method: string, params: object = {}, id = 1) => fetch(server2.url, {
      method: 'POST',
      headers: { authorization: server2.headers[0]!.value, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: method.startsWith('notifications/') ? undefined : id, method, params }),
    })
    await send2('initialize', { protocolVersion: '2025-06-18' }, 1)
    await send2('notifications/initialized')
    const bizCall = send2('tools/call', {
      name: 'GITHUB_CREATE_AN_ISSUE',
      arguments: { repository: 'fixture' },
    }, 2)
    await expect.poll(() => pendingPerms.length).toBe(1)
    await local.permissions.resolve(pendingPerms[0]!.id, { outcome: 'selected', optionId: 'allow_once' })
    const bizRes = await bizCall
    expect(bizRes.status).toBe(200)
    const bizJson = await bizRes.json() as { result: { isError: boolean; content: Array<{ text: string }> } }
    expect(bizJson.result.isError).toBe(true)
    expect(bizJson.result.content[0]?.text).toContain('composio_tool_failed')
    expect(bizJson.result.content[0]?.text).toContain('Missing required assignee_login')
  } finally {
    sub.close()
  }
})

it('upgrades legacy SQLite Composio records without wiping Radar watches, backfill, or Router privacy digest', async () => {
  const local = await fixture()
  const remote = await composioBrokerFixture()
  cleanups.push(remote.close)
  remote.setExtraTools(['GITHUB_LIST_STARRED_REPOSITORIES_FOR_AUTH_USER'])
  remote.setToolOverride('GITHUB_LIST_STARRED_REPOSITORIES_FOR_AUTH_USER', {
    annotations: { readOnlyHint: true },
    output_parameters: { items: { type: 'array' }, nested: { type: 'object', properties: { a: { type: 'string' } } } },
  })
  const apps = createApps({ db: local.db, vault: local.vault, broker: local.broker, outbound: local.outbound, events: local.events },
    redirectUri, local.upstream.url, remote.url)
  const draft = apps.composio.create({ toolkit: 'github', label: 'Legacy Radar GitHub' })
  const link = await apps.composio.connect(draft.id)
  await apps.complete(remote.callback(link.authorizeUrl).href)

  // Strip schemaHash & ambientIdentity to simulate a pre-upgrade SQLite record
  const [stored] = listAppRecords(local.db, 'composio') as Array<{ tools: Array<Record<string, unknown>> } & Record<string, unknown>>
  saveAppRecord(local.db, 'composio', draft.id, {
    ...stored,
    tools: stored!.tools.map(({ schemaHash: _s, ambientIdentity: _a, ...legacyTool }) => legacyTool),
  })

  // Reload apps + gatewayAmbient on the legacy DB row
  const reloaded = createApps({ db: local.db, vault: local.vault, broker: local.broker, outbound: local.outbound, events: local.events },
    redirectUri, local.upstream.url, remote.url)
  const sessionId = initializePrimary(local.db, 1)
  const ambient = gatewayAmbient({
    db: local.db, events: local.events, vault: local.vault, outbound: local.outbound, sessionId,
    composio: reloaded.composio, signal: local.lifetime.signal, wake: () => {}, quota: async () => undefined,
    credentials: [canary], options: { now: () => 100 },
  })
  cleanups.push(ambient.close)
  const [grantInvite] = ambient.list().grants
  ambient.grant(grantInvite!.id, { action: 'approve_with_backfill', grantGeneration: grantInvite!.grantGeneration })
  const activeGrant = getAmbientGrant(local.db, grantInvite!.id)!
  const watch = ambient.createWatch(activeGrant.id, 'Compiler releases', { entityKind: 'news', query: 'Compiler releases' })
  local.db.prepare('UPDATE ambient_source_grants SET ingest_claim_token = ?, ingest_claim_until_ms = ? WHERE id = ?')
    .run('claim-tok', 999_999, activeGrant.id)

  const beforeRow = local.db.prepare('SELECT tool_versions_json, grant_generation, ingest_claim_token, backfill_json FROM ambient_source_grants WHERE id = ?').get(activeGrant.id)
  const beforeRouter = routerRadarPermissions(local.db, 100)
  const beforeRevision = routerAmbientRevision(local.db)
  expect(beforeRouter).toHaveLength(1)

  // Pure version bump on legacy record must NOT mark schemaChanged or alter Radar / Router digest
  remote.setVersion('20251104_00')
  const synced = await reloaded.composio.sync(draft.id)
  expect(synced.tools.find(({ name }) => name === 'GITHUB_LIST_STARRED_REPOSITORIES_FOR_AUTH_USER')).toMatchObject({
    schemaChanged: false, granted: true,
  })
  const afterRow = local.db.prepare('SELECT tool_versions_json, grant_generation, ingest_claim_token, backfill_json FROM ambient_source_grants WHERE id = ?').get(activeGrant.id)
  expect(afterRow).toEqual(beforeRow)
  expect(routerRadarPermissions(local.db, 100)).toEqual(beforeRouter)
  expect(routerAmbientRevision(local.db)).toBe(beforeRevision)
  expect(ambient.list().watches.map(({ id }) => id)).toEqual([watch.id])

  // Real nested outputSchema change on the upgraded record IS detected as schemaChanged
  remote.setVersion('20251105_00')
  remote.setToolOverride('GITHUB_LIST_STARRED_REPOSITORIES_FOR_AUTH_USER', {
    annotations: { readOnlyHint: true },
    output_parameters: { items: { type: 'array' }, nested: { type: 'object', properties: { b: { type: 'number' } } } },
  })
  const broken = await reloaded.composio.sync(draft.id)
  expect(broken.tools.find(({ name }) => name === 'GITHUB_LIST_STARRED_REPOSITORIES_FOR_AUTH_USER')?.schemaChanged).toBe(true)
})

it('discards in-flight sync discovery when disconnecting or locking the vault concurrently', async () => {
  const { local, remote, apps, accountId, mountSession } = await setupManagedComposioMountFixture()
  const session = await mountSession('race-disconnect')
  remote.setVersion('20251104_00')

  const gate = Promise.withResolvers<void>()
  const arrived = remote.delayNextTools(gate.promise)
  const callPromise = session.send('tools/call', { name: 'GITHUB_GET_A_REPOSITORY', arguments: { repository: 'fixture' } })
  await arrived
  await apps.composio.disconnect(accountId)
  gate.resolve()
  const res = await callPromise
  const payload = await res.json() as { result: { isError: boolean; content: Array<{ text: string }> } }
  expect(payload.result).toEqual({
    isError: true,
    content: [{ type: 'text', text: 'HTTP 409: tool_version_changed' }],
  })
  expect(apps.composio.list().accounts[0]).toMatchObject({ id: accountId, status: 'reconnect_required', tools: [] })

  // Also test vault lock during in-flight sync
  const local2 = await fixture()
  const remote2 = await composioBrokerFixture()
  cleanups.push(remote2.close)
  const apps2 = createApps({ db: local2.db, vault: local2.vault, broker: local2.broker, outbound: local2.outbound, events: local2.events },
    redirectUri, local2.upstream.url, remote2.url)
  const draft2 = apps2.composio.create({ toolkit: 'github', label: 'VaultLock' })
  const link2 = await apps2.composio.connect(draft2.id)
  await apps2.complete(remote2.callback(link2.authorizeUrl).href)
  const beforeLock = listAppRecords(local2.db, 'composio')
  remote2.setVersion('20251104_00')
  const gate2 = Promise.withResolvers<void>()
  const arrived2 = remote2.delayNextTools(gate2.promise)
  const syncPromise = apps2.composio.sync(draft2.id)
  await arrived2
  writeFileSync(join(local2.directory, 'keys.json'), '{"invalid":true}', { mode: 0o600 })
  expect(local2.vault.status().status).toBe('locked')
  gate2.resolve()
  await expect(syncPromise).rejects.toThrow(/apps_connection_changed|vault_locked/u)
  expect(listAppRecords(local2.db, 'composio')).toEqual(beforeLock)
})
