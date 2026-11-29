import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import type { IncomingMessage, Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { createComposioClient } from '../src/composio.ts'
import { createHandler } from '../src/handler.ts'
import { createBrokerServer } from '../src/main.ts'
import { openStore } from '../src/db/store.ts'

const allowedOrigin = 'https://gateway.example.test'
const toolkit = {
  slug: 'github', name: 'GitHub', meta: { description: 'Manage repositories', logo: 'https://example.test/logo.png' },
  auth_schemes: ['oauth2', 'api_key'], composio_managed_auth_schemes: ['oauth2'],
}
const tool = {
  slug: 'GITHUB_GET_A_REPOSITORY', name: 'Get a repository', toolkit: { slug: 'github' },
  input_parameters: { repo: { type: 'string', required: true } }, version: '20250905_00',
  output_parameters: { type: 'object', properties: { name: { type: 'string' } } },
  tags: ['readOnlyHint'], annotations: { destructiveHint: false },
}
const foreignTool = { ...tool, slug: 'SLACK_SEND_MESSAGE', toolkit: { slug: 'slack' } }

type Call = { method: string; url: URL; body: unknown }
type UpstreamReply = { status?: number; body?: unknown; headers?: Record<string, string> }

async function listen(server: Server, t: TestContext) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  }))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return 'http://127.0.0.1:' + address.port
}

async function bodyOf(request: IncomingMessage) {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString()) as unknown : undefined
}

function write(reply: UpstreamReply) {
  return {
    status: reply.status ?? 200,
    headers: { 'content-type': 'application/json', ...reply.headers },
    body: reply.body === undefined ? undefined : JSON.stringify(reply.body),
  }
}

