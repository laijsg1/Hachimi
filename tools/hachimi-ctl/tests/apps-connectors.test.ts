import { readFile } from 'node:fs/promises'
import { request } from 'node:http'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { appOauthStartSchema, composioAccountSchema, composioAppsSchema, mcpAppSchema, mcpToolBytes } from '@hachimi/protocol'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { handbackDefinition } from '../../../apps/server/src/services/broker-handback.ts'
import { auditAmbientScenario } from './support/ambient-scenario.ts'
import { appsUpstream, canary, projectedRead, projectedWrite, redirectUri, sampleKey, trialRead, trialWrite } from './support/apps-upstream.ts'
import { answerApns, localApns } from './support/apns.ts'
import { appsGateway } from './support/apps-gateway.ts'
import { gate, workbenchFixture } from './support/workbench.ts'

const wait = { timeout: 10_000 }
type Fixture = Awaited<ReturnType<typeof workbenchFixture>>
let fixture: Fixture
let upstream: Awaited<ReturnType<typeof appsUpstream>>
let apns: Awaited<ReturnType<typeof localApns>>
let output: string
const allow = { outcome: 'selected', optionId: 'allow_once' }

beforeEach(async () => {
  output = ''
  apns = await localApns((_request, stream) => answerApns(stream, 200))
  upstream = await appsUpstream()
  fixture = await workbenchFixture(apns.url)
})

afterEach(async () => {
  await fixture.close()
  await upstream.close()
  await apns.close()
})

async function start(scenario: object) {
  const options = await appsGateway(fixture.isolation.root, upstream.url)
  await fixture.start(scenario, { ...options, onOutput: (chunk) => { output += chunk } })
}

function call(name: string, expectText: string, args?: object, capture = false) {
  return { type: 'mcp_call', name, expect: expectText, arguments: args, capture }
}

async function json(path: string, method: string, body?: object, status = 200) {
  const response = await fixture.api(path, method, body)
  expect(response.status).toBe(status)
  return response.json()
}

async function remote(credential = false) {
  const body = { label: 'Remote fixture', endpoint: upstream.endpoint,
    ...(credential && { credential: { header: 'Authorization', value: 'Bearer ' + canary } }) }
  const draft = mcpAppSchema.parse(await json('apps/mcp', 'POST', body, 201))
  expect(draft.enabled).toBe(false)
  const path = 'apps/mcp/' + draft.id
  const tested = mcpAppSchema.parse(await json(path + '/test', 'POST'))
  expect(tested.tools.every(({ granted }) => granted)).toBe(true)
  await json(path, 'PATCH', { enabled: true })
  return path
}

function executed() {
  return upstream.requests.filter(({ path, body }) => path.startsWith('/api/v3.1/tools/execute/')
    || (path === '/mcp' && body.includes('"method":"tools/call"')))
}

async function pending() {
  const get = async () => (await fixture.bootstrap()).pendingPermissions[0]
  await expect.poll(get, wait).toBeDefined()
  return (await get())!
}

async function completed(router: string) {
  await expect.poll(async () => (await fixture.workerFor(router)).executionStatus, wait).toBe('completed')
}

function browserCallback(url: URL) {
  return new Promise<Response>((resolve, reject) => {
    request(fixture.url() + url.pathname + url.search, { headers: { host: url.host, 'x-forwarded-proto': 'https' } }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (part: Buffer) => chunks.push(part))
      response.on('error', reject)
      response.on('end', () => resolve(new Response(Buffer.concat(chunks), {
        status: response.statusCode, headers: Object.fromEntries(Object.entries(response.headers)
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
      })))
    }).on('error', reject).end()
  })
}

