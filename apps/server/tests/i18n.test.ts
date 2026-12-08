import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { answerApns, localApns } from '../../../tools/hachimi-ctl/tests/support/apns.ts'
import { openDatabase } from '../src/db/database.ts'
import { latestVersion } from '../src/db/migrations.ts'
import { claimDelivery, insertOutbox, listPushTokens, registerPushToken } from '../src/db/outbox.ts'
import { createSession } from '../src/db/sessions.ts'
import { oauthCallback, oauthCallbackPath } from '../src/http/apps.ts'
import { oauthCallbackCsp } from '../src/http/oauth-callback-page.ts'
import { createRestHandler } from '../src/http/rest.ts'
import { createApnsClient } from '../src/push/apns.ts'
import { dispatchPush } from '../src/push/dispatch.ts'
import { createGateway } from '../src/services/gateway.ts'
import { expectLatestSchema } from './support/schema.ts'

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const apnsCredentials = {
  teamId: 'test-team',
  keyId: 'test-key',
  privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
}

async function gatewayFixture(localMode = true) {
  const base = await mkdtemp(join(tmpdir(), 'hch-i18n-'))
  const tcp = createTcpServer((socket) => socket.on('error', () => socket.destroy()))
  tcp.listen(0, '127.0.0.1')
  await once(tcp, 'listening')
  const target = tcp.address()
  if (!target || typeof target === 'string') throw new Error('Missing test TCP listener')

  const dbPath = join(base, 'gateway.sqlite')
  const gateway = await createGateway({
    path: dbPath,
    token: 'test-owner-token',
    localMode,
    publicOrigin: 'https://pair.example.com',
    launch: { executable: 'unused', args: [], cwd: base },
    desktop: { host: '127.0.0.1', port: target.port },
    vaultKeysPath: join(base, 'not-configured'),
  })
  const rest = createRestHandler(gateway)
  const server = createHttpServer(rest)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing test HTTP listener')
  const url = `http://127.0.0.1:${address.port}`

  const request = (
    path: string,
    method: string,
    body?: unknown,
    token?: string,
    headers: Record<string, string> = {},
  ) => fetch(url + path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
  })

  async function close() {
    server.closeAllConnections()
    await Promise.all([
      new Promise<void>((resolve) => server.close(() => resolve())),
      new Promise<void>((resolve) => tcp.close(() => resolve())),
      gateway.close(),
    ])
    await rm(base, { recursive: true, force: true })
  }

  return { url, request, close, dbPath, gateway, auth: 'test-owner-token' }
}