async function fixture(t: TestContext, options: {
  registrationClosed?: boolean
  configured?: boolean
  reply?: (call: Call, sentinel: string) => UpstreamReply | undefined
} = {}) {
  const sentinel = randomBytes(32).toString('hex')
  const calls: Call[] = []
  const accounts = new Map<string, { id: string; user_id: string; toolkit: { slug: string }; status: string }>()
  function upstream(call: Call): UpstreamReply {
    const path = call.url.pathname
    const override = options.reply?.(call, sentinel)
    if (override) return override
    if (path === '/api/v3/toolkits') return { body: { items: [toolkit] } }
    if (path === '/api/v3/tool_router/session') {
      const input = call.body as { user_id: string }
      return { status: 201, body: { config: { user_id: input.user_id }, session_id: 'trs_test' } }
    }
    if (path === '/api/v3/tool_router/session/trs_test/link') {
      return { status: 201, body: {
        connected_account_id: 'ca_new', redirect_url: 'https://connect.composio.dev/link/example', link_token: 'omit-me',
      } }
    }
    if (path === '/api/v3/connected_accounts') {
      return { body: { items: [...accounts.values()].map((account) => ({ ...account, state: { token: 'hidden' } })) } }
    }
    if (path.startsWith('/api/v3/connected_accounts/')) {
      const id = path.split('/').pop() ?? ''
      if (call.method === 'DELETE') return { status: accounts.delete(id) ? 204 : 404 }
      const account = accounts.get(id)
      return account ? { body: { ...account, data: { access_token: 'hidden' } } } : { status: 404 }
    }
    if (path === '/api/v3/tools') {
      const body = call.url.searchParams.has('cursor') ? { items: [foreignTool] } : { items: [tool], next_cursor: 'page-2' }
      return { body }
    }
    if (path === '/api/v3/tools/' + tool.slug) return { body: tool }
    if (path === '/api/v3/tools/' + foreignTool.slug) return { body: foreignTool }
    if (path === '/api/v3/tools/execute/' + tool.slug) return { body: { successful: true, data: { name: 'hachimi' } } }
    return { status: 404 }
  }

  const upstreamBase = await listen(createServer(async (request, response) => {
    if (request.headers['x-api-key'] !== sentinel) {
      response.writeHead(401).end()
      return
    }
    const call = { method: request.method ?? '', url: new URL(request.url ?? '', 'http://mock'), body: await bodyOf(request) }
    calls.push(call)
    const reply = write(upstream(call))
    response.writeHead(reply.status, reply.headers).end(reply.body)
  }), t)

  const directory = await mkdtemp(join(tmpdir(), 'hachimi-composio-'))
  const databasePath = join(directory, 'broker.sqlite')
  let store = openStore(databasePath)
  t.after(async () => {
    store.close()
    await rm(directory, { recursive: true, force: true })
  })
  const base = await listen(createBrokerServer(createHandler({
    store: {
      insert: (...args) => store.insert(...args),
      authenticate: (...args) => store.authenticate(...args),
    },
    composio: createComposioClient(options.configured === false ? undefined : sentinel, upstreamBase + '/api/v3'),
    registrationClosed: options.registrationClosed,
    allowedOrigins: new Set([allowedOrigin]),
  })), t)
  function send(path: string, options: RequestInit & { token?: string; json?: unknown } = {}) {
    const { token, json, headers: extra, ...request } = options
    const headers = new Headers(extra)
    if (token) headers.set('authorization', 'Bearer ' + token)
    if (json !== undefined) headers.set('content-type', 'application/json')
    return fetch(base + path, { body: json === undefined ? undefined : JSON.stringify(json), ...request, headers })
  }
  async function register() {
    const response = await send('/v1/installations', { method: 'POST' })
    assert.equal(response.status, 201)
    return await response.json() as { installationId: string; token: string }
  }
  async function connectOwner() {
    const installation = await register()
    const response = await send('/v1/accounts/connect', { method: 'POST', token: installation.token, json: { toolkit: 'github' } })
    assert.equal(response.status, 201)
    await response.json()
    const session = calls.findLast((call) => call.url.pathname.endsWith('/tool_router/session'))
    assert.ok(session)
    const { user_id } = session.body as { user_id: string }
    return { ...installation, userId: user_id }
  }
  return {
    base, calls, accounts, send, register, connectOwner,
    async reopen() {
      store.close()
      store = openStore(databasePath)
      return readFile(databasePath)
    },
  }
}

function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

test('registration mints independent tokens, stores only SHA-256, and survives a database reopen', async (t) => {
  const api = await fixture(t)
  const health = await api.send('/health')
  assert.deepEqual(await health.json(), { status: 'ok', configured: true })
  const a = await api.register()
  const b = await api.register()
  assert.equal(/^[a-f0-9]{64}$/u.test(a.token), true)
  assert.equal(a.token === b.token, false)
  assert.notEqual(a.installationId, b.installationId)
  const database = await api.reopen()
  assert.equal(database.includes(a.token), false)
  assert.equal(database.includes(b.token), false)
  assert.equal(database.includes(sha256(a.token)), true)
  const me = await api.send('/v1/me', { token: a.token })
  assert.equal(me.status, 200)
  assert.equal(me.headers.get('cache-control'), 'no-store')
  const identity = await me.json() as { installationId: string; userDigest: string }
  assert.equal(identity.installationId, a.installationId)
  assert.match(identity.userDigest, /^[a-f0-9]{64}$/u)
  assert.deepEqual(Object.keys(identity).sort(), ['installationId', 'userDigest'])
  const another = await api.send('/v1/me', { token: b.token })
  assert.notEqual((await another.json() as { userDigest: string }).userDigest, identity.userDigest)
})

test('rejects missing, malformed, duplicate, and unknown bearer tokens before upstream requests', async (t) => {
  const api = await fixture(t)
  const { token } = await api.register()
  for (const authorization of [undefined, 'Basic ' + token, 'Bearer 0123', 'Bearer ' + '0'.repeat(64), 'Bearer ' + token + ', Bearer ' + token]) {
    const headers = new Headers()
    if (authorization) headers.set('authorization', authorization)
    const response = await api.send('/v1/toolkits', { headers })
    assert.equal(response.status, 401)
    assert.equal(response.headers.get('www-authenticate'), 'Bearer')
    assert.deepEqual(await response.json(), { error: 'unauthorized' })
  }
  assert.equal(api.calls.length, 0)
})