it('executes projected MCP reads and approved writes exactly once, with zero canary leaks across seven artifact surfaces', async () => {
  await start({ steps: [], variants: [
    { channel: 'worker', startsWith: 'exercise', steps: [
      call('read_record', projectedRead, {}, true),
      call('error_record', 'HTTP 500: [已隐藏]', {}, true),
      call('redirect_record', 'apps_mcp_upstream_failed', {}, true),
      call('write_record', projectedWrite, { name: 'approved' }, true),
    ] },
    { channel: 'worker', startsWith: 'revoke', steps: [gate('mounted'), call('read_record', 'HTTP 401')] },
    { channel: 'worker', startsWith: 'disconnected', steps: [call('read_record', 'mcp_tool_unavailable')] },
  ] })
  const parse = await json('apps/mcp/parse-draft', 'POST', { text: upstream.endpoint })
  expect(parse).toMatchObject({ endpoint: upstream.endpoint, enabled: false })
  const path = await remote(true)
  await json(path + '/tools', 'PATCH', { tools: ['read_record', 'write_record', 'error_record', 'redirect_record'].map((name) => ({ name, granted: true })) })
  const v1 = await fixture.socket(1, 'background')
  const v2 = await fixture.socket(2, 'background')
  expect((await fixture.api('push-tokens', 'POST', { token: 'test-device' })).status).toBe(204)
  const { turn } = await fixture.send('exercise', 'exercise connector')
  const permission = await pending()
  expect(permission.targetSummary).toContain('Remote fixture')
  expect(executed()).toHaveLength(3)
  const approvalPath = 'permissions/' + permission.id + '/resolve'
  expect((await Promise.all([fixture.api(approvalPath, 'POST', allow), fixture.api(approvalPath, 'POST', allow)]))
    .map(({ status }) => status).sort()).toEqual([200, 409])
  await completed(turn.id)
  expect(executed()).toHaveLength(4)
  expect(executed().every(({ authorization }) => authorization === 'Bearer ' + canary)).toBe(true)
  await expect.poll(() => JSON.stringify(apns.requests), wait).toContain('"kind":"done"')
  expect(JSON.stringify(apns.requests)).toContain('"kind":"permission"')
  expect(upstream.requests.some(({ path }) => path.startsWith('/never'))).toBe(false)

  const { turn: revoked } = await fixture.send('revoke', 'revoke connector')
  await expect.poll(() => fixture.reached('mounted'), wait).toBe(true)
  await json(path + '/tools', 'PATCH', { tools: [{ name: 'read_record', granted: false }] })
  const beforeRelease = upstream.requests.length
  await fixture.release('mounted')
  await completed(revoked.id)
  expect(upstream.requests).toHaveLength(beforeRelease)
  expect((await fixture.api(path + '/disconnect', 'POST')).status).toBe(204)
  const { turn: disconnected } = await fixture.send('disconnected', 'disconnected connector')
  await completed(disconnected.id)
  expect(upstream.requests).toHaveLength(beforeRelease)

  const messages = (await fixture.bootstrap()).tailMessages
  const reports = messages.flatMap(({ attachments }) => attachments).filter(({ name }) => /^(read_record|error_record|write_record|redirect_record)\.txt$/u.test(name))
  expect(reports).toHaveLength(4)
  const read = (path: string) => readFile(path)
  const root = fixture.isolation.root
  const database = fixture.isolation.database
  using db = openDatabase(database)
  const backup = join(root, 'backup.sqlite')
  db.prepare('VACUUM INTO ?').run(backup)
  const reportBodies = await Promise.all(reports.map(async ({ url }) => {
    const response = await fetch(fixture.url() + url, { headers: fixture.headers })
    expect(response.status).toBe(200)
    return response.text()
  }))
  expect(reportBodies).toEqual(expect.arrayContaining([projectedRead, projectedWrite, 'apps_mcp_upstream_failed']))
  const wire = await read(join(root, 'agy-acp-wire.jsonl'))
  const rawStderr = await read(join(root, 'agy-acp-wire.jsonl.stderr'))
  const wal = await read(database + '-wal')
  expect(wire.toString()).toContain('agent_message_chunk')
  expect(wire.toString()).toContain('apps_mcp_upstream_failed')
  await fixture.stop()
  const stderr = await read(join(root, 'agy-stderr.log'))
  expect(rawStderr.toString()).toContain(projectedRead)
  expect(stderr.toString()).toMatch(/"stderrBytes":[1-9]/u)
  expect(wal.length).toBeGreaterThan(0)
  expect(v1.frames.some((event) => event.type === 'message.created' && event.message.text.includes('apps_mcp_upstream_failed'))).toBe(true)
  expect(v2.frames.some((event) => event.type === 'message.created' && event.message.text.includes('apps_mcp_upstream_failed'))).toBe(true)
  const surfaces = {
    acp: [wire], database: [await read(database), wal], ws: [JSON.stringify([v1.rawFrames, v2.rawFrames])],
    apns: [JSON.stringify(apns.requests)], reports: reportBodies, backup: [await read(backup)], stderr: [rawStderr, stderr, output],
  }
  for (const [surface, artifacts] of Object.entries(surfaces)) {
    for (const artifact of artifacts) expect(Buffer.from(artifact).includes(canary), surface).toBe(false)
  }
}, 30_000)