describe('server i18n (Slice 3)', () => {
  it('renders OAuth callback HTML according to Accept-Language with security headers and zero reflection', async () => {
    let shouldSucceed = true
    const server = createHttpServer((req, res) => {
      void oauthCallback(req, res, {
        complete: async () => {
          if (!shouldSucceed) throw new Error('SENSITIVE_OAUTH_FAILURE_DETAIL')
          return { accountId: 'acc-1', kind: 'mcp', status: 'connected' } as never
        },
      } as never)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing test HTTP listener')
    const baseUrl = `http://127.0.0.1:${address.port}`

    try {
      const cases = [
        { header: 'en-US,en;q=0.9', lang: 'en', okTitle: 'App Authorization Complete', errTitle: 'App Authorization Invalid or Expired', okBody: 'You can close this page and return to Hachimi.', errBody: 'You can close this page and return to Hachimi to reconnect.' },
        { header: 'zh-CN,zh;q=0.9', lang: 'zh-CN', okTitle: '应用授权已完成', errTitle: '应用授权无效或已过期', okBody: '可关闭此页并返回 Hachimi。', errBody: '可关闭此页并返回 Hachimi 重新发起授权。' },
        { header: 'zh-TW,en;q=0.8', lang: 'zh-CN', okTitle: '应用授权已完成', errTitle: '应用授权无效或已过期', okBody: '可关闭此页并返回 Hachimi。', errBody: '可关闭此页并返回 Hachimi 重新发起授权。' },
        { header: 'ja-JP', lang: 'en', okTitle: 'App Authorization Complete', errTitle: 'App Authorization Invalid or Expired', okBody: 'You can close this page and return to Hachimi.', errBody: 'You can close this page and return to Hachimi to reconnect.' },
        { header: undefined, lang: 'en', okTitle: 'App Authorization Complete', errTitle: 'App Authorization Invalid or Expired', okBody: 'You can close this page and return to Hachimi.', errBody: 'You can close this page and return to Hachimi to reconnect.' },
      ]

      for (const item of cases) {
        const headers: Record<string, string> = item.header ? { 'accept-language': item.header } : {}

        shouldSucceed = true
        const ok = await fetch(`${baseUrl}${oauthCallbackPath}?code=SECRET_CODE_123&state=SECRET_STATE_456`, { headers })
        expect(ok.status).toBe(200)
        expect(ok.headers.get('content-type')).toBe('text/html; charset=utf-8')
        expect(ok.headers.get('cache-control')).toBe('no-store')
        expect(ok.headers.get('referrer-policy')).toBe('no-referrer')
        expect(ok.headers.get('content-security-policy')).toBe(oauthCallbackCsp)
        expect(ok.headers.get('x-content-type-options')).toBe('nosniff')
        const okHtml = await ok.text()
        expect(okHtml).toContain(`<html lang="${item.lang}">`)
        expect(okHtml).toContain(item.okTitle)
        expect(okHtml).toContain(item.okBody)
        expect(okHtml).not.toContain('SECRET_CODE_123')
        expect(okHtml).not.toContain('SECRET_STATE_456')

        shouldSucceed = false
        const fail = await fetch(`${baseUrl}${oauthCallbackPath}?error=SECRET_ERROR_PARAM&code=SECRET_CODE_123&state=SECRET_STATE_456`, { headers })
        expect(fail.status).toBe(400)
        expect(fail.headers.get('cache-control')).toBe('no-store')
        expect(fail.headers.get('referrer-policy')).toBe('no-referrer')
        expect(fail.headers.get('content-security-policy')).toBe(oauthCallbackCsp)
        expect(fail.headers.get('x-content-type-options')).toBe('nosniff')
        const failHtml = await fail.text()
        expect(failHtml).toContain(`<html lang="${item.lang}">`)
        expect(failHtml).toContain(item.errTitle)
        expect(failHtml).toContain(item.errBody)
        expect(failHtml).not.toContain('SECRET_ERROR_PARAM')
        expect(failHtml).not.toContain('SECRET_CODE_123')
        expect(failHtml).not.toContain('SECRET_STATE_456')
        expect(failHtml).not.toContain('SENSITIVE_OAUTH_FAILURE_DETAIL')
      }
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('migrates fresh and v27 databases to latest schema idempotently, preserves push tokens, and backfills permission_claimed', async () => {
    expect(latestVersion).toBeGreaterThanOrEqual(30)

    {
      using mem = openDatabase(':memory:')
      expectLatestSchema(mem)
      expect(mem.prepare('PRAGMA user_version').get()).toEqual({ user_version: latestVersion })
      const cols = mem.prepare("SELECT name, dflt_value FROM pragma_table_info('push_tokens')").all()
      expect(cols).toContainEqual({ name: 'locale', dflt_value: "'zh-CN'" })
      const receiptCols = mem.prepare("SELECT name, dflt_value FROM pragma_table_info('operation_receipts')").all()
      expect(receiptCols).toContainEqual({ name: 'permission_claimed', dflt_value: '0' })
    }

    const dir = await mkdtemp(join(tmpdir(), 'hch-v30-migrate-'))
    const dbPath = join(dir, 'gateway.sqlite')
    try {
      {
        using v29 = openDatabase(dbPath, 29)
        expect(v29.prepare('PRAGMA user_version').get()).toEqual({ user_version: 29 })
        const receiptCols = v29.prepare("SELECT name FROM pragma_table_info('operation_receipts')").all().map((row) => row.name)
        expect(receiptCols).not.toContain('permission_claimed')
        v29.prepare('INSERT INTO sessions (id, title, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?)').run('s-v29', 'legacy', 100, 100)
        v29.prepare('INSERT INTO messages (id, session_id, turn_id, seq, local_id, role, text, attachments, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run('m-v29', 's-v29', null, 1, null, 'user', 'hi', '[]', 100)
        v29.prepare("INSERT INTO turns (id, session_id, user_message_id, execution_status, run_epoch, started_at_ms, ended_at_ms) VALUES (?, ?, ?, 'completed', ?, ?, ?)")
          .run('t-v29', 's-v29', 'm-v29', 'ep', 100, 101)
        v29.prepare("INSERT INTO operation_receipts (id, turn_id, generation, tool_call_id, target_summary, status, created_at_ms, updated_at_ms) VALUES (?, ?, 1, ?, ?, 'dispatched_unknown', 100, 100)")
          .run('r-null', 't-v29', 'tc-null', null)
        v29.prepare("INSERT INTO operation_receipts (id, turn_id, generation, tool_call_id, target_summary, status, created_at_ms, updated_at_ms) VALUES (?, ?, 1, ?, ?, 'dispatched_unknown', 100, 100)")
          .run('r-target', 't-v29', 'tc-target', '后台命令')
      }

      {
        using upgraded = openDatabase(dbPath)
        expectLatestSchema(upgraded)
        expect(upgraded.prepare('PRAGMA user_version').get()).toEqual({ user_version: latestVersion })
        expect(upgraded.prepare('SELECT id, permission_claimed FROM operation_receipts ORDER BY id').all()).toEqual([
          { id: 'r-null', permission_claimed: 0 },
          { id: 'r-target', permission_claimed: 1 },
        ])
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }

    const pushDir = await mkdtemp(join(tmpdir(), 'hch-v28-migrate-'))
    const pushDbPath = join(pushDir, 'gateway.sqlite')
    try {
      {
        using v27 = openDatabase(pushDbPath, 27)
        expect(v27.prepare('PRAGMA user_version').get()).toEqual({ user_version: 27 })
        const cols = v27.prepare("SELECT name FROM pragma_table_info('push_tokens')").all().map((row) => row.name)
        expect(cols).not.toContain('locale')
        v27.prepare('INSERT INTO push_tokens (token, created_at_ms, updated_at_ms, device_id) VALUES (?, ?, ?, ?)').run(
          'legacy-v27-token',
          100,
          100,
          null,
        )
      }

      {
        using upgraded = openDatabase(pushDbPath)
        expectLatestSchema(upgraded)
        expect(upgraded.prepare('PRAGMA user_version').get()).toEqual({ user_version: latestVersion })
        expect(listPushTokens(upgraded)).toEqual([
          { token: 'legacy-v27-token', updated_at_ms: 100, locale: 'zh-CN' },
        ])
        registerPushToken(upgraded, 'en-token', 200, null, 'en')
        registerPushToken(upgraded, 'en-token', 201, null)
        expect(listPushTokens(upgraded)).toEqual([
          { token: 'legacy-v27-token', updated_at_ms: 100, locale: 'zh-CN' },
          { token: 'en-token', updated_at_ms: 201, locale: 'en' },
        ])
      }

      {
        using reopened = openDatabase(pushDbPath)
        expectLatestSchema(reopened)
        expect(listPushTokens(reopened)).toEqual([
          { token: 'legacy-v27-token', updated_at_ms: 100, locale: 'zh-CN' },
          { token: 'en-token', updated_at_ms: 201, locale: 'en' },
        ])
      }
    } finally {
      await rm(pushDir, { recursive: true, force: true })
    }
  })

  it('keeps POST /api/push-tokens strict { token } schema, derives locale from Accept-Language, and preserves locale when omitted', async () => {
    const f = await gatewayFixture()
    try {
      const rejected = await f.request('/api/push-tokens', 'POST', { token: 'tok-bad', locale: 'en' }, f.auth, {
        'accept-language': 'en-US',
      })
      expect(rejected.status).toBe(400)

      expect((await f.request('/api/push-tokens', 'POST', { token: 'tok-default' }, f.auth)).status).toBe(204)
      expect((await f.request('/api/push-tokens', 'POST', { token: 'tok-en' }, f.auth, { 'accept-language': 'en-US' })).status).toBe(204)
      expect((await f.request('/api/push-tokens', 'POST', { token: 'tok-en' }, f.auth)).status).toBe(204)
      expect((await f.request('/api/push-tokens', 'POST', { token: 'tok-ja' }, f.auth, { 'accept-language': 'ja-JP' })).status).toBe(204)
      expect((await f.request('/api/push-tokens', 'POST', { token: 'tok-tw' }, f.auth, { 'accept-language': 'zh-TW' })).status).toBe(204)

      using db = openDatabase(f.dbPath)
      expect(listPushTokens(db)).toEqual([
        { token: 'tok-default', updated_at_ms: expect.any(Number), locale: 'zh-CN' },
        { token: 'tok-en', updated_at_ms: expect.any(Number), locale: 'en' },
        { token: 'tok-ja', updated_at_ms: expect.any(Number), locale: 'en' },
        { token: 'tok-tw', updated_at_ms: expect.any(Number), locale: 'zh-CN' },
      ])

      expect((await f.request('/api/push-tokens', 'POST', { token: 'tok-en' }, f.auth, { 'accept-language': 'zh-CN' })).status).toBe(204)
      expect(listPushTokens(db).find((row) => row.token === 'tok-en')?.locale).toBe('zh-CN')

      // Raw HTTP request with zero Accept-Language header also preserves stored locale
      expect((await f.request('/api/push-tokens', 'POST', { token: 'tok-en' }, f.auth, { 'accept-language': 'en-US' })).status).toBe(204)
      const rawStatus = await new Promise<number | undefined>((resolve, reject) => {
        const req = httpRequest(`${f.url}/api/push-tokens`, {
          method: 'POST',
          headers: { authorization: `Bearer ${f.auth}`, 'content-type': 'application/json' },
        }, (res) => {
          res.resume()
          resolve(res.statusCode)
        })
        req.on('error', reject)
        req.end(JSON.stringify({ token: 'tok-en' }))
      })
      expect(rawStatus).toBe(204)
      expect(listPushTokens(db).find((row) => row.token === 'tok-en')?.locale).toBe('en')
    } finally {
      await f.close()
    }
  })

  it('dispatches per-device Chinese and English APNs payloads from a single outbox item with zero canary leakage', async () => {
    using db = openDatabase(':memory:')
    const session = createSession(db, '双语推送会话', 1000)
    registerPushToken(db, 'device-zh', 1000, null, 'zh-CN')
    registerPushToken(db, 'device-en', 1000, null, 'en')
    insertOutbox(db, {
      kind: 'done',
      sessionId: session.id,
      dedupeKey: 'turn-123',
      payload: { messageId: 'msg-secret-canary-check' },
      now: 1001,
    })
    const delivery = claimDelivery(db, 1001)!
    expect(delivery).toBeDefined()

    const apns = await localApns((request, stream) => {
      if (request.token === 'device-zh' || request.token === 'device-en') answerApns(stream, 200)
      else answerApns(stream, 410, 'Unregistered')
    })
    const client = createApnsClient({ mode: 'isolated', url: apns.url, topic: 'com.hachimi.test', credentials: apnsCredentials })

    try {
      const result = await dispatchPush(db, client, delivery, () => false)
      expect(result).toEqual({ outcome: { result: 'sent', tokens: 2 } })
      expect(apns.requests).toHaveLength(2)

      const zhReq = apns.requests.find((req) => req.token === 'device-zh')
      const enReq = apns.requests.find((req) => req.token === 'device-en')
      expect(zhReq?.payload).toEqual({
        aps: {
          alert: { title: '任务已完成', body: '打开 Hachimi 查看任务结果' },
          sound: 'default',
          'thread-id': session.id,
        },
        body: { kind: 'done', sessionId: session.id, turnId: 'turn-123' },
      })
      expect(enReq?.payload).toEqual({
        aps: {
          alert: { title: 'Task Completed', body: 'Open Hachimi to view the result' },
          sound: 'default',
          'thread-id': session.id,
        },
        body: { kind: 'done', sessionId: session.id, turnId: 'turn-123' },
      })
      expect(JSON.stringify(apns.requests)).not.toContain('msg-secret-canary-check')
    } finally {
      client.close()
      await apns.close()
    }
  })

  it('allows accept-language in REST and Pairing CORS preflight while keeping VPS same-origin guard intact', async () => {
    const f = await gatewayFixture(true)
    try {
      const restOptions = await f.request('/api/push-tokens', 'OPTIONS', undefined, undefined, {
        origin: 'capacitor://localhost',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, content-type, accept-language',
      })
      expect(restOptions.status).toBe(204)
      expect(restOptions.headers.get('access-control-allow-origin')).toBe('*')
      expect(restOptions.headers.get('access-control-allow-headers')).toContain('accept-language')

      const redeemOptions = await f.request('/api/pairing/redeem', 'OPTIONS', undefined, undefined, {
        origin: 'https://pair.example.com',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type, accept-language',
      })
      expect(redeemOptions.status).toBe(204)
      expect(redeemOptions.headers.get('access-control-allow-origin')).toBe('https://pair.example.com')
      expect(redeemOptions.headers.get('access-control-allow-headers')).toBe('content-type, accept-language')

      const createOptions = await f.request('/api/pairing/create', 'OPTIONS', undefined, undefined, {
        origin: 'tauri://localhost',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, content-type, accept-language',
      })
      expect(createOptions.status).toBe(204)
      expect(createOptions.headers.get('access-control-allow-origin')).toBe('tauri://localhost')
      expect(createOptions.headers.get('access-control-allow-headers')).toBe('authorization, content-type, accept-language')
    } finally {
      await f.close()
    }
  })

  it('localizes non-machine HTTP errors based on Accept-Language while preserving machine error codes', async () => {
    const f = await gatewayFixture(true)
    try {
      const unauthDefault = await f.request('/api/sessions', 'GET')
      expect(unauthDefault.status).toBe(401)
      expect(await unauthDefault.json()).toEqual({ error: '需要有效的 Bearer Token' })

      const unauthZh = await f.request('/api/sessions', 'GET', undefined, undefined, { 'accept-language': 'zh-CN' })
      expect(unauthZh.status).toBe(401)
      expect(await unauthZh.json()).toEqual({ error: '需要有效的 Bearer Token' })

      const unauthEn = await f.request('/api/sessions', 'GET', undefined, undefined, { 'accept-language': 'en-US' })
      expect(unauthEn.status).toBe(401)
      expect(await unauthEn.json()).toEqual({ error: 'Valid Bearer token is required' })

      const unauthJa = await f.request('/api/sessions', 'GET', undefined, undefined, { 'accept-language': 'ja-JP' })
      expect(unauthJa.status).toBe(401)
      expect(await unauthJa.json()).toEqual({ error: 'Valid Bearer token is required' })

      const crossSiteEn = await f.request('/api/sessions', 'GET', undefined, f.auth, {
        origin: 'https://evil.example',
        'accept-language': 'en-US',
      })
      expect(crossSiteEn.status).toBe(403)
      expect(await crossSiteEn.json()).toEqual({ error: 'Cross-site request rejected' })

      const missingEn = await f.request(`/api/sessions/${randomUUID()}/snapshot`, 'GET', undefined, f.auth, {
        'accept-language': 'en-US',
      })
      expect(missingEn.status).toBe(404)
      expect(await missingEn.json()).toEqual({ error: 'Resource not found' })

      const invalidFieldsEn = await f.request('/api/reminders', 'POST', {
        expression: 'not-a-cron',
        timeZone: 'Invalid/Zone',
        message: 'hi',
      }, f.auth, { 'accept-language': 'en-US' })
      expect(invalidFieldsEn.status).toBe(400)
      expect(await invalidFieldsEn.json()).toEqual({ error: 'Invalid request fields' })

      const invalidReminderEn = await f.request('/api/reminders', 'POST', {
        sessionId: randomUUID(),
        expression: 'not-a-cron',
        timeZone: 'Invalid/Zone',
        message: 'hi',
      }, f.auth, { 'accept-language': 'en-US' })
      expect(invalidReminderEn.status).toBe(400)
      expect(await invalidReminderEn.json()).toEqual({ error: 'Invalid cron expression or IANA timezone' })

      const memoryPatchEn = await f.request('/api/memory/soul', 'PATCH', { text: 'override' }, f.auth, {
        'accept-language': 'en-US',
      })
      expect(memoryPatchEn.status).toBe(405)
      expect(await memoryPatchEn.json()).toEqual({
        error: 'Memory is automatically maintained by conversations and cannot be edited manually',
      })

      const badJsonEn = await fetch(f.url + '/api/sessions', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${f.auth}`,
          'content-type': 'application/json',
          'accept-language': 'en-US',
        },
        body: '{invalid-json',
      })
      expect(badJsonEn.status).toBe(400)
      expect(await badJsonEn.json()).toEqual({ error: 'Invalid JSON' })

      // Machine error codes must NEVER be translated even with Accept-Language: en-US
      const invalidPairing = await f.request('/api/pairing/redeem', 'POST', {
        code: 'nonexistent-code',
        deviceName: 'Phone',
      }, undefined, { 'accept-language': 'en-US', 'x-forwarded-for': '198.51.100.1' })
      expect(invalidPairing.status).toBe(400)
      expect(await invalidPairing.json()).toEqual({ error: 'invalid_pairing' })

      const vaultUnconfigured = await f.request('/api/apps/composio/key', 'POST', {
        key: 'ak_test_key_12345',
      }, f.auth, { 'accept-language': 'en-US' })
      expect(vaultUnconfigured.status).toBe(503)
      expect(await vaultUnconfigured.json()).toEqual({ error: 'vault_unconfigured' })

      const invalidToolkitQuery = await f.request('/api/apps/composio/toolkits?q=' + 'x'.repeat(201), 'GET', undefined, f.auth, {
        'accept-language': 'en-US',
      })
      expect(invalidToolkitQuery.status).toBe(400)
      expect(await invalidToolkitQuery.json()).toEqual({ error: 'apps_composio_toolkit_query_invalid' })

      const lockedDevice = f.gateway.pairing.redeem({ code: f.gateway.pairing.create({ role: 'device' }, { source: 'ops' }).code, deviceName: 'Device' })!
      const forbiddenMachine = await f.request('/api/agy/auth/logout', 'POST', {}, lockedDevice.bearerToken, {
        'accept-language': 'en-US',
      })
      expect(forbiddenMachine.status).toBe(403)
      expect(await forbiddenMachine.json()).toEqual({ error: 'forbidden' })
    } finally {
      await f.close()
    }
  })
})
