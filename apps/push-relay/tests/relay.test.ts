import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomUUID, timingSafeEqual, verify } from 'node:crypto'
import { createServer as createHttp2Server } from 'node:http2'
import type { IncomingHttpHeaders, ServerHttp2Session, ServerHttp2Stream } from 'node:http2'
import { once } from 'node:events'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { createApnsJwtSigner } from '../src/apns-jwt.ts'
import { openD1Store } from '../src/db/d1-store.ts'
import type { D1DatabaseLike, D1StatementLike } from '../src/db/d1-store.ts'
import { openMemoryStore } from '../src/db/memory-store.ts'
import { createHandler } from '../src/handler.ts'
import { createRelayServer, validateLoopbackApnsOrigin } from '../src/main.ts'
import { createNodeApnsSender } from '../src/node-apns.ts'
import worker from '../src/worker.ts'
import type { RateLimiter } from '../src/worker-types.ts'

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function makeTestApnsKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  return {
    publicKey,
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    privateKeyDerB64: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  }
}

function verifyApnsJwt(token: string, publicKey: ReturnType<typeof generateKeyPairSync>['publicKey'], expectedKid: string, expectedTeam: string, expectedIatSec?: number) {
  const parts = token.split('.')
  assert.equal(parts.length, 3)
  const [headerB64, claimsB64, sigB64] = parts as [string, string, string]
  const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as Record<string, unknown>
  const claims = JSON.parse(Buffer.from(claimsB64, 'base64url').toString('utf8')) as Record<string, unknown>
  assert.deepEqual(header, { alg: 'ES256', kid: expectedKid })
  assert.equal(claims.iss, expectedTeam)
  if (expectedIatSec !== undefined) assert.equal(claims.iat, expectedIatSec)
  const rawSig = Buffer.from(sigB64, 'base64url')
  assert.equal(rawSig.byteLength, 64)
  assert.equal(
    verify('sha256', Buffer.from(`${headerB64}.${claimsB64}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, rawSig),
    true,
  )
}

function createMockD1(): D1DatabaseLike & {
  installations: Map<string, { id: string; token_hash: string; created_at_ms: number; last_seen_at_ms: number; disabled_at_ms: number | null }>
  pushUsageDaily: Map<string, number>
  pushUsageGlobalDaily: Map<string, number>
  queries: { sql: string; values: (string | number)[] }[]
  failNext: boolean
  failOnSql?: string
} {
  const installations = new Map<string, { id: string; token_hash: string; created_at_ms: number; last_seen_at_ms: number; disabled_at_ms: number | null }>()
  const pushUsageDaily = new Map<string, number>()
  const pushUsageGlobalDaily = new Map<string, number>()
  const queries: { sql: string; values: (string | number)[] }[] = []

  let lastChanges = 0

  const state = {
    installations,
    pushUsageDaily,
    pushUsageGlobalDaily,
    queries,
    failNext: false,
    failOnSql: undefined as string | undefined,
    prepare(sql: string): D1StatementLike {
      const normalized = sql.replace(/\s+/gu, ' ').trim()
      const makeBound = (...values: (string | number)[]): D1StatementLike => ({
        bind() { throw new Error('unexpected_rebind') },
        async first<T>() {
          queries.push({ sql: normalized, values })
          if (state.failNext || (state.failOnSql && normalized.includes(state.failOnSql))) throw new Error('d1_offline')
          if (normalized.startsWith('SELECT id, token_hash')) {
            return (installations.get(String(values[0])) ?? null) as T | null
          }
          if (normalized.startsWith('SELECT count FROM push_usage_daily')) {
            const key = `${String(values[0])}\u0000${String(values[1])}`
            return (pushUsageDaily.has(key) ? { count: pushUsageDaily.get(key)! } : null) as T | null
          }
          return null
        },
        async run() {
          queries.push({ sql: normalized, values })
          if (state.failNext || (state.failOnSql && normalized.includes(state.failOnSql))) throw new Error('d1_offline')
          let result: { success: boolean; meta: { changes: number } } = { success: true, meta: { changes: 0 } }
          if (normalized.startsWith('INSERT INTO installations')) {
            installations.set(String(values[1]), {
              id: String(values[0]),
              token_hash: String(values[1]),
              created_at_ms: Number(values[2]),
              last_seen_at_ms: Number(values[3]),
              disabled_at_ms: null,
            })
            result = { success: true, meta: { changes: 1 } }
          } else if (normalized.startsWith('UPDATE installations SET last_seen_at_ms')) {
            const id = String(values[1])
            const row = [...installations.values()].find((item) => item.id === id)
            if (row && row.last_seen_at_ms <= Number(values[2])) {
              row.last_seen_at_ms = Math.max(row.last_seen_at_ms, Number(values[0]))
              result = { success: true, meta: { changes: 1 } }
            }
          } else if (normalized.startsWith('INSERT OR IGNORE INTO push_usage_daily')) {
            const key = `${String(values[0])}\u0000${String(values[1])}`
            if (!pushUsageDaily.has(key)) {
              pushUsageDaily.set(key, 0)
              result = { success: true, meta: { changes: 1 } }
            }
          } else if (normalized.startsWith('INSERT OR IGNORE INTO push_usage_global_daily')) {
            const day = String(values[0])
            if (!pushUsageGlobalDaily.has(day)) {
              pushUsageGlobalDaily.set(day, 0)
              result = { success: true, meta: { changes: 1 } }
            }
          } else if (normalized.startsWith('UPDATE push_usage_daily SET count = count + 1')) {
            const key = `${String(values[0])}\u0000${String(values[1])}`
            const cap = Number(values[2])
            const globalDay = String(values[3])
            const globalCap = Number(values[4])
            const current = pushUsageDaily.get(key) ?? 0
            const currentGlobal = pushUsageGlobalDaily.get(globalDay) ?? 0
            if (current < cap && currentGlobal < globalCap) {
              pushUsageDaily.set(key, current + 1)
              result = { success: true, meta: { changes: 1 } }
            }
          } else if (normalized.startsWith('UPDATE push_usage_global_daily SET count = count + 1')) {
            const day = String(values[0])
            const cap = Number(values[1])
            const current = pushUsageGlobalDaily.get(day) ?? 0
            const changesOk = !normalized.includes('changes() > 0') || lastChanges > 0
            if (changesOk && current < cap) {
              pushUsageGlobalDaily.set(day, current + 1)
              result = { success: true, meta: { changes: 1 } }
            }
          }
          lastChanges = result.meta.changes
          return result
        },
      })
      return {
        bind: (...values) => makeBound(...values),
        first: () => makeBound().first(),
        run: () => makeBound().run(),
      }
    },
    async batch(statements: D1StatementLike[]) {
      const dailySnapshot = new Map(pushUsageDaily)
      const globalSnapshot = new Map(pushUsageGlobalDaily)
      lastChanges = 0
      try {
        const results = []
        for (const statement of statements) {
          results.push(await statement.run())
        }
        return results
      } catch (error) {
        pushUsageDaily.clear()
        for (const [k, v] of dailySnapshot) pushUsageDaily.set(k, v)
        pushUsageGlobalDaily.clear()
        for (const [k, v] of globalSnapshot) pushUsageGlobalDaily.set(k, v)
        throw error
      }
    },
  }
  return state
}

function validPushBody(overrides: Record<string, unknown> = {}) {
  return {
    deviceToken: 'AB'.repeat(32),
    apnsId: randomUUID(),
    expiration: 1_900_000_000,
    payload: {
      aps: {
        alert: { title: 'Approval Required', body: 'Open Hachimi to review the pending action' },
        sound: 'default',
        'thread-id': 'session-1',
      },
      body: {
        kind: 'permission',
        sessionId: 'session-1',
        permissionId: 'perm-1',
      },
    },
    ...overrides,
  }
}

async function registerInstallation(handler: ReturnType<typeof createHandler>, extraHeaders: Record<string, string> = {}) {
  const res = await handler.fetch(new Request('http://localhost/v1/installations', {
    method: 'POST',
    headers: { ...extraHeaders },
  }))
  assert.equal(res.status, 201)
  return await res.json() as { installationId: string; token: string }
}

async function startLocalHttp2Apns(
  t: TestContext,
  handle: (req: { headers: IncomingHttpHeaders; body: string; path: string }, stream: ServerHttp2Stream) => void,
) {
  const server = createHttp2Server()
  const connections = new Set<ServerHttp2Session>()
  const requests: { headers: IncomingHttpHeaders; body: string; path: string }[] = []
  server.on('session', (conn) => {
    connections.add(conn)
    conn.on('error', () => undefined)
    conn.once('close', () => connections.delete(conn))
  })
  server.on('stream', (stream, headers) => {
    let body = ''
    stream.on('error', () => undefined)
    stream.setEncoding('utf8')
    stream.on('data', (chunk: string) => { body += chunk })
    stream.on('end', () => {
      const entry = { headers, body, path: String(headers[':path'] ?? '') }
      requests.push(entry)
      handle(entry, stream)
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    for (const conn of connections) conn.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  return { origin: `http://127.0.0.1:${addr.port}`, requests }
}

test('GET /health reports configuration and key validity without leaking secrets', async () => {
  const store = openMemoryStore({ timingSafeEqual })
  const unconfigured = createHandler({ store, timingSafeEqual })
  const res1 = await unconfigured.fetch(new Request('http://localhost/health'))
  assert.equal(res1.status, 200)
  assert.equal(res1.headers.get('cache-control'), 'no-store')
  assert.equal(res1.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(await res1.json(), {
    status: 'ok',
    configured: false,
    keyValid: false,
    env: 'production',
    topic: 'com.hachimiagent.app',
  })

  const badKey = createHandler({
    store,
    timingSafeEqual,
    apnsKeyId: 'KEYID12345',
    apnsTeamId: 'TEAM123456',
    apnsPrivateKey: 'not-a-valid-key',
    apnsEnv: 'sandbox',
    apnsTopic: 'com.example.custom',
  })
  const res2 = await badKey.fetch(new Request('http://localhost/health'))
  assert.equal(res2.status, 200)
  const body2 = await res2.json() as Record<string, unknown>
  assert.deepEqual(body2, {
    status: 'ok',
    configured: true,
    keyValid: false,
    env: 'sandbox',
    topic: 'com.example.custom',
  })
  assert.equal(JSON.stringify(body2).includes('KEYID12345'), false)

  const keys = makeTestApnsKeyPair()
  const good = createHandler({
    store,
    timingSafeEqual,
    apnsKeyId: 'KEYID12345',
    apnsTeamId: 'TEAM123456',
    apnsPrivateKey: keys.privateKeyPem,
  })
  const res3 = await good.fetch(new Request('http://localhost/health'))
  assert.equal(res3.status, 200)
  assert.deepEqual(await res3.json(), {
    status: 'ok',
    configured: true,
    keyValid: true,
    env: 'production',
    topic: 'com.hachimiagent.app',
  })
})

test('registration enforces closed mode, registration token, rate limits, and CORS', async () => {
  const store = openMemoryStore({ timingSafeEqual })
  const closed = createHandler({ store, timingSafeEqual, registrationClosed: true })
  const resClosed = await closed.fetch(new Request('http://localhost/v1/installations', { method: 'POST' }))
  assert.equal(resClosed.status, 403)
  assert.deepEqual(await resClosed.json(), { error: 'registration_closed' })

  const regCounts = new Map<string, number>()
  const regLimiter: RateLimiter = {
    async limit({ key }) {
      const next = (regCounts.get(key) ?? 0) + 1
      regCounts.set(key, next)
      return { success: next <= 2 }
    },
  }
  const secretHandler = createHandler({
    store,
    timingSafeEqual,
    registrationToken: 'secret-reg-token',
    allowedOrigins: new Set(['https://app.example']),
    rateLimiters: { registration: regLimiter },
  })

  const deniedOrigin = await secretHandler.fetch(new Request('http://localhost/health', {
    headers: { origin: 'https://evil.example' },
  }))
  assert.equal(deniedOrigin.status, 403)

  const preflightOk = await secretHandler.fetch(new Request('http://localhost/v1/push', {
    method: 'OPTIONS',
    headers: {
      origin: 'https://app.example',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization, content-type',
    },
  }))
  assert.equal(preflightOk.status, 204)
  assert.equal(preflightOk.headers.get('access-control-allow-origin'), 'https://app.example')

  const badRegToken = await secretHandler.fetch(new Request('http://localhost/v1/installations', {
    method: 'POST',
    headers: { 'cf-connecting-ip': '203.0.113.10', 'x-broker-registration-token': 'wrong' },
  }))
  assert.equal(badRegToken.status, 403)
  assert.deepEqual(await badRegToken.json(), { error: 'registration_forbidden' })

  const regOk = await secretHandler.fetch(new Request('http://localhost/v1/installations', {
    method: 'POST',
    headers: { 'cf-connecting-ip': '203.0.113.10', 'x-broker-registration-token': 'secret-reg-token' },
  }))
  assert.equal(regOk.status, 201)

  const regLimited = await secretHandler.fetch(new Request('http://localhost/v1/installations', {
    method: 'POST',
    headers: { 'cf-connecting-ip': '203.0.113.10', 'x-broker-registration-token': 'secret-reg-token' },
  }))
  assert.equal(regLimited.status, 429)
  assert.equal(regLimited.headers.get('retry-after'), '60')
})

test('pre-auth limiter blocks floods before D1 lookup and disabled installations return 403', async () => {
  const d1 = createMockD1()
  const store = openD1Store(d1, { timingSafeEqual })
  const keys = makeTestApnsKeyPair()

  let preauthCalls = 0
  const preauth: RateLimiter = {
    async limit() {
      preauthCalls += 1
      return { success: preauthCalls <= 2 }
    },
  }

  const handler = createHandler({
    store,
    timingSafeEqual,
    apnsKeyId: 'KEY1234567',
    apnsTeamId: 'TEAM123456',
    apnsPrivateKey: keys.privateKeyPem,
    rateLimiters: { preauth },
    sendApns: async () => ({ status: 200, reason: '' }),
  })

  const inst = await registerInstallation(handler)
  const queriesBeforeInvalid = d1.queries.length

  const bad1 = await handler.fetch(new Request('http://localhost/v1/push', {
    method: 'POST',
    headers: {
      'cf-connecting-ip': '198.51.100.1',
      authorization: `Bearer ${'f'.repeat(64)}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(validPushBody()),
  }))
  assert.equal(bad1.status, 401)
  assert.equal(bad1.headers.get('www-authenticate'), 'Bearer')

  // Disable installation in D1
  const row = d1.installations.get(sha256(inst.token))
  assert.ok(row)
  row.disabled_at_ms = 1_700_000_000_000

  const disabledRes = await handler.fetch(new Request('http://localhost/v1/push', {
    method: 'POST',
    headers: {
      'cf-connecting-ip': '198.51.100.1',
      authorization: `Bearer ${inst.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(validPushBody()),
  }))
  assert.equal(disabledRes.status, 403)
  assert.deepEqual(await disabledRes.json(), { error: 'installation_disabled' })

  const queriesBeforeRateLimit = d1.queries.length
  const preauthBlocked = await handler.fetch(new Request('http://localhost/v1/push', {
    method: 'POST',
    headers: {
      'cf-connecting-ip': '198.51.100.1',
      authorization: `Bearer ${'f'.repeat(64)}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(validPushBody()),
  }))
  assert.equal(preauthBlocked.status, 429)
  assert.equal(preauthBlocked.headers.get('retry-after'), '60')
  // Pre-auth limiter ran BEFORE D1 authenticate lookup
  assert.equal(d1.queries.length, queriesBeforeRateLimit)
  assert.ok(queriesBeforeRateLimit > queriesBeforeInvalid)

  // Verify memory store disabled behavior as well
  const memStore = openMemoryStore({ timingSafeEqual })
  await memStore.insertInstallation('m-1', sha256('a'.repeat(64)), 1000)
  memStore.disableInstallation('m-1', 2000)
  assert.deepEqual(await memStore.authenticate(sha256('a'.repeat(64)), 3000), { status: 'disabled' })
})

test('daily device & global quota atomicity and rollback work for both D1 and memory stores', async () => {
  const d1 = createMockD1()
  const d1Store = openD1Store(d1, { timingSafeEqual })
  await d1Store.insertInstallation('inst-a', sha256('a'.repeat(64)), 1000)
  await d1Store.insertInstallation('inst-b', sha256('b'.repeat(64)), 1000)

  assert.deepEqual(await d1Store.consumePushQuota({
    installationId: 'inst-a',
    dayUtc: '2026-12-13',
    maxDailyDevicePushes: 2,
    maxDailyGlobalPushes: 2,
  }), { ok: true })
  assert.deepEqual(await d1Store.consumePushQuota({
    installationId: 'inst-a',
    dayUtc: '2026-12-13',
    maxDailyDevicePushes: 2,
    maxDailyGlobalPushes: 2,
  }), { ok: true })
  // Device cap hit -> global stays 2
  assert.deepEqual(await d1Store.consumePushQuota({
    installationId: 'inst-a',
    dayUtc: '2026-12-13',
    maxDailyDevicePushes: 2,
    maxDailyGlobalPushes: 2,
  }), { ok: false, reason: 'device_daily_limit' })
  assert.equal(d1.pushUsageGlobalDaily.get('2026-12-13'), 2)

  // Global cap hit for inst-b -> inst-b device counter rolls back to 0!
  assert.deepEqual(await d1Store.consumePushQuota({
    installationId: 'inst-b',
    dayUtc: '2026-12-13',
    maxDailyDevicePushes: 2,
    maxDailyGlobalPushes: 2,
  }), { ok: false, reason: 'global_daily_limit' })
  assert.equal(d1.pushUsageDaily.get('inst-b\u00002026-12-13'), 0)
  assert.equal(d1.pushUsageGlobalDaily.get('2026-12-13'), 2)

  // D1 error on global update rolls back device counter and throws StoreUnavailableError
  d1.failOnSql = 'UPDATE push_usage_global_daily'
  await assert.rejects(
    d1Store.consumePushQuota({
      installationId: 'inst-b',
      dayUtc: '2026-12-13',
      maxDailyDevicePushes: 2,
      maxDailyGlobalPushes: 5,
    }),
    { name: 'Error' },
  )
  assert.equal(d1.pushUsageDaily.get('inst-b\u00002026-12-13'), 0)

  // Handler HTTP 429 retry-after: 3600 on daily limit
  const memStore = openMemoryStore({ timingSafeEqual })
  const keys = makeTestApnsKeyPair()
  const handler = createHandler({
    store: memStore,
    timingSafeEqual,
    apnsKeyId: 'KEY1234567',
    apnsTeamId: 'TEAM123456',
    apnsPrivateKey: keys.privateKeyPem,
    maxDailyDevicePushes: 1,
    maxDailyGlobalPushes: 2,
    sendApns: async () => ({ status: 200, reason: '' }),
    now: () => Date.UTC(2026, 11, 13, 12, 0, 0),
  })
  const inst1 = await registerInstallation(handler)
  const inst2 = await registerInstallation(handler)
  const push1 = await handler.fetch(new Request('http://localhost/v1/push', {
    method: 'POST',
    headers: { authorization: `Bearer ${inst1.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(validPushBody()),
  }))
  assert.equal(push1.status, 200)
  const push1Limited = await handler.fetch(new Request('http://localhost/v1/push', {
    method: 'POST',
    headers: { authorization: `Bearer ${inst1.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(validPushBody()),
  }))
  assert.equal(push1Limited.status, 429)
  assert.equal(push1Limited.headers.get('retry-after'), '3600')
  assert.deepEqual(await push1Limited.json(), { error: 'daily_limit_exceeded' })
  assert.equal(memStore.getGlobalDailyCount('2026-12-13'), 1)

  const push2 = await handler.fetch(new Request('http://localhost/v1/push', {
    method: 'POST',
    headers: { authorization: `Bearer ${inst2.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(validPushBody()),
  }))
  assert.equal(push2.status, 200)
  assert.equal(memStore.getGlobalDailyCount('2026-12-13'), 2)
})

test('WebCrypto ES256 JWT signs, caches 45m, coalesces concurrent calls, retries 403 once, and guards storms', async () => {
  const keys = makeTestApnsKeyPair()
  const baseMs = Date.UTC(2026, 11, 13, 10, 0, 0)
  const signer = createApnsJwtSigner({
    teamId: 'TEAM999999',
    keyId: 'KEY9999999',
    privateKey: keys.privateKeyDerB64,
  })
  assert.equal(await signer.isKeyValid(), true)

  const concurrent = await Promise.all(Array.from({ length: 10 }, () => signer.getToken(baseMs)))
  assert.equal(new Set(concurrent).size, 1)
  const firstToken = concurrent[0]!
  verifyApnsJwt(firstToken, keys.publicKey, 'KEY9999999', 'TEAM999999', Math.floor(baseMs / 1000))

  // Reused within 45 min, rotated at 45 min
  assert.equal(await signer.getToken(baseMs + 45 * 60_000 - 1), firstToken)
  const rotatedToken = await signer.getToken(baseMs + 45 * 60_000)
  assert.notEqual(rotatedToken, firstToken)
  verifyApnsJwt(rotatedToken, keys.publicKey, 'KEY9999999', 'TEAM999999', Math.floor((baseMs + 45 * 60_000) / 1000))

  // End-to-end 403 retry and storm cooldown via handler
  const store = openMemoryStore({ timingSafeEqual })
  const keys2 = makeTestApnsKeyPair()
  let clockMs = baseMs
  let mode: 'retry_succeeds' | 'double_403' | 'too_many_429' | 'expired_403' = 'retry_succeeds'
  const seenJwts: string[] = []

  const handler = createHandler({
    store,
    timingSafeEqual,
    apnsKeyId: 'KEY7777777',
    apnsTeamId: 'TEAM777777',
    apnsPrivateKey: keys2.privateKeyPem.replace(/\n/gu, '\\n'),
    now: () => clockMs,
    sendApns: async (input) => {
      seenJwts.push(input.jwt)
      if (mode === 'retry_succeeds') {
        if (seenJwts.length === 1) {
          clockMs += 1000
          return { status: 403, reason: 'ExpiredProviderToken' }
        }
        return { status: 200, reason: '' }
      }
      if (mode === 'double_403') {
        clockMs += 1000
        return { status: 403, reason: 'InvalidProviderToken' }
      }
      if (mode === 'too_many_429') {
        return { status: 429, reason: 'TooManyProviderTokenUpdates' }
      }
      if (seenJwts.length === 1) {
        clockMs += 1000
        return { status: 403, reason: 'ExpiredProviderToken' }
      }
      return { status: 200, reason: '' }
    },
  })
  const inst = await registerInstallation(handler)

  const res1 = await handler.fetch(new Request('http://localhost/v1/push', {
    method: 'POST',
    headers: { authorization: `Bearer ${inst.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(validPushBody()),
  }))
  assert.equal(res1.status, 200)
  assert.equal(res1.headers.get('x-push-relay-upstream'), 'apns')
  assert.equal(seenJwts.length, 2)
  assert.notEqual(seenJwts[0], seenJwts[1])
  verifyApnsJwt(seenJwts[0]!, keys2.publicKey, 'KEY7777777', 'TEAM777777')
  verifyApnsJwt(seenJwts[1]!, keys2.publicKey, 'KEY7777777', 'TEAM777777')

  // Double 403 triggers 60s storm cooldown
  mode = 'double_403'
  seenJwts.length = 0
  const res2 = await handler.fetch(new Request('http://localhost/v1/push', {
    method: 'POST',
    headers: { authorization: `Bearer ${inst.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(validPushBody()),
  }))
  assert.equal(res2.status, 403)
  assert.equal(seenJwts.length, 2) // 1 initial + 1 retry, then cooldown engaged

  // Next request within 60s cooldown must NOT retry on 403
  seenJwts.length = 0
  clockMs += 5000
  const res3 = await handler.fetch(new Request('http://localhost/v1/push', {
    method: 'POST',
    headers: { authorization: `Bearer ${inst.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(validPushBody()),
  }))
  assert.equal(res3.status, 403)
  assert.equal(seenJwts.length, 1)

  // After 60s cooldown expires, real HTTP 429 TooManyProviderTokenUpdates engages cooldown
  clockMs += 65_000
  mode = 'too_many_429'
  seenJwts.length = 0
  const res4 = await handler.fetch(new Request('http://localhost/v1/push', {
    method: 'POST',
    headers: { authorization: `Bearer ${inst.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(validPushBody()),
  }))
  assert.equal(res4.status, 429)
  assert.deepEqual(await res4.json(), { status: 429, reason: 'TooManyProviderTokenUpdates' })
  assert.equal(seenJwts.length, 1)
  const tokenBeforeCooldown = seenJwts[0]!

  // Subsequent 403 ExpiredProviderToken during 60s cooldown does NOT regenerate JWT or retry
  clockMs += 5000
  mode = 'expired_403'
  seenJwts.length = 0
  const res5 = await handler.fetch(new Request('http://localhost/v1/push', {
    method: 'POST',
    headers: { authorization: `Bearer ${inst.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(validPushBody()),
  }))
  assert.equal(res5.status, 403)
  assert.equal(seenJwts.length, 1)
  assert.equal(seenJwts[0], tokenBeforeCooldown)

  // After 60s cooldown expires, 403 ExpiredProviderToken refreshes JWT and succeeds
  clockMs += 65_000
  seenJwts.length = 0
  const res6 = await handler.fetch(new Request('http://localhost/v1/push', {
    method: 'POST',
    headers: { authorization: `Bearer ${inst.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(validPushBody()),
  }))
  assert.equal(res6.status, 200)
  assert.equal(seenJwts.length, 2)
  assert.notEqual(seenJwts[0], seenJwts[1])
})

test('POST /v1/push validates strict schema, 4 KiB payload cap, enforces apns-topic, and passes upstream/502', async () => {
  const store = openMemoryStore({ timingSafeEqual })
  const keys = makeTestApnsKeyPair()
  let upstreamOutcome: { status: number; reason: string } | 'throw' = { status: 200, reason: '' }
  const capturedUpstream: { topic: string; deviceToken: string; serializedPayload: string }[] = []

  const handler = createHandler({
    store,
    timingSafeEqual,
    apnsKeyId: 'KEY1234567',
    apnsTeamId: 'TEAM123456',
    apnsPrivateKey: keys.privateKeyPem,
    apnsTopic: 'com.hachimiagent.app',
    sendApns: async (input) => {
      capturedUpstream.push({
        topic: input.topic,
        deviceToken: input.deviceToken,
        serializedPayload: input.serializedPayload,
      })
      if (upstreamOutcome === 'throw') throw new Error('network_down')
      return upstreamOutcome
    },
  })
  const inst = await registerInstallation(handler)
  const postPush = (body: unknown, headers: Record<string, string> = { 'content-type': 'application/json' }) =>
    handler.fetch(new Request('http://localhost/v1/push', {
      method: 'POST',
      headers: { authorization: `Bearer ${inst.token}`, ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }))

  // 415 non-json, 400 invalid json, 413 >8KiB body
  assert.equal((await postPush(JSON.stringify(validPushBody()), { 'content-type': 'text/plain' })).status, 415)
  assert.equal((await postPush('{bad')).status, 400)
  assert.equal((await postPush(JSON.stringify(validPushBody({ padding: 'x'.repeat(9000) })))).status, 413)

  // Strict allowlist rejections
  const invalidPayloads: unknown[] = [
    validPushBody({ extraTop: 1 }),
    validPushBody({ deviceToken: 'abc' }), // odd length / too short
    validPushBody({ deviceToken: 'zz'.repeat(32) }), // non-hex
    validPushBody({ apnsId: 'not-a-uuid' }),
    validPushBody({ expiration: -1 }),
    validPushBody({ payload: { aps: { alert: { title: ' ', body: 'ok' } } } }),
    validPushBody({ payload: { aps: { alert: { title: 'ok', body: 'ok', subtitle: 'nope' } } } }),
    validPushBody({ payload: { aps: { alert: { title: 'ok', body: 'ok' }, sound: 'custom.caf' } } }),
    validPushBody({ payload: { aps: { alert: { title: 'ok', body: 'ok' } }, extraKey: true } }),
    validPushBody({ payload: { aps: { alert: { title: 'ok', body: 'ok' } }, body: { kind: 'unknown', sessionId: 's1' } } }),
    validPushBody({ payload: { aps: { alert: { title: 'ok', body: 'ok' } }, body: { kind: 'done', sessionId: 'bad/id' } } }),
  ]
  for (const invalid of invalidPayloads) {
    const res = await postPush(invalid)
    assert.equal(res.status, 400)
    assert.deepEqual(await res.json(), { error: 'invalid_payload' })
  }

  // > 4096 serialized UTF-8 payload limit while staying within per-field character limits
  const over4k = validPushBody({
    payload: {
      aps: {
        alert: { title: '标'.repeat(256), body: '测'.repeat(1024) },
        sound: 'default',
        'thread-id': 't'.repeat(128),
      },
      body: {
        kind: 'permission',
        sessionId: 's'.repeat(128),
        permissionId: 'p'.repeat(128),
      },
    },
  })
  const res413 = await postPush(over4k)
  assert.equal(res413.status, 413)
  assert.deepEqual(await res413.json(), { error: 'payload_too_large' })
  assert.equal(capturedUpstream.length, 0)

  // Valid push normalizes deviceToken lowercase & passes topic + upstream status/reason
  upstreamOutcome = { status: 410, reason: 'Unregistered' }
  const res410 = await postPush(validPushBody())
  assert.equal(res410.status, 410)
  assert.equal(res410.headers.get('x-push-relay-upstream'), 'apns')
  assert.deepEqual(await res410.json(), { status: 410, reason: 'Unregistered' })
  assert.equal(capturedUpstream[0]?.deviceToken, 'ab'.repeat(32))
  assert.equal(capturedUpstream[0]?.topic, 'com.hachimiagent.app')

  // Upstream unreachable -> 502 without x-push-relay-upstream
  upstreamOutcome = 'throw'
  const res502 = await postPush(validPushBody())
  assert.equal(res502.status, 502)
  assert.equal(res502.headers.get('x-push-relay-upstream'), null)
  assert.deepEqual(await res502.json(), { error: 'apns_unreachable' })
})

test('zero-retention: no notification content, sessionId, apnsId, or deviceToken is stored or logged', async () => {
  const d1 = createMockD1()
  const store = openD1Store(d1, { timingSafeEqual })
  const keys = makeTestApnsKeyPair()
  const logs: string[] = []
  const origLog = console.log
  const origInfo = console.info
  const origWarn = console.warn
  const origError = console.error
  console.log = (...args) => logs.push(args.join(' '))
  console.info = (...args) => logs.push(args.join(' '))
  console.warn = (...args) => logs.push(args.join(' '))
  console.error = (...args) => logs.push(args.join(' '))
  try {
    const handler = createHandler({
      store,
      timingSafeEqual,
      apnsKeyId: 'KEY1234567',
      apnsTeamId: 'TEAM123456',
      apnsPrivateKey: keys.privateKeyPem,
      sendApns: async () => ({ status: 200, reason: '' }),
    })
    const inst = await registerInstallation(handler)
    const canaryToken = 'deadbeef'.repeat(8)
    const canarySession = 'session-canary-9876'
    const canaryTitle = 'UniqueCanaryTitleXYZ'
    const canaryBody = 'UniqueCanaryBodyXYZ'
    const canaryApnsId = randomUUID()
    const res = await handler.fetch(new Request('http://localhost/v1/push', {
      method: 'POST',
      headers: { authorization: `Bearer ${inst.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        deviceToken: canaryToken,
        apnsId: canaryApnsId,
        payload: {
          aps: { alert: { title: canaryTitle, body: canaryBody }, 'thread-id': canarySession },
          body: { kind: 'ambient', sessionId: canarySession },
        },
      }),
    }))
    assert.equal(res.status, 200)
    const dumpedDb = JSON.stringify({
      installations: [...d1.installations.entries()],
      daily: [...d1.pushUsageDaily.entries()],
      global: [...d1.pushUsageGlobalDaily.entries()],
      queries: d1.queries,
      logs,
    })
    for (const secret of [canaryToken, canarySession, canaryTitle, canaryBody, canaryApnsId, inst.token]) {
      assert.equal(dumpedDb.includes(secret), false, `Found leaked canary: ${secret}`)
    }
  } finally {
    console.log = origLog
    console.info = origInfo
    console.warn = origWarn
    console.error = origError
  }
})

test('real HTTP/1.1 local relay server -> HTTP/2 fake APNs roundtrip and worker fetch integration', async (t) => {
  const keys = makeTestApnsKeyPair()
  const apns = await startLocalHttp2Apns(t, (req, stream) => {
    if (req.path.endsWith('bad')) {
      stream.respond({ ':status': 400 })
      stream.end(JSON.stringify({ reason: 'BadDeviceToken' }))
      return
    }
    stream.respond({ ':status': 200 })
    stream.end()
  })

  const store = openMemoryStore({ timingSafeEqual })
  const sender = createNodeApnsSender()
  t.after(() => sender.close())
  const handler = createHandler({
    store,
    timingSafeEqual,
    apnsKeyId: 'KEYHTTP201',
    apnsTeamId: 'TEAMHTTP20',
    apnsPrivateKey: keys.privateKeyPem,
    apnsOrigin: apns.origin,
    sendApns: sender.send,
  })
  const server = createRelayServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const relayUrl = `http://127.0.0.1:${address.port}`

  const reg = await fetch(`${relayUrl}/v1/installations`, { method: 'POST' })
  assert.equal(reg.status, 201)
  const { token } = await reg.json() as { installationId: string; token: string }

  const okRes = await fetch(`${relayUrl}/v1/push`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(validPushBody({ deviceToken: 'cd'.repeat(32) })),
  })
  assert.equal(okRes.status, 200)
  assert.equal(okRes.headers.get('x-push-relay-upstream'), 'apns')
  assert.deepEqual(await okRes.json(), { status: 200, reason: '' })

  const badRes = await fetch(`${relayUrl}/v1/push`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(validPushBody({ deviceToken: '00'.repeat(30) + '0bad' })),
  })
  assert.equal(badRes.status, 400)
  assert.equal(badRes.headers.get('x-push-relay-upstream'), 'apns')
  assert.deepEqual(await badRes.json(), { status: 400, reason: 'BadDeviceToken' })

  assert.equal(apns.requests.length, 2)
  assert.equal(apns.requests[0]?.headers['apns-topic'], 'com.hachimiagent.app')
  assert.equal(apns.requests[0]?.headers['apns-push-type'], 'alert')
  assert.equal(apns.requests[0]?.headers['apns-priority'], '10')
  const authHeader = String(apns.requests[0]?.headers.authorization ?? '')
  assert.ok(authHeader.startsWith('bearer '))
  verifyApnsJwt(authHeader.slice('bearer '.length), keys.publicKey, 'KEYHTTP201', 'TEAMHTTP20')

  // main.ts APNS_ORIGIN loopback guard
  assert.equal(validateLoopbackApnsOrigin('http://127.0.0.1:9999'), 'http://127.0.0.1:9999')
  assert.equal(validateLoopbackApnsOrigin('http://[::1]:9999'), 'http://[::1]:9999')
  assert.throws(() => validateLoopbackApnsOrigin('https://evil.example'), { message: 'invalid_relay_configuration' })

  // Worker entry full flow: /health, /v1/installations, /v1/push (200 and 302 -> 502) with redirect: 'manual'
  const d1 = createMockD1()
  const bgPromises: Promise<unknown>[] = []
  const env = {
    DB: d1,
    APNS_KEY_ID: 'KEYW123456',
    APNS_TEAM_ID: 'TEAMW12345',
    APNS_PRIVATE_KEY: keys.privateKeyPem,
  }
  const workerHealth = await worker.fetch(
    new Request('https://push.hachimi-agent.com/health'),
    env,
    { waitUntil: (promise) => bgPromises.push(promise) },
  )
  assert.equal(workerHealth.status, 200)
  assert.deepEqual(await workerHealth.json(), {
    status: 'ok',
    configured: true,
    keyValid: true,
    env: 'production',
    topic: 'com.hachimiagent.app',
  })

  const workerReg = await worker.fetch(
    new Request('https://push.hachimi-agent.com/v1/installations', { method: 'POST' }),
    env,
    { waitUntil: (promise) => bgPromises.push(promise) },
  )
  assert.equal(workerReg.status, 201)
  const workerInst = await workerReg.json() as { installationId: string; token: string }

  const originalFetch = globalThis.fetch
  const seenFetchInits: (RequestInit | undefined)[] = []
  const seenFetchUrls: string[] = []
  let upstreamStatus = 200
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seenFetchUrls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    seenFetchInits.push(init)
    if (upstreamStatus === 302) {
      return new Response(null, { status: 302, headers: { location: 'https://evil.example' } })
    }
    return new Response(null, { status: upstreamStatus })
  }) as typeof fetch

  try {
    const push200 = await worker.fetch(
      new Request('https://push.hachimi-agent.com/v1/push', {
        method: 'POST',
        headers: { authorization: `Bearer ${workerInst.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(validPushBody({ deviceToken: 'ef'.repeat(32) })),
      }),
      env,
      { waitUntil: (promise) => bgPromises.push(promise) },
    )
    assert.equal(push200.status, 200)
    assert.equal(push200.headers.get('x-push-relay-upstream'), 'apns')
    assert.deepEqual(await push200.json(), { status: 200, reason: '' })
    assert.equal(seenFetchUrls[0], `https://api.push.apple.com/3/device/${'ef'.repeat(32)}`)
    assert.equal(seenFetchInits[0]?.redirect, 'manual')

    upstreamStatus = 302
    const push302 = await worker.fetch(
      new Request('https://push.hachimi-agent.com/v1/push', {
        method: 'POST',
        headers: { authorization: `Bearer ${workerInst.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(validPushBody({ deviceToken: 'ef'.repeat(32) })),
      }),
      env,
      { waitUntil: (promise) => bgPromises.push(promise) },
    )
    assert.equal(push302.status, 502)
    assert.equal(push302.headers.get('x-push-relay-upstream'), null)
    assert.deepEqual(await push302.json(), { error: 'apns_unreachable' })
    assert.equal(seenFetchInits[1]?.redirect, 'manual')
  } finally {
    globalThis.fetch = originalFetch
  }
  await Promise.all(bgPromises)
})