test('reports missing configuration, and closed mode rejects registration', async (t) => {
  const closed = await fixture(t, { configured: false, registrationClosed: true })
  assert.deepEqual(await (await closed.send('/health')).json(), { status: 'ok', configured: false })
  const denied = await closed.send('/v1/installations', { method: 'POST' })
  assert.equal(denied.status, 403)
  assert.deepEqual(await denied.json(), { error: 'registration_closed' })
  const open = await fixture(t, { configured: false })
  const { token } = await open.register()
  assert.equal((await open.send('/v1/toolkits', { token })).status, 503)
  assert.equal(open.calls.length, 0)
})

test('requests popular and searchable toolkits and projects the catalog metadata', async (t) => {
  const api = await fixture(t)
  const { token } = await api.register()
  const popular = await api.send('/v1/toolkits', { token })
  assert.equal(popular.status, 200)
  assert.equal(api.calls[0]?.url.searchParams.get('sort_by'), 'usage')
  assert.equal(api.calls[0]?.url.searchParams.get('search'), null)
  assert.deepEqual(await popular.json(), { toolkits: [{
    slug: 'github', name: 'GitHub', description: 'Manage repositories', logo: 'https://example.test/logo.png',
    authSchemes: ['oauth2', 'api_key'], managedAuth: true,
  }] })
  const search = await api.send('/v1/toolkits?q=git%20hub%26a&limit=2', { token })
  assert.equal(search.status, 200)
  assert.equal(api.calls[1]?.url.searchParams.get('search'), 'git hub&a')
  assert.equal(api.calls[1]?.url.searchParams.get('limit'), '2')
  assert.equal((await api.send('/v1/toolkits?limit=101', { token })).status, 400)
  assert.equal(api.calls.length, 2)
})

test('creates a Tool Router session and hosted Connect Link for the authenticated installation', async (t) => {
  const api = await fixture(t)
  const { token } = await api.register()
  const callbackUrl = 'https://gateway.example.test/composio/callback?state=opaque'
  const response = await api.send('/v1/accounts/connect', {
    method: 'POST', token, json: { toolkit: 'GitHub', callbackUrl, user_id: 'ignored' },
  })
  assert.equal(response.status, 201)
  assert.deepEqual(await response.json(), {
    accountId: 'ca_new', redirectUrl: 'https://connect.composio.dev/link/example', status: 'INITIATED',
  })
  const session = api.calls[0]?.body as { user_id: string; toolkits: unknown; multi_account: unknown }
  assert.match(session.user_id, /^hachimi_/u)
  assert.deepEqual(session.toolkits, { enable: ['github'] })
  assert.deepEqual(session.multi_account, {
    enable: true, max_accounts_per_toolkit: 10, require_explicit_selection: true,
  })
  assert.deepEqual(api.calls[1]?.body, { toolkit: 'github', callback_url: callbackUrl })
  const me = await api.send('/v1/me', { token })
  assert.equal((await me.json() as { userDigest: string }).userDigest, sha256(session.user_id))
  assert.equal((await api.send('/v1/accounts/connect', {
    method: 'POST', token, json: { toolkit: 'github', callbackUrl: 'javascript:alert(1)' },
  })).status, 400)
  assert.equal(api.calls.length, 2)
})

