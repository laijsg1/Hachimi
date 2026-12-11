import assert from 'node:assert/strict'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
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
import { openD1Store } from '../src/db/d1-store.ts'
import type { D1DatabaseLike } from '../src/db/d1-store.ts'
import worker, { clearWorkerCatalogCache } from '../src/worker.ts'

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
    timingSafeEqual,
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

test('D1 authentication throttles touches atomically and maps failures to 503', async () => {
  let failed = false
  let lastSeen = 0
  let storedHash = ''
  let touchSql = ''
  let touchCalls = 0
  const d1: D1DatabaseLike = { prepare(sql) {
    return { bind(...values) {
      return { bind() { throw new Error('unexpected bind') },
        async first<T>() {
          if (failed) throw new Error('offline')
          return (values[0] === storedHash ? { id: 'id', token_hash: storedHash, composioUserId: 'user', lastSeenAtMs: lastSeen } : null) as T | null
        },
        async run() {
          if (failed) throw new Error('offline')
          if (sql.startsWith('INSERT')) { storedHash = String(values[1]); lastSeen = Number(values[4]) }
          else {
            touchCalls += 1
            touchSql = sql
            if (lastSeen <= Number(values[2])) lastSeen = Math.max(lastSeen, Number(values[0]))
          }
        },
      }
    }, async first<T>() { throw new Error('unbound') }, async run() { throw new Error('unbound') } }
  } }
  const scheduled: Promise<void>[] = []
  const store = openD1Store(d1, { timingSafeEqual, schedule: (promise) => scheduled.push(promise) })
  const hash = sha256('token')
  await store.insert({ id: 'id', composioUserId: 'user' }, hash, 100)
  assert.equal(await store.authenticate(sha256('unknown'), 3_600_101), undefined)
  assert.deepEqual(await store.authenticate(hash, 3_600_101), { id: 'id', composioUserId: 'user' })
  await Promise.all(scheduled)
  assert.equal(lastSeen, 3_600_101)
  assert.equal(touchCalls, 1)
  assert.match(touchSql, /last_seen_at_ms = max\(last_seen_at_ms, \?\).*last_seen_at_ms <= \?/u)
  await store.authenticate(hash, 3_600_102)
  await Promise.all(scheduled)
  assert.equal(lastSeen, 3_600_101)
  assert.equal(touchCalls, 1)
  failed = true
  const handler = createHandler({ store, timingSafeEqual, composio: createComposioClient(undefined) })
  const response = await handler(new Request('https://broker.test/v1/me', { headers: { authorization: 'Bearer ' + 'a'.repeat(64) } }))
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), { error: 'store_unavailable' })
})

test('registration token is required by Node handler and Worker', async () => {
  const token = 'registration-secret'
  const store = { insert() {}, authenticate() { return undefined } }
  const handler = createHandler({ store, timingSafeEqual, composio: createComposioClient(undefined), registrationToken: token })
  const request = (value?: string) => new Request('https://broker.test/v1/installations', { method: 'POST',
    headers: value ? { 'x-broker-registration-token': value } : undefined })
  assert.equal((await handler(request())).status, 403)
  assert.equal((await handler(request('wrong'))).status, 403)
  assert.equal((await handler(request(token))).status, 201)
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: typeof timingSafeEqual }
  subtle.timingSafeEqual = timingSafeEqual
  const db: D1DatabaseLike = { prepare() { return { bind() { return this }, async first<T>() { return null as T | null }, async run() {} } } }
  const env = { DB: db, BROKER_REGISTRATION_TOKEN: token }
  const ctx = { waitUntil(_promise: Promise<unknown>) {} }
  try {
    assert.equal((await worker.fetch(request('wrong'), env, ctx)).status, 403)
    assert.equal((await worker.fetch(request(token), env, ctx)).status, 201)
    const emptyStreamRequest = new Request('https://broker.test/v1/installations', {
      method: 'POST',
      headers: { 'x-broker-registration-token': token },
      body: new ReadableStream({ start(controller) { controller.close() } }),
      duplex: 'half',
    } as RequestInit)
    assert.equal((await worker.fetch(emptyStreamRequest, env, ctx)).status, 201)
    const nonEmptyNoType = new Request('https://broker.test/v1/installations', {
      method: 'POST',
      headers: { 'x-broker-registration-token': token },
      body: new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{}')); controller.close() } }),
      duplex: 'half',
    } as RequestInit)
    assert.equal((await worker.fetch(nonEmptyNoType, env, ctx)).status, 415)
  } finally { delete subtle.timingSafeEqual }
})