it('opens the Composio catalog on key setup and pins accounts through approved writes and independent revocation', async () => {
  await start({ steps: [], variants: [
    { channel: 'worker', startsWith: 'trial', steps: [call(trialRead, projectedRead), call(trialWrite, projectedWrite, { repository: 'test' })] },
    { channel: 'worker', startsWith: 'after disconnect', steps: [call(trialRead, 'mcp_tool_unavailable')] },
    { channel: 'worker', startsWith: 'different account', steps: [call(trialRead, projectedRead)] },
  ] })
  expect((await fixture.api('apps/composio/key', 'POST', { key: sampleKey })).status).toBe(204)

  async function connect(label: string) {
    const account = composioAccountSchema.parse(await json('apps/composio/accounts', 'POST', { label, toolkit: 'github' }, 201))
    const path = 'apps/composio/accounts/' + account.id
    await json(path + '/connect', 'POST')
    await json('apps/oauth/complete', 'POST', { callbackUrl: upstream.composioCallback().href })
    const synced = composioAppsSchema.parse(await json('apps/composio', 'GET')).accounts.find(({ id }) => id === account.id)
    expect(synced?.tools).toMatchObject([{ name: trialRead, access: 'read', granted: true },
      { name: trialWrite, access: 'write', granted: false }, { name: 'GITHUB_GET_AN_ISSUE', access: 'read', granted: true }])
    return { path, id: account.id }
  }

  const first = await connect('工作 GitHub')
  await json(first.path + '/tools', 'PATCH', { tools: [{ name: trialWrite, granted: true }] })
  const { turn } = await fixture.send('trial', 'trial toolkit')
  const permission = await pending()
  expect(permission.targetSummary).toContain('工作 GitHub')
  expect(executed()).toHaveLength(1)
  expect(composioAppsSchema.parse(await json('apps/composio', 'GET')).catalogUnlocked).toBe(true)
  expect((await fixture.api('permissions/' + permission.id + '/resolve', 'POST', allow)).status).toBe(200)
  await completed(turn.id)
  expect(executed().map(({ body }) => JSON.parse(body).connected_account_id)).toEqual(['ca_fixture_1', 'ca_fixture_1'])
  const status = composioAppsSchema.parse(await json('apps/composio', 'GET'))
  expect(status.catalogUnlocked).toBe(true)
  expect(JSON.stringify(status)).not.toContain(sampleKey)
  await json(first.path + '/disconnect', 'POST')
  const net = upstream.requests.length
  const { turn: disabled } = await fixture.send('disabled', 'after disconnect')
  await completed(disabled.id)
  expect(upstream.requests).toHaveLength(net)
  await connect('个人 GitHub')
  const { turn: sibling } = await fixture.send('sibling', 'different account')
  await completed(sibling.id)
  expect(executed().map(({ body }) => JSON.parse(body).connected_account_id)).toEqual(['ca_fixture_1', 'ca_fixture_1', 'ca_fixture_2'])
  expect(upstream.closed).toEqual(['ca_fixture_1'])
}, 30_000)

it('routes only exact unauthenticated GET OAuth callbacks and arbitrates GET and POST replay together', async () => {
  await start({ steps: [] })
  const path = await remote()
  const next = async () => {
    const start = appOauthStartSchema.parse(await json(path + '/oauth/start', 'POST'))
    return upstream.mcpCallback(start.authorizeUrl)
  }
  const callback = await next()
  expect(callback.origin + callback.pathname).toBe(redirectUri)
  const sameHeaders = { host: callback.host, 'x-forwarded-proto': 'https' }
  expect((await fetch(fixture.url() + callback.pathname + '/', { headers: sameHeaders })).status).toBe(404)
  expect((await fetch(fixture.url() + callback.pathname, { headers: sameHeaders, method: 'POST' })).status).toBe(404)
  const first = await browserCallback(callback)
  expect(first.status).toBe(200)
  expect(first.headers.get('cache-control')).toBe('no-store')
  expect(first.headers.get('referrer-policy')).toBe('no-referrer')
  expect(await first.text()).toContain('App Authorization Complete')
  expect((await browserCallback(callback)).status).toBe(400)
  expect((await fixture.api('apps/oauth/complete', 'POST', { callbackUrl: callback.href })).status).toBe(400)
  const nextCallback = await next()
  const both = await Promise.all([browserCallback(nextCallback), fixture.api('apps/oauth/complete', 'POST', { callbackUrl: nextCallback.href })])
  expect(both.map(({ status }) => status).sort()).toEqual([200, 400])
  expect(upstream.tokenRequests).toHaveLength(2)
}, 25_000)

it('keeps ambient array output free of seven sentinels across the connector scenario artifacts', auditAmbientScenario, 60_000)

