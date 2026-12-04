import { checkLatestReopen, removeContextSchema, removeRoutineSchema } from './support/schema.ts'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { projectTurnV1 } from '@hachimi/protocol'
import { listAppRecords, saveAppRecord } from '../src/db/apps.ts'
import { openDatabase } from '../src/db/database.ts'
import { findOauth } from '../src/db/oauth-transactions.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask } from '../src/db/primary-tasks.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createOutboundHttp } from '../src/security/outbound-http.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { createApps } from '../src/services/apps.ts'
import { createAppsOauth } from '../src/services/apps-oauth.ts'
import { dispatchWorkbench } from '../src/services/broker-workbench.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createMcpBroker } from '../src/services/mcp-broker.ts'
import { parseMcpDraft } from '../src/services/mcp-draft-parser.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createTurnProgress } from '../src/services/turn-progress.ts'
import { createWorkbenchTools } from '../src/services/workbench-tools.ts'
import { appsUpstream, canary, redirectUri, sampleKey, trialRead, trialWrite } from '../../../tools/hachimi-ctl/tests/support/apps-upstream.ts'
import { tlsFixture } from './support/tls.ts'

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
  return { ...createApps({ db, vault, broker, outbound }, redirectUri, upstream.url), db, upstream, broker, directory, events, permissions, lifetime, runEpoch }
}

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
    expect.objectContaining({ name: write, access: 'read', granted: true, schemaChanged: true }),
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
  const tools = createWorkbenchTools(stubProactivity, apps, sessionId, events)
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
  const { composio, upstream, db, events, permissions, lifetime, runEpoch } = apps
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
  const tools = createWorkbenchTools(stubProactivity, apps, sessionId, events)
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
  const tools = createWorkbenchTools(stubProactivity, recovered, sessionId, events)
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