test('Worker enforces rate limits, honors disabled_at_ms, and caches public toolkits', async (t) => {
  clearWorkerCatalogCache()
  let upstreamToolkits = 0
  let upstreamAccounts = 0
  const apiKey = 'ak_worker_rate_limit_test'
  const upstreamBase = await listen(createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://mock')
    if (url.pathname === '/api/v3/toolkits') {
      upstreamToolkits += 1
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ items: [toolkit] }))
      return
    }
    if (url.pathname === '/api/v3/connected_accounts') {
      upstreamAccounts += 1
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ items: [] }))
      return
    }
    res.writeHead(404).end()
  }), t)

  const rows = new Map<string, { id: string; token_hash: string; composio_user_id: string; last_seen_at_ms: number; disabled_at_ms: number | null }>()
  const db: D1DatabaseLike = { prepare(sql) {
    return { bind(...values) {
      return {
        bind() { throw new Error('unexpected') },
        async first<T>() {
          return (rows.get(String(values[0])) ?? null) as T | null
        },
        async run() {
          if (sql.startsWith('INSERT')) {
            rows.set(String(values[1]), {
              id: String(values[0]),
              token_hash: String(values[1]),
              composio_user_id: String(values[2]),
              last_seen_at_ms: Number(values[4]),
              disabled_at_ms: null,
            })
          }
        },
      }
    }, async first<T>() { throw new Error('unbound') }, async run() { throw new Error('unbound') } }
  } }

  function counter(max: number) {
    const counts = new Map<string, number>()
    return {
      async limit({ key }: { key: string }) {
        const next = (counts.get(key) ?? 0) + 1
        counts.set(key, next)
        return { success: next <= max }
      },
    }
  }

  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: typeof timingSafeEqual }
  subtle.timingSafeEqual = timingSafeEqual
  const ctx = { waitUntil(_promise: Promise<unknown>) {} }
  const env = {
    DB: db,
    COMPOSIO_API_KEY: apiKey,
    COMPOSIO_API_BASE: upstreamBase + '/api/v3',
    REGISTRATION_LIMITER: counter(1),
    API_LIMITER: counter(4),
    UPSTREAM_GLOBAL_LIMITER: counter(2),
  }
  try {
    const reg1 = await worker.fetch(new Request('https://broker.test/v1/installations', {
      method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.1' },
    }), env, ctx)
    assert.equal(reg1.status, 201)
    const { token } = await reg1.json() as { installationId: string; token: string }

    // Second registration from same IP hits REGISTRATION_LIMITER -> 429
    const reg2 = await worker.fetch(new Request('https://broker.test/v1/installations', {
      method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.1' },
    }), env, ctx)
    assert.equal(reg2.status, 429)
    assert.equal(reg2.headers.get('retry-after'), '60')

    // First toolkits hits upstream (1/2 global), second hits isolate cache (still 1/2 global)
    const headers = { authorization: 'Bearer ' + token }
    assert.equal((await worker.fetch(new Request('https://broker.test/v1/toolkits?limit=10', { headers }), env, ctx)).status, 200)
    assert.equal((await worker.fetch(new Request('https://broker.test/v1/toolkits?limit=10', { headers }), env, ctx)).status, 200)
    assert.equal(upstreamToolkits, 1)

    // Accounts consumes 2nd/2 global; next accounts hits UPSTREAM_GLOBAL_LIMITER -> 429
    assert.equal((await worker.fetch(new Request('https://broker.test/v1/accounts', { headers }), env, ctx)).status, 200)
    assert.equal(upstreamAccounts, 1)
    const globalLimited = await worker.fetch(new Request('https://broker.test/v1/accounts', { headers }), env, ctx)
    assert.equal(globalLimited.status, 429)
    assert.equal(globalLimited.headers.get('retry-after'), '60')

    // 5th authenticated request hits API_LIMITER -> 429
    const apiLimited = await worker.fetch(new Request('https://broker.test/v1/me', { headers }), env, ctx)
    assert.equal(apiLimited.status, 429)

    // Disabled installation is rejected with 401 before API limiter
    const row = rows.get(sha256(token))!
    row.disabled_at_ms = Date.now()
    const disabled = await worker.fetch(new Request('https://broker.test/v1/me', { headers }), env, ctx)
    assert.equal(disabled.status, 401)
  } finally {
    delete subtle.timingSafeEqual
    clearWorkerCatalogCache()
  }
})