test('isolates connected accounts and rejects foreign tools before executing', async (t) => {
  const api = await fixture(t)
  const a = await api.connectOwner()
  const b = await api.connectOwner()
  assert.notEqual(a.userId, b.userId)
  api.accounts.set('ca_a', { id: 'ca_a', user_id: a.userId, toolkit: { slug: 'github' }, status: 'ACTIVE' })
  api.accounts.set('ca_b', { id: 'ca_b', user_id: b.userId, toolkit: { slug: 'github' }, status: 'INITIATED' })
  const list = await api.send('/v1/accounts', { token: b.token })
  assert.equal(api.calls.at(-1)?.url.searchParams.get('user_ids'), b.userId)
  assert.deepEqual(await list.json(), { accounts: [{
    id: 'ca_b', toolkit: 'github', status: 'INITIATED', alias: null, isDisabled: false,
  }] })
  const execute = (token: string, connectedAccountId: string, toolSlug = tool.slug, version?: string) =>
    api.send('/v1/tools/execute', { method: 'POST', token, json: { connectedAccountId, toolSlug, version, arguments: { repo: 'hac' } } })

  const before = api.calls.length
  assert.equal((await api.send('/v1/accounts/ca_a', { method: 'DELETE', token: b.token })).status, 404)
  assert.equal((await api.send('/v1/accounts/ca_a/tools', { token: b.token })).status, 404)
  assert.equal((await execute(b.token, 'ca_a')).status, 404)
  assert.equal((await execute(b.token, 'ca_b')).status, 409)
  assert.deepEqual(api.calls.slice(before).map((call) => [call.method, call.url.pathname]), [
    ['GET', '/api/v3/connected_accounts/ca_a'],
    ['GET', '/api/v3/connected_accounts/ca_a'],
    ['GET', '/api/v3/connected_accounts/ca_a'],
    ['GET', '/api/v3/connected_accounts/ca_b'],
  ])

  const tools = await api.send('/v1/accounts/ca_a/tools', { token: a.token })
  assert.equal(tools.status, 200)
  assert.deepEqual(await tools.json(), { tools: [{
    slug: tool.slug, name: tool.name, description: '',
    inputSchema: { type: 'object', properties: { repo: { type: 'string' } }, required: ['repo'] },
    outputSchema: tool.output_parameters, version: tool.version, annotations: { readOnlyHint: true, destructiveHint: false },
  }] })
  assert.equal(api.calls.at(-1)?.url.searchParams.get('cursor'), 'page-2')
  assert.equal(api.calls.at(-1)?.url.searchParams.get('toolkit_slug'), 'github')
  assert.equal((await execute(a.token, 'ca_a', foreignTool.slug)).status, 404)
  assert.equal((await execute(a.token, 'ca_a', tool.slug, '20250101_00')).status, 409)
  assert.equal(api.calls.filter((call) => call.url.pathname.includes('/execute/')).length, 0)

  const execution = await execute(a.token, 'ca_a')
  assert.equal(execution.status, 200)
  assert.deepEqual(await execution.json(), { successful: true, data: { name: 'hachimi' } })
  assert.deepEqual(api.calls.at(-1)?.body, {
    connected_account_id: 'ca_a', user_id: a.userId, version: tool.version, arguments: { repo: 'hac' },
  })
  const removed = await api.send('/v1/accounts/ca_a', { method: 'DELETE', token: a.token })
  assert.equal(removed.status, 204)
  assert.equal(api.accounts.has('ca_a'), false)
  assert.equal(api.accounts.has('ca_b'), true)
})