it('configures custom MCP and reads a public URL from the main worker without Dot cards', async () => {
  await start({ steps: [] })
  const draft = mcpAppSchema.parse(await json('apps/mcp', 'POST', { text: upstream.endpoint }, 201))
  await fixture.stop()
  const local = (name: string, args: object) => ({ type: 'mcp_call', server: 'hachimi_workbench', name, arguments: args, expectPrefix: '{' })
  await start({ steps: [
    local('add_mcp_server', { text: upstream.endpoint }),
    local('test_mcp_server', { id: draft.id }),
    local('set_mcp_enabled', { id: draft.id, enabled: true }),
    local('grant_mcp_tools', { id: draft.id, grants: { tools: [{ name: 'read_record', granted: true }] } }),
    { type: 'permission', toolCall: { toolCallId: 'public-fetch', kind: 'fetch', name: 'read_url_content', title: 'Read public URL' },
      options: [{ optionId: 'read', kind: 'allow_once', name: 'Read once' }], expect: { outcome: 'selected', optionId: 'read' } },
  ] })
  const { turn } = await fixture.send('configure', 'Configure and read')
  await completed(turn.id)
  const { servers } = await json('apps/mcp', 'GET')
  expect(servers).toHaveLength(2)
  expect(servers).toContainEqual(expect.objectContaining({ id: draft.id, enabled: true, tools: expect.arrayContaining([
    expect.objectContaining({ name: 'read_record', granted: true }),
  ]) }))
  using db = openDatabase(fixture.isolation.database)
  expect(db.prepare('SELECT count(*) AS n FROM permission_requests').get()).toEqual({ n: 0 })
}, 20_000)

it('default-grants unseen Composio reads and mounts all authorized tools above a 48 KB catalog', async () => {
  const read = 'LINEAR_LIST_TEAM_ISSUES'
  const remove = 'LINEAR_DELETE_ISSUE'
  const send = 'GMAIL_SEND_EMAIL'
  const otherReads = ['CALENDAR_GET_UPCOMING_EVENTS', 'NOTION_SEARCH_WORKSPACE']
  const filler = Array.from({ length: 16 }, (_, i) => ({
    slug: 'LINEAR_LIST_BACKLOG_SEC_' + i, description: 'λ'.repeat(4000),
  }))
  upstream.composioTools.set('linear', [...filler, { slug: read }, { slug: remove }])
  upstream.composioTools.set('gmail', [{ slug: send }])
  upstream.composioTools.set('calendar', [{ slug: otherReads[0]! }])
  upstream.composioTools.set('notion', [{ slug: otherReads[1]! }])
  await start({ steps: [
    call(read, projectedWrite),
    call(filler.at(-1)!.slug, projectedWrite),
    call(remove, projectedWrite),
    call(send, projectedWrite),
  ] })
  expect((await fixture.api('apps/composio/key', 'POST', { key: sampleKey })).status).toBe(204)
  for (const [toolkit, name] of [['linear', read], ['gmail', send], ['calendar', otherReads[0]], ['notion', otherReads[1]]] as const) {
    const account = composioAccountSchema.parse(await json('apps/composio/accounts', 'POST', { toolkit, label: toolkit }, 201))
    const path = 'apps/composio/accounts/' + account.id
    await json(path + '/connect', 'POST')
    await json('apps/oauth/complete', 'POST', { callbackUrl: upstream.composioCallback().href })
    const synced = composioAppsSchema.parse(await json('apps/composio', 'GET')).accounts.find(({ id }) => id === account.id)
    expect(synced?.tools).toContainEqual(expect.objectContaining({ name, access: toolkit === 'gmail' ? 'write' : 'read', granted: toolkit !== 'gmail' }))
    if (toolkit === 'linear' || toolkit === 'gmail') {
      const write = toolkit === 'linear' ? remove : send
      expect(synced?.tools).toContainEqual(expect.objectContaining({ name: write, access: 'write', granted: false }))
      await json(path + '/tools', 'PATCH', { tools: [{ name: write, granted: true }] })
    }
  }
  const { budget } = composioAppsSchema.parse(await json('apps/composio', 'GET'))
  expect(budget.bytes).toBeGreaterThan(48_000)
  const { turn } = await fixture.send('relevance', 'List Linear team issues, delete a Linear issue, and send Gmail email')
  for (const [index, action] of [remove, send].entries()) {
    const current = async () => (await fixture.bootstrap()).pendingPermissions.find((item) => item.action === action)
    await expect.poll(current, wait).toBeDefined()
    const permission = (await current())!
    expect(executed()).toHaveLength(index + 2)
    expect(await (await fixture.api('permissions/' + permission.id + '/resolve', 'POST', allow)).json()).toMatchObject({ status: 'approved' })
  }
  await completed(turn.id)
  expect(executed().map(({ path }) => path.split('/').at(-1))).toEqual([read, filler.at(-1)!.slug, remove, send])
  const manifest = JSON.parse(await readFile(join(fixture.isolation.root, 'dump.json.mcp'), 'utf8'))
  expect(manifest.visible).toContainEqual(expect.stringMatching(/^mcp_hachimi_handback_.*handback_to_router$/u))
  expect(manifest.bytes - mcpToolBytes(handbackDefinition)).toBeGreaterThan(48_000)
  expect(manifest.hidden).toEqual([])
  using db = openDatabase(fixture.isolation.database)
  expect(db.prepare('SELECT action, status FROM permission_requests ORDER BY rowid').all()).toEqual([
    { action: remove, status: 'approved' }, { action: send, status: 'approved' },
  ])
}, 25_000)
