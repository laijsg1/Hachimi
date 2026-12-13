import { createHash, generateKeyPairSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openMemoryStore } from '../../push-relay/src/db/memory-store.ts'
import { createHandler } from '../../push-relay/src/handler.ts'
import { createRelayServer } from '../../push-relay/src/main.ts'
import { createNodeApnsSender } from '../../push-relay/src/node-apns.ts'
import { answerApns, localApns } from '../../../tools/hachimi-ctl/tests/support/apns.ts'
import { getAppSetting, saveAppSetting } from '../src/db/apps.ts'
import { invalidateBrokerState } from '../src/db/broker.ts'
import { openDatabase } from '../src/db/database.ts'
import { deletePushToken, insertOutbox, listPushTokens, registerPushToken } from '../src/db/outbox.ts'
import { createSession } from '../src/db/sessions.ts'
import { apnsFromEnvironment, resolvePushConfig } from '../src/push/apns-config.ts'
import { createOutboxWorker } from '../src/push/outbox-worker.ts'
import { createPushRelayClient } from '../src/push/relay-client.ts'
import { composioBrokerTransport } from '../src/security/composio-broker-transport.ts'
import { createOutboundHttp } from '../src/security/outbound-http.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { gatewayOptions } from '../src/services/gateway-options.ts'

const cleanups: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean()
})

function createTempStorage() {
  const dir = mkdtempSync(join(tmpdir(), 'hachimi-push-relay-test-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const keysPath = join(dir, 'vault.keys.json')
  writeFileSync(
    keysPath,
    JSON.stringify({ currentKeyId: 'fixture', keys: { fixture: randomBytes(32).toString('base64') } }),
    { mode: 0o600 },
  )
  const db = openDatabase(join(dir, 'hachimi.sqlite'))
  cleanups.push(() => db.close())
  const vault = createVaultStore(dir, keysPath)
  return { dir, keysPath, db, vault }
}

function createByokKeyFile(dir: string): string {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const keyPath = join(dir, 'apns-key-fixture.txt')
  writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), { mode: 0o600 })
  return keyPath
}