test('enforces exact CORS origins, route methods, and preflight headers', async (t) => {
  const api = await fixture(t)
  const path = '/v1/accounts/connect'
  const preflight = { origin: allowedOrigin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'Authorization, Content-Type' }
  const allowed = await api.send(path, { method: 'OPTIONS', headers: preflight })
  assert.equal(allowed.status, 204)
  assert.equal(allowed.headers.get('access-control-allow-origin'), allowedOrigin)
  assert.equal(allowed.headers.get('access-control-allow-methods'), 'POST')
  assert.match(allowed.headers.get('vary') ?? '', /Origin/u)
  assert.equal(allowed.headers.get('access-control-allow-credentials'), null)
  for (const origin of ['null', allowedOrigin + '.evil.test', allowedOrigin + ', https://evil.test']) {
    const denied = await api.send('/v1/installations', { method: 'POST', headers: { origin } })
    assert.equal(denied.status, 403)
    assert.equal(denied.headers.get('access-control-allow-origin'), null)
  }
  assert.equal((await api.send(path, { method: 'OPTIONS', headers: { ...preflight, 'access-control-request-method': 'GET' } })).status, 403)
  assert.equal((await api.send(path, { method: 'OPTIONS', headers: { ...preflight, 'access-control-request-headers': 'x-api-key' } })).status, 403)
  assert.equal((await api.send(path, { method: 'GET' })).status, 405)
  const unauthorized = await api.send('/v1/accounts', { headers: { origin: allowedOrigin } })
  assert.equal(unauthorized.headers.get('access-control-allow-origin'), allowedOrigin)
  assert.equal(api.calls.length, 0)
})

test('rejects malformed, encoded, declared and streamed oversized JSON without upstream calls', async (t) => {
  const api = await fixture(t)
  const { token } = await api.register()
  const path = '/v1/accounts/connect'
  const headers = { 'content-type': 'application/json' }
  assert.equal((await api.send(path, { method: 'POST', token, body: '{', headers })).status, 400)
  assert.equal((await api.send(path, { method: 'POST', token, json: [] })).status, 400)
  assert.equal((await api.send(path, { method: 'POST', token, body: '{}', headers: { ...headers, 'content-encoding': 'gzip' } })).status, 415)
  assert.equal((await api.send(path, { method: 'POST', token, body: '{}' })).status, 415)
  assert.equal((await api.send(path, { method: 'POST', token, json: { toolkit: 'a'.repeat(65_536) } })).status, 413)
  const streamed = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(api.base + path, {
      method: 'POST', headers: { ...headers, authorization: 'Bearer ' + token, 'transfer-encoding': 'chunked' },
    }, (response) => {
      response.resume()
      response.once('end', () => resolve(response.statusCode))
    })
    request.once('error', reject)
    request.write('{"toolkit":"')
    request.write('a'.repeat(40_000))
    request.end('b'.repeat(40_000) + '"}')
  })
  assert.equal(streamed, 413)
  assert.equal(api.calls.length, 0)
})

test('fails closed on mismatched sessions, untrusted Connect Links, upstream redirects and key echoes', async (t) => {
  let failure = 'session'
  const api = await fixture(t, {
    reply(call, sentinel) {
      if (failure === 'session' && call.url.pathname.endsWith('/session')) {
        return { body: { session_id: 'trs_test', config: { user_id: 'wrong-user' } } }
      }
      if (failure === 'link' && call.url.pathname.endsWith('/link')) {
        return { body: { redirect_url: 'https://composio.dev.invalid.test/link' } }
      }
      if (failure === 'echo' && call.url.pathname.endsWith('/toolkits')) return { body: { items: [{ ...toolkit, name: sentinel }] } }
      if (failure === 'redirect' && call.url.pathname.endsWith('/toolkits')) {
        return { status: 302, headers: { location: '/api/v3/unexpected' } }
      }
    },
  })
  const { token } = await api.register()
  for (failure of ['session', 'link', 'echo', 'redirect']) {
    const response = failure === 'echo' || failure === 'redirect'
      ? await api.send('/v1/toolkits', { token })
      : await api.send('/v1/accounts/connect', { method: 'POST', token, json: { toolkit: 'github' } })
    assert.equal(response.status, 502)
    assert.deepEqual(await response.json(), { error: 'composio_upstream_failed' })
  }
  assert.equal(api.calls.some((call) => call.url.pathname.endsWith('/unexpected')), false)
  assert.equal(api.calls.filter((call) => call.url.pathname.endsWith('/link')).length, 1)
})