test('Worker runtime dependency graph contains no Node imports', async () => {
  const pending = [new URL('../src/worker.ts', import.meta.url)]
  const visited = new Set<string>()
  while (pending.length) {
    const file = pending.pop()!
    if (visited.has(file.href)) continue
    visited.add(file.href)
    const source = await readFile(file, 'utf8')
    const runtimeImports = source.matchAll(/^import\s+(?!type\b)[\s\S]*?\sfrom\s+['"]([^'"]+)['"]/gmu)
    for (const match of runtimeImports) {
      const specifier = match[1]!
      assert.equal(specifier.startsWith('node:'), false, file.pathname)
      assert.equal(specifier.startsWith('.'), true, file.pathname)
      pending.push(new URL(specifier, file))
    }
  }
  assert.ok(visited.size > 3)
})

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

test('maps tool execution business rejections to 422 with sanitized detail and redacts apiKey echoes across error bodies', async (t) => {
  let mode: 'false_body' | 'upstream_422' | 'upstream_404' | 'upstream_500' | 'echo_error' | 'echo_escaped' | 'oversized_error' = 'false_body'
  const api = await fixture(t, {
    reply(call, sentinel) {
      if (!call.url.pathname.endsWith('/execute/' + tool.slug)) return
      if (mode === 'false_body') {
        return { body: { successful: false, error: 'Repository\n\u202E not found\t' + 'x'.repeat(600) } }
      }
      if (mode === 'upstream_422') {
        return { status: 422, body: { error: { message: 'Validation failed: missing branch' } } }
      }
      if (mode === 'upstream_404') {
        return { status: 404, body: { message: 'Issue #99 does not exist' } }
      }
      if (mode === 'upstream_500') {
        return { status: 500, body: { error: 'internal server stack trace' } }
      }
      if (mode === 'echo_error') {
        return { status: 422, body: { message: 'prefix ' + 'y'.repeat(1000) + ' ' + sentinel } }
      }
      if (mode === 'echo_escaped') {
        const hex4 = sentinel.charCodeAt(4).toString(16).padStart(2, '0')
        const rawJson = `{"error":"${sentinel.slice(0, 4)}\\u00${hex4}${sentinel.slice(5)}"}`
        return { status: 400, headers: { 'content-type': 'application/json' }, body: JSON.parse(rawJson) as unknown }
      }
      if (mode === 'oversized_error') {
        return { status: 400, body: { message: 'z'.repeat(70_000) } }
      }
    },
  })
  const owner = await api.connectOwner()
  api.accounts.set('ca_a', { id: 'ca_a', user_id: owner.userId, toolkit: { slug: 'github' }, status: 'ACTIVE' })

  const runExecute = () => api.send('/v1/tools/execute', {
    method: 'POST',
    token: owner.token,
    json: { connectedAccountId: 'ca_a', toolSlug: tool.slug, version: tool.version, arguments: { repo: 'hac' } },
  })

  mode = 'false_body'
  const r1 = await runExecute()
  assert.equal(r1.status, 422)
  const b1 = await r1.json() as { error: string; detail?: string }
  assert.equal(b1.error, 'composio_tool_failed')
  assert.ok(b1.detail && b1.detail.length <= 512)
  assert.equal(/[\n\t\u202E]/u.test(b1.detail), false)
  assert.match(b1.detail, /^Repository not found/u)

  mode = 'upstream_422'
  const r2 = await runExecute()
  assert.equal(r2.status, 422)
  assert.deepEqual(await r2.json(), { error: 'composio_tool_failed', detail: 'Validation failed: missing branch' })

  mode = 'upstream_404'
  const r3 = await runExecute()
  assert.equal(r3.status, 422)
  assert.deepEqual(await r3.json(), { error: 'composio_tool_failed', detail: 'Issue #99 does not exist' })

  mode = 'upstream_500'
  const r4 = await runExecute()
  assert.equal(r4.status, 502)
  assert.deepEqual(await r4.json(), { error: 'composio_upstream_failed' })

  mode = 'echo_error'
  const r5 = await runExecute()
  assert.equal(r5.status, 502)
  assert.deepEqual(await r5.json(), { error: 'composio_upstream_failed' })

  mode = 'echo_escaped'
  const r5b = await runExecute()
  assert.equal(r5b.status, 502)
  assert.deepEqual(await r5b.json(), { error: 'composio_upstream_failed' })

  mode = 'oversized_error'
  const r6 = await runExecute()
  assert.equal(r6.status, 502)
  assert.deepEqual(await r6.json(), { error: 'composio_upstream_failed' })
})