async function startHttpMock(handle: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) {
  const server = createServer((req, res) => {
    void Promise.resolve(handle(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500).end()
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanups.push(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing_mock_address')
  return { url: `http://127.0.0.1:${address.port}` }
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function sampleNotification(overrides: Partial<Parameters<ReturnType<typeof createPushRelayClient>['send']>[1]> = {}) {
  return {
    id: randomUUID(),
    kind: 'done' as const,
    sessionId: 'session-1',
    eventId: 'turn-1',
    locale: 'en' as const,
    ...overrides,
  }
}

describe('resolvePushConfig and gatewayOptions precedence', () => {
  it('enforces precedence across isolated, BYOK, sandbox guard, off/empty, default relay, and invalid URLs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hachimi-push-cfg-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const keyPath = createByokKeyFile(dir)

    // 1. Isolated ignores relay URLs
    const iso = resolvePushConfig({
      HACHIMI_APNS_URL: 'http://127.0.0.1:19999',
      HACHIMI_PUSH_RELAY_URL: 'https://push.example',
    }, true)
    expect(iso.mode).toBe('isolated')
    if (iso.mode === 'isolated') iso.client.close()

    // 2. Non-isolated rejects HACHIMI_APNS_URL
    expect(() => resolvePushConfig({ HACHIMI_APNS_URL: 'http://127.0.0.1:19999' }, false))
      .toThrow('APNs 本机替身仅可用于隔离模式')

    // 3. BYOK wins over relay URL (even invalid or off)
    const byok = resolvePushConfig({
      HACHIMI_APNS_KEY_ID: 'KEY123',
      HACHIMI_APNS_TEAM_ID: 'TEAM123',
      HACHIMI_APNS_KEY_PATH: keyPath,
      HACHIMI_APNS_TOPIC: 'com.hachimiagent.app',
      HACHIMI_PUSH_RELAY_URL: 'not-a-valid-url',
    }, false)
    expect(byok.mode).toBe('direct')
    if (byok.mode === 'direct') byok.client.close()

    expect(() => resolvePushConfig({ HACHIMI_APNS_KEY_ID: 'KEY123' }, false))
      .toThrow('APNs 配置不完整')

    // 4. Ambiguous sandbox without BYOK and without explicit relay URL
    expect(() => resolvePushConfig({
      HACHIMI_APNS_ENV: 'sandbox',
      HACHIMI_DEFAULT_PUSH_RELAY_URL: 'https://push.hachimi-agent.com',
    }, false)).toThrow('HACHIMI_APNS_ENV=sandbox 需配合自有 APNs 凭据或显式中转地址')

    // Explicit relay URL allows sandbox env var or explicit off
    expect(resolvePushConfig({
      HACHIMI_APNS_ENV: 'sandbox',
      HACHIMI_PUSH_RELAY_URL: 'https://sandbox-push.example',
    }, false)).toEqual({ mode: 'relay', url: 'https://sandbox-push.example', registrationToken: undefined })

    // 5. Explicit off / empty disables push even when default relay is injected
    expect(resolvePushConfig({
      HACHIMI_PUSH_RELAY_URL: 'OFF',
      HACHIMI_DEFAULT_PUSH_RELAY_URL: 'https://push.hachimi-agent.com',
    }, false)).toEqual({ mode: 'disabled' })
    expect(resolvePushConfig({
      HACHIMI_PUSH_RELAY_URL: '   ',
      HACHIMI_DEFAULT_PUSH_RELAY_URL: 'https://push.hachimi-agent.com',
    }, false)).toEqual({ mode: 'disabled' })

    // Fallback default relay
    expect(resolvePushConfig({
      HACHIMI_DEFAULT_PUSH_RELAY_URL: 'https://push.hachimi-agent.com/',
      HACHIMI_PUSH_RELAY_REGISTRATION_TOKEN: 'reg-secret',
    }, false)).toEqual({
      mode: 'relay',
      url: 'https://push.hachimi-agent.com',
      registrationToken: 'reg-secret',
    })

    // Loopback HTTP relay requires explicit numeric port
    expect(resolvePushConfig({ HACHIMI_PUSH_RELAY_URL: 'http://127.0.0.1:18792' }, false))
      .toEqual({ mode: 'relay', url: 'http://127.0.0.1:18792', registrationToken: undefined })
    expect(resolvePushConfig({ HACHIMI_PUSH_RELAY_URL: 'http://[::1]:18792' }, false))
      .toEqual({ mode: 'relay', url: 'http://[::1]:18792', registrationToken: undefined })

    for (const bad of [
      'http://push.example',
      'http://127.0.0.1',
      'http://127.0.0.1:0',
      'http://localhost:18792',
      'https://push.hachimi-agent.com/v1',
      'https://push.hachimi-agent.com?a=1',
    ]) {
      expect(() => resolvePushConfig({ HACHIMI_PUSH_RELAY_URL: bad }, false))
        .toThrow('push_relay_origin_invalid')
    }

    expect(resolvePushConfig({}, false)).toEqual({ mode: 'unconfigured' })
    expect(apnsFromEnvironment({ HACHIMI_DEFAULT_PUSH_RELAY_URL: 'https://push.hachimi-agent.com' }, false)).toBeUndefined()

    // gatewayOptions wiring
    const optsRelay = gatewayOptions({
      HACHIMI_DEFAULT_PUSH_RELAY_URL: 'https://push.hachimi-agent.com',
      HACHIMI_PUSH_RELAY_REGISTRATION_TOKEN: 'tok-1',
    })
    expect(optsRelay.pushRelayUrl).toBe('https://push.hachimi-agent.com')
    expect(optsRelay.pushRelayRegistrationToken).toBe('tok-1')
    expect(optsRelay.pushDisabled).toBeUndefined()

    const optsDisabled = gatewayOptions({
      HACHIMI_PUSH_RELAY_URL: 'off',
      HACHIMI_DEFAULT_PUSH_RELAY_URL: 'https://push.hachimi-agent.com',
    })
    expect(optsDisabled.pushDisabled).toBe(true)
    expect(optsDisabled.pushRelayUrl).toBeUndefined()

    const optsByok = gatewayOptions({
      HACHIMI_APNS_KEY_ID: 'KEY123',
      HACHIMI_APNS_TEAM_ID: 'TEAM123',
      HACHIMI_APNS_KEY_PATH: keyPath,
      HACHIMI_APNS_TOPIC: 'com.hachimiagent.app',
    })
    expect(optsByok.apnsKeyPath).toBe(resolve(keyPath))
    optsByok.apns?.close()
  })
})

describe('outbox explicit push-disabled suppression', () => {
  it('terminally suppresses deliveries when disabled instead of retrying hourly', async () => {
    const { db } = createTempStorage()
    const now = Date.UTC(2026, 11, 13, 10)
    const session = createSession(db, 'main', now)
    registerPushToken(db, 'aa'.repeat(32), now)
    insertOutbox(db, { kind: 'done', sessionId: session.id, dedupeKey: 'turn-disabled', payload: { messageId: 'm1' }, now })

    const worker = createOutboxWorker(db, 'disabled', () => false, undefined, () => now)
    await worker.flush()
    await worker.close()

    const row = db.prepare('SELECT status, outcome FROM delivery_outbox WHERE dedupe_key = ?').get('turn-disabled') as {
      status: string
      outcome: string
    }
    expect(row.status).toBe('skipped')
    expect(JSON.parse(row.outcome)).toEqual({ result: 'suppressed', reason: 'push-disabled' })

    // Contrast with undefined (unconfigured) which keeps pending retry
    insertOutbox(db, { kind: 'done', sessionId: session.id, dedupeKey: 'turn-unconfigured', payload: { messageId: 'm2' }, now })
    const unconfiguredWorker = createOutboxWorker(db, undefined, () => false, undefined, () => now)
    await unconfiguredWorker.flush()
    await unconfiguredWorker.close()

    const row2 = db.prepare('SELECT status, outcome FROM delivery_outbox WHERE dedupe_key = ?').get('turn-unconfigured') as {
      status: string
      outcome: string
    }
    expect(row2.status).toBe('pending')
    expect(JSON.parse(row2.outcome)).toEqual({ result: 'failed', reason: 'apns-not-configured' })
  })
})

describe('composioBrokerTransport maxResponseBytes clamping', () => {
  it('respects tighter caller maxResponseBytes on loopback HTTP', async () => {
    const server = await startHttpMock((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' }).end('x'.repeat(1024))
    })
    const transport = composioBrokerTransport(server.url, createOutboundHttp({ isolated: true }))
    await expect(transport.send('/v1/push', { maxResponseBytes: 128 }))
      .rejects.toMatchObject({ code: 'outbound_response_limit' })
  })
})

describe('createPushRelayClient lifecycle, vault safety, and strict upstream classification', () => {
  it('lazily registers once across restarts, persists encrypted in Vault, and never writes token to SQLite', async () => {
    const { db, vault } = createTempStorage()
    let regCalls = 0
    const relayToken = 'f'.repeat(64)
    const server = await startHttpMock((req, res) => {
      if (req.url === '/v1/installations') {
        regCalls += 1
        res.writeHead(201, { 'content-type': 'application/json' })
          .end(JSON.stringify({ installationId: 'inst-1', token: relayToken }))
        return
      }
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-push-relay-upstream': 'apns',
      }).end(JSON.stringify({ status: 200, reason: '' }))
    })

    const outbound = createOutboundHttp({ isolated: true })
    const client1 = createPushRelayClient({ db, vault, outbound, relayUrl: server.url })
    cleanups.push(() => client1.close())

    const r1 = await client1.send('ab'.repeat(32), sampleNotification(), AbortSignal.timeout(4000))
    expect(r1).toEqual({ status: 200, reason: '' })
    expect(regCalls).toBe(1)

    const kvRaw = JSON.stringify(getAppSetting(db, 'push_relay_installation_v1'))
    expect(kvRaw).toContain('inst-1')
    expect(kvRaw).not.toContain(relayToken)

    // Simulated gateway restart with a new client instance reuses stored installation
    const client2 = createPushRelayClient({ db, vault, outbound, relayUrl: server.url })
    cleanups.push(() => client2.close())
    const r2 = await client2.send('ab'.repeat(32), sampleNotification(), AbortSignal.timeout(4000))
    expect(r2).toEqual({ status: 200, reason: '' })
    expect(regCalls).toBe(1)
  })

  it('coalesces concurrent registrations and isolates caller abort from sibling callers', async () => {
    const { db, vault } = createTempStorage()
    let regCalls = 0
    const regGate = createDeferred<void>()
    const regStarted = createDeferred<void>()
    const server = await startHttpMock(async (req, res) => {
      if (req.url === '/v1/installations') {
        regCalls += 1
        regStarted.resolve()
        await regGate.promise
        res.writeHead(201, { 'content-type': 'application/json' })
          .end(JSON.stringify({ installationId: 'inst-shared', token: 'a'.repeat(64) }))
        return
      }
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-push-relay-upstream': 'apns',
      }).end(JSON.stringify({ status: 200, reason: '' }))
    })

    const client = createPushRelayClient({ db, vault, outbound: createOutboundHttp({ isolated: true }), relayUrl: server.url })
    cleanups.push(() => client.close())

    const abortFirst = new AbortController()
    const p1 = client.send('ab'.repeat(32), sampleNotification(), abortFirst.signal)
    await regStarted.promise
    const p2 = client.send('cd'.repeat(32), sampleNotification(), AbortSignal.timeout(4000))

    abortFirst.abort()
    await expect(p1).rejects.toThrow()
    regGate.resolve()
    await expect(p2).resolves.toEqual({ status: 200, reason: '' })
    expect(regCalls).toBe(1)
  })

  it('handles vault locked/unconfigured, vault_binding_mismatch, and epoch invalidation', async () => {
    const { dir, keysPath, db, vault } = createTempStorage()
    let regCalls = 0
    const server = await startHttpMock((req, res) => {
      if (req.url === '/v1/installations') {
        regCalls += 1
        res.writeHead(201, { 'content-type': 'application/json' })
          .end(JSON.stringify({ installationId: `inst-${regCalls}`, token: String(regCalls).repeat(64) }))
        return
      }
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-push-relay-upstream': 'apns',
      }).end(JSON.stringify({ status: 200, reason: '' }))
    })

    // Unconfigured vault throws transient error without touching relay
    const unconfiguredVault = createVaultStore(dir, join(dir, 'missing-keys.json'))
    const lockedClient = createPushRelayClient({
      db,
      vault: unconfiguredVault,
      outbound: createOutboundHttp({ isolated: true }),
      relayUrl: server.url,
    })
    cleanups.push(() => lockedClient.close())
    await expect(lockedClient.send('ab'.repeat(32), sampleNotification(), AbortSignal.timeout(4000)))
      .rejects.toMatchObject({ code: 'vault_unconfigured' })
    expect(regCalls).toBe(0)

    // Ready vault registers inst-1
    const client = createPushRelayClient({
      db,
      vault,
      outbound: createOutboundHttp({ isolated: true }),
      relayUrl: server.url,
    })
    cleanups.push(() => client.close())
    await expect(client.send('ab'.repeat(32), sampleNotification(), AbortSignal.timeout(4000)))
      .resolves.toEqual({ status: 200, reason: '' })
    expect(regCalls).toBe(1)

    // Tamper stored recordId in kv_state to trigger vault_binding_mismatch -> forgets & re-registers
    const saved = getAppSetting(db, 'push_relay_installation_v1') as Record<string, unknown>
    saveAppSetting(db, 'push_relay_installation_v1', {
      ...saved,
      credential: { ...(saved.credential as Record<string, unknown>), recordId: 'app_missing' },
    })
    const clientMismatch = createPushRelayClient({
      db,
      vault: createVaultStore(dir, keysPath),
      outbound: createOutboundHttp({ isolated: true }),
      relayUrl: server.url,
    })
    cleanups.push(() => clientMismatch.close())
    await expect(clientMismatch.send('ab'.repeat(32), sampleNotification(), AbortSignal.timeout(4000)))
      .resolves.toEqual({ status: 200, reason: '' })
    expect(regCalls).toBe(2)

    // Epoch change invalidates existing registration and re-registers
    invalidateBrokerState(db, 'key_loss')
    await expect(clientMismatch.send('ab'.repeat(32), sampleNotification(), AbortSignal.timeout(4000)))
      .resolves.toEqual({ status: 200, reason: '' })
    expect(regCalls).toBe(3)
  })

  it('recovers once on 401, does NOT re-register on 403 disabled, and guards beforeSend & dead-token responses', async () => {
    const { db, vault } = createTempStorage()
    const now = Date.UTC(2026, 11, 13, 10)
    const session = createSession(db, 'main', now)
    const validDeviceToken = 'ee'.repeat(32)
    registerPushToken(db, validDeviceToken, now)

    let regCalls = 0
    let pushCalls = 0
    let scenario: '401_then_200' | '403_disabled' | 'unmarked_410' | 'contradictory_503' | 'mismatched_json' | 'unmarked_200' = '401_then_200'

    const server = await startHttpMock((req, res) => {
      if (req.url === '/v1/installations') {
        regCalls += 1
        res.writeHead(201, { 'content-type': 'application/json' })
          .end(JSON.stringify({ installationId: `inst-${regCalls}`, token: String(regCalls).repeat(64) }))
        return
      }
      pushCalls += 1
      if (scenario === '401_then_200') {
        if (pushCalls === 1) {
          res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }))
        } else {
          res.writeHead(200, { 'content-type': 'application/json', 'x-push-relay-upstream': 'apns' })
            .end(JSON.stringify({ status: 200, reason: '' }))
        }
        return
      }
      if (scenario === '403_disabled') {
        res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'installation_disabled' }))
        return
      }
      if (scenario === 'unmarked_410') {
        res.writeHead(410, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 410, reason: 'Unregistered' }))
        return
      }
      if (scenario === 'contradictory_503') {
        res.writeHead(503, { 'content-type': 'application/json', 'x-push-relay-upstream': 'apns' })
          .end(JSON.stringify({ status: 503, reason: 'BadDeviceToken' }))
        return
      }
      if (scenario === 'mismatched_json') {
        res.writeHead(410, { 'content-type': 'application/json', 'x-push-relay-upstream': 'apns' })
          .end(JSON.stringify({ status: 200, reason: 'Unregistered' }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/html' }).end('<html>captive portal</html>')
    })

    const client = createPushRelayClient({ db, vault, outbound: createOutboundHttp({ isolated: true }), relayUrl: server.url })
    cleanups.push(() => client.close())

    // 401 triggers one re-registration and succeeds; beforeSend fence invoked once per attempt
    let canSendCount = 0
    const res1 = await client.send(validDeviceToken, sampleNotification(), AbortSignal.timeout(4000), () => {
      canSendCount += 1
      return true
    })
    expect(res1).toEqual({ status: 200, reason: '' })
    expect(regCalls).toBe(2)
    expect(pushCalls).toBe(2)
    // 1 initial check before registration + 1 per send attempt (2) = 3
    expect(canSendCount).toBe(3)

    // Subsequent send with existing registration invokes fence before ensure and once inside beforeSend
    canSendCount = 0
    await client.send(validDeviceToken, sampleNotification(), AbortSignal.timeout(4000), () => {
      canSendCount += 1
      return true
    })
    expect(canSendCount).toBe(2)

    // 403 admin-disabled does NOT re-register and maps to transient 503
    scenario = '403_disabled'
    const res403 = await client.send(validDeviceToken, sampleNotification(), AbortSignal.timeout(4000))
    expect(res403).toEqual({ status: 503, reason: '' })
    expect(regCalls).toBe(2)

    // Unmarked 410, contradictory 503 BadDeviceToken, mismatched json.status, unmarked 200 HTML NEVER delete valid push tokens!
    const worker = createOutboxWorker(db, client, () => false, undefined, () => now)
    cleanups.push(() => worker.close())
    let expectedPushCalls = pushCalls
    for (const s of ['unmarked_410', 'contradictory_503', 'mismatched_json', 'unmarked_200'] as const) {
      scenario = s
      const dedupeKey = `turn-${s}`
      insertOutbox(db, { kind: 'done', sessionId: session.id, dedupeKey, payload: { messageId: dedupeKey }, now })
      await worker.flush()
      expectedPushCalls += 1
      expect(pushCalls).toBe(expectedPushCalls)
      expect(listPushTokens(db).map((t) => t.token)).toEqual([validDeviceToken])
      const row = db.prepare('SELECT status, outcome, attempts FROM delivery_outbox WHERE dedupe_key = ?').get(dedupeKey) as {
        status: string
        outcome: string
        attempts: number
      }
      expect(row.status).toBe('pending')
      expect(row.attempts).toBe(1)
      expect(JSON.parse(row.outcome)).toEqual({ result: 'failed', reason: 'HTTP 502' })
    }
  })

  it('validates APNs dead-token status/reason matrix and skips malformed local tokens without calling relay', async () => {
    const { db, vault } = createTempStorage()
    const now = Date.UTC(2026, 11, 13, 10)
    const session = createSession(db, 'main', now)
    let mockStatus = 200
    let mockReason = ''
    let pushCalls = 0

    const server = await startHttpMock((req, res) => {
      if (req.url === '/v1/installations') {
        res.writeHead(201, { 'content-type': 'application/json' })
          .end(JSON.stringify({ installationId: 'inst-matrix', token: 'c'.repeat(64) }))
        return
      }
      pushCalls += 1
      res.writeHead(mockStatus, { 'content-type': 'application/json', 'x-push-relay-upstream': 'apns' })
        .end(JSON.stringify({ status: mockStatus, reason: mockReason }))
    })
    const client = createPushRelayClient({ db, vault, outbound: createOutboundHttp({ isolated: true }), relayUrl: server.url })
    cleanups.push(() => client.close())

    // Malformed local token is rejected locally with 400 BadDeviceToken and removed from push_tokens without hitting relay
    registerPushToken(db, 'not-a-hex-token', now)
    const validTok = 'dd'.repeat(32)
    registerPushToken(db, validTok, now + 1)
    insertOutbox(db, { kind: 'done', sessionId: session.id, dedupeKey: 'malformed-mix', payload: { messageId: 'm1' }, now })
    const worker = createOutboxWorker(db, client, () => false, undefined, () => now)
    cleanups.push(() => worker.close())
    await worker.flush()
    expect(pushCalls).toBe(1)
    expect(listPushTokens(db).map((t) => t.token)).toEqual([validTok])

    // Valid dead-token pairs pass through; contradictory pairs map to 502 and never delete tokens
    const validDeadPairs: [number, string][] = [
      [410, 'Unregistered'],
      [410, 'ExpiredToken'],
      [400, 'BadDeviceToken'],
      [400, 'DeviceTokenNotForTopic'],
    ]
    for (const [status, reason] of validDeadPairs) {
      mockStatus = status
      mockReason = reason
      expect(await client.send(validTok, sampleNotification(), AbortSignal.timeout(4000))).toEqual({ status, reason })
    }

    const contradictoryPairs: [number, string][] = [
      [400, 'ExpiredToken'],
      [400, 'Unregistered'],
      [503, 'BadDeviceToken'],
      [410, ''],
    ]
    for (const [status, reason] of contradictoryPairs) {
      mockStatus = status
      mockReason = reason
      expect(await client.send(validTok, sampleNotification(), AbortSignal.timeout(4000))).toEqual({ status: 502, reason: '' })
    }
  })

  it('skips revoked device without retrying when token is deleted during in-flight registration', async () => {
    const { db, vault } = createTempStorage()
    const now = Date.UTC(2026, 11, 13, 10)
    const session = createSession(db, 'main', now)
    const tok = 'fa'.repeat(32)
    registerPushToken(db, tok, now)
    insertOutbox(db, { kind: 'done', sessionId: session.id, dedupeKey: 'revoked-in-flight', payload: { messageId: 'm-rev' }, now })

    const regStarted = createDeferred<void>()
    const regRelease = createDeferred<void>()
    let pushCalls = 0
    const server = await startHttpMock(async (req, res) => {
      if (req.url === '/v1/installations') {
        regStarted.resolve()
        await regRelease.promise
        res.writeHead(201, { 'content-type': 'application/json' })
          .end(JSON.stringify({ installationId: 'inst-rev', token: 'e'.repeat(64) }))
        return
      }
      pushCalls += 1
      res.writeHead(200, { 'content-type': 'application/json', 'x-push-relay-upstream': 'apns' })
        .end(JSON.stringify({ status: 200, reason: '' }))
    })

    const client = createPushRelayClient({ db, vault, outbound: createOutboundHttp({ isolated: true }), relayUrl: server.url })
    const worker = createOutboxWorker(db, client, () => false, undefined, () => now)
    cleanups.push(() => worker.close())

    const flushing = worker.flush()
    await regStarted.promise
    deletePushToken(db, tok)
    regRelease.resolve()
    await flushing

    expect(pushCalls).toBe(0)
    const row = db.prepare('SELECT status, outcome FROM delivery_outbox WHERE dedupe_key = ?').get('revoked-in-flight') as {
      status: string
      outcome: string
    }
    expect(row.status).toBe('skipped')
    expect(JSON.parse(row.outcome)).toEqual({ result: 'no_tokens' })
  })

  it('suppresses stale non-permission backlog deliveries older than 24h on upgrade without sending', async () => {
    const { db, vault } = createTempStorage()
    const now = Date.UTC(2026, 11, 13, 10)
    const staleAt = now - 25 * 3_600_000
    const session = createSession(db, 'main', staleAt)
    registerPushToken(db, 'bc'.repeat(32), staleAt)
    insertOutbox(db, { kind: 'done', sessionId: session.id, dedupeKey: 'stale-done', payload: { messageId: 'm-stale' }, now: staleAt })

    // Attempt 1 on previously unconfigured gateway leaves the delivery pending
    const beforeUpgrade = createOutboxWorker(db, undefined, () => false, undefined, () => staleAt)
    await beforeUpgrade.flush()
    await beforeUpgrade.close()

    let requests = 0
    const server = await startHttpMock((_req, res) => {
      requests += 1
      res.writeHead(500).end()
    })
    const client = createPushRelayClient({ db, vault, outbound: createOutboundHttp({ isolated: true }), relayUrl: server.url })
    const worker = createOutboxWorker(db, client, () => false, undefined, () => now)
    cleanups.push(() => worker.close())
    await worker.flush()

    expect(requests).toBe(0)
    const row = db.prepare('SELECT status, outcome FROM delivery_outbox WHERE dedupe_key = ?').get('stale-done') as {
      status: string
      outcome: string
    }
    expect(row.status).toBe('skipped')
    expect(JSON.parse(row.outcome)).toEqual({ result: 'suppressed', reason: 'stale-delivery' })
  })

  it('aborts cleanly if close() is called or canSend becomes false', async () => {
    const { db, vault } = createTempStorage()
    const server = await startHttpMock((req, res) => {
      if (req.url === '/v1/installations') {
        res.writeHead(201, { 'content-type': 'application/json' })
          .end(JSON.stringify({ installationId: 'inst-close', token: 'b'.repeat(64) }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-push-relay-upstream': 'apns' })
        .end(JSON.stringify({ status: 200, reason: '' }))
    })
    const client = createPushRelayClient({ db, vault, outbound: createOutboundHttp({ isolated: true }), relayUrl: server.url })
    await expect(client.send('ab'.repeat(32), sampleNotification(), AbortSignal.timeout(4000), () => false))
      .rejects.toThrow('ambient_inactive')
    client.close()
    await expect(client.send('ab'.repeat(32), sampleNotification(), AbortSignal.timeout(4000)))
      .rejects.toThrow()
  })
})

describe('end-to-end outbox -> local push-relay -> HTTP/2 fake APNs', () => {
  it('delivers 200, deletes tokens on 410/400, and retries 429/503 without deleting tokens', async () => {
    const { db, vault } = createTempStorage()
    const now = Date.UTC(2026, 11, 13, 11)
    const session = createSession(db, 'main', now)

    const tokOk = '11'.repeat(32)
    const tok410 = '22'.repeat(32)
    const tok400 = '33'.repeat(32)
    const tokRetry = '44'.repeat(32)

    let retryMode: '429' | '503' | '200' = '429'
    const apns = await localApns((req, stream) => {
      if (req.token === tok410) return answerApns(stream, 410, 'Unregistered')
      if (req.token === tok400) return answerApns(stream, 400, 'BadDeviceToken')
      if (req.token === tokRetry) {
        if (retryMode === '429') return answerApns(stream, 429, 'TooManyRequests')
        if (retryMode === '503') return answerApns(stream, 503, 'ServiceUnavailable')
      }
      answerApns(stream, 200)
    })
    cleanups.push(() => apns.close())

    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const sender = createNodeApnsSender()
    cleanups.push(() => sender.close())
    const store = openMemoryStore({ timingSafeEqual })
    const handler = createHandler({
      store,
      timingSafeEqual,
      apnsKeyId: 'E2EKEY1234',
      apnsTeamId: 'E2ETEAM123',
      apnsPrivateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      apnsOrigin: apns.url,
      sendApns: sender.send,
    })
    const relayServer = createRelayServer(handler)
    relayServer.listen(0, '127.0.0.1')
    await once(relayServer, 'listening')
    cleanups.push(async () => {
      await new Promise<void>((resolve) => {
        relayServer.close(() => resolve())
        relayServer.closeAllConnections()
      })
    })
    const addr = relayServer.address()
    if (!addr || typeof addr === 'string') throw new Error('missing_relay_addr')
    const relayUrl = `http://127.0.0.1:${addr.port}`

    const client = createPushRelayClient({
      db,
      vault,
      outbound: createOutboundHttp({ isolated: true }),
      relayUrl,
    })
    cleanups.push(() => client.close())

    registerPushToken(db, tokOk, now)
    registerPushToken(db, tok410, now)
    registerPushToken(db, tok400, now)
    insertOutbox(db, { kind: 'done', sessionId: session.id, dedupeKey: 'e2e-1', payload: { messageId: 'm1' }, now })

    let clock = now
    const worker = createOutboxWorker(db, client, () => false, undefined, () => clock)
    cleanups.push(() => worker.close())
    await worker.flush()

    const row1 = db.prepare('SELECT status, outcome FROM delivery_outbox WHERE dedupe_key = ?').get('e2e-1') as {
      status: string
      outcome: string
    }
    expect(JSON.parse(row1.outcome)).toMatchObject({ result: 'partial', delivered: 1, tokens: 3 })
    expect(row1.status).toBe('delivered')
    expect(apns.requests).toHaveLength(3)
    // tok410 and tok400 removed; tokOk preserved
    expect(listPushTokens(db).map((t) => t.token)).toEqual([tokOk])

    // 429 and 503 preserve token and schedule retry without re-delivering accepted tokOk
    registerPushToken(db, tokRetry, now + 1)
    insertOutbox(db, { kind: 'done', sessionId: session.id, dedupeKey: 'e2e-retry', payload: { messageId: 'm2' }, now: clock })
    await worker.flush()
    expect(apns.requests).toHaveLength(5)
    expect(listPushTokens(db).map((t) => t.token)).toEqual([tokOk, tokRetry])
    const row429 = db.prepare('SELECT status, outcome FROM delivery_outbox WHERE dedupe_key = ?').get('e2e-retry') as {
      status: string
      outcome: string
    }
    expect(row429.status).toBe('pending')
    expect(JSON.parse(row429.outcome)).toEqual({
      result: 'partial',
      tokens: 2,
      delivered: 1,
      reason: 'TooManyRequests',
    })

    retryMode = '503'
    clock += 5000
    await worker.flush()
    expect(apns.requests).toHaveLength(6)
    expect(listPushTokens(db).map((t) => t.token)).toEqual([tokOk, tokRetry])
    const row503 = db.prepare('SELECT status, outcome FROM delivery_outbox WHERE dedupe_key = ?').get('e2e-retry') as {
      status: string
      outcome: string
    }
    expect(row503.status).toBe('pending')
    expect(JSON.parse(row503.outcome)).toEqual({
      result: 'partial',
      tokens: 2,
      delivered: 1,
      reason: 'ServiceUnavailable',
    })

    retryMode = '200'
    clock += 10_000
    await worker.flush()
    expect(apns.requests).toHaveLength(7)
    expect(apns.requests[6]?.token).toBe(tokRetry)
    const rowDone = db.prepare('SELECT status, outcome FROM delivery_outbox WHERE dedupe_key = ?').get('e2e-retry') as {
      status: string
      outcome: string
    }
    expect(rowDone.status).toBe('delivered')
    expect(JSON.parse(rowDone.outcome)).toEqual({ result: 'sent', tokens: 2 })
    expect(createHash('sha256').update(tokOk).digest('hex')).toHaveLength(64)
  })
})