test('supports /v1/tools/preflight on Node handler and Worker with rate limiting and error semantics', async (t) => {
  let overrideTool: Record<string, unknown> | undefined
  const api = await fixture(t, {
    reply(call) {
      if (call.url.pathname === '/api/v3/tools/' + tool.slug && overrideTool) {
        return { body: overrideTool }
      }
    },
  })
  const owner = await api.connectOwner()
  api.accounts.set('ca_a', { id: 'ca_a', user_id: owner.userId, toolkit: { slug: 'github' }, status: 'ACTIVE' })
  api.accounts.set('ca_inactive', { id: 'ca_inactive', user_id: owner.userId, toolkit: { slug: 'github' }, status: 'INITIATED' })

  const preflight = (slug: string, accountId = 'ca_a') => api.send('/v1/tools/preflight', {
    method: 'POST',
    token: owner.token,
    json: { connectedAccountId: accountId, toolSlug: slug },
  })

  const ok = await preflight(tool.slug)
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), {
    tool: {
      slug: tool.slug,
      version: tool.version,
      inputSchema: { type: 'object', properties: { repo: { type: 'string' } }, required: ['repo'] },
      outputSchema: tool.output_parameters,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
  })

  // Same-version breaking schema change is visible via preflight
  overrideTool = {
    ...tool,
    version: 'latest',
    input_parameters: { repo: { type: 'string', required: true }, branch: { type: 'string', required: true } },
  }
  const latestChanged = await preflight(tool.slug)
  assert.equal(latestChanged.status, 200)
  assert.deepEqual((await latestChanged.json() as { tool: { inputSchema: unknown; version: string } }).tool, {
    slug: tool.slug,
    version: 'latest',
    inputSchema: { type: 'object', properties: { repo: { type: 'string' }, branch: { type: 'string' } }, required: ['repo', 'branch'] },
    outputSchema: tool.output_parameters,
    annotations: { readOnlyHint: true, destructiveHint: false },
  })

  assert.equal((await preflight(foreignTool.slug)).status, 404)
  assert.equal((await preflight(tool.slug, 'ca_missing')).status, 404)
  assert.equal((await preflight(tool.slug, 'ca_inactive')).status, 409)

  // Worker entry also routes and rate-limits /v1/tools/preflight
  clearWorkerCatalogCache()
  const upstreamBase = await listen(createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://mock')
    if (url.pathname === '/api/v3/connected_accounts/ca_w') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        id: 'ca_w', user_id: 'u_w', toolkit: { slug: 'github' }, status: 'ACTIVE',
      }))
      return
    }
    if (url.pathname === '/api/v3/tools/' + tool.slug) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(tool))
      return
    }
    res.writeHead(404).end()
  }), t)
  const rows = new Map<string, { id: string; token_hash: string; composio_user_id: string; last_seen_at_ms: number; disabled_at_ms: number | null }>()
  const db: D1DatabaseLike = { prepare(sql) {
    return { bind(...values) {
      return {
        bind() { throw new Error('unexpected') },
        async first<T>() { return (rows.get(String(values[0])) ?? null) as T | null },
        async run() {
          if (sql.startsWith('INSERT')) {
            rows.set(String(values[1]), {
              id: String(values[0]), token_hash: String(values[1]), composio_user_id: 'u_w',
              last_seen_at_ms: Number(values[4]), disabled_at_ms: null,
            })
          }
        },
      }
    }, async first<T>() { throw new Error('unbound') }, async run() { throw new Error('unbound') } }
  } }
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: typeof timingSafeEqual }
  subtle.timingSafeEqual = timingSafeEqual
  try {
    let globalCount = 0
    const env = {
      DB: db,
      COMPOSIO_API_KEY: 'ak_preflight_worker',
      COMPOSIO_API_BASE: upstreamBase + '/api/v3',
      UPSTREAM_GLOBAL_LIMITER: { async limit() { return { success: ++globalCount <= 1 } } },
    }
    const ctx = { waitUntil(_p: Promise<unknown>) {} }
    const reg = await worker.fetch(new Request('https://broker.test/v1/installations', { method: 'POST' }), env, ctx)
    const { token } = await reg.json() as { token: string }
    const callWorker = () => worker.fetch(new Request('https://broker.test/v1/tools/preflight', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ connectedAccountId: 'ca_w', toolSlug: tool.slug }),
    }), env, ctx)
    assert.equal((await callWorker()).status, 200)
    assert.equal((await callWorker()).status, 429)
  } finally {
    delete subtle.timingSafeEqual
  }
})
