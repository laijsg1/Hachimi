import { expectLatestSchema, removeContextSchema } from './support/schema.ts'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodePairingBundle, deviceListResponseSchema, encodePairingBundle, pairingCreateResponseSchema, pairingRedeemResponseSchema } from '@hachimi/protocol'
import { WebSocket } from 'ws'
import { expect, test } from 'vitest'
import { openDatabase } from '../src/db/database.ts'
import { invalidateBrokerState, vaultState } from '../src/db/broker.ts'
import { listPushTokens, registerPushToken } from '../src/db/outbox.ts'
import { insertPairingCode, redeemPairingCode } from '../src/db/pairing.ts'
import { opsPairingHandler } from '../src/http/pairing.ts'
import { createRestHandler } from '../src/http/rest.ts'
import { attachWebSocket } from '../src/http/websocket.ts'
import { createAuth, credentialDigest } from '../src/services/auth.ts'
import { createGateway, gatewayOptions } from '../src/services/gateway.ts'
import { createPairingService } from '../src/services/pairing.ts'
import { WorkbenchError } from '../src/services/workbench-error.ts'

const origin = 'https://pair.example.com'
const createPath = '/api/pairing/create'
const redeemPath = '/api/pairing/redeem'

test('pairing bundles round trip UTF-8 and accept only canonical HTTPS and explicit LAN HTTP origins', () => {
  const input = { v: 1 as const, code: 'synthetic-pairing-code', label: '手机' }
  for (const url of [origin, 'http://localhost:8787', 'http://127.0.0.1', 'http://10.1.2.3', 'http://172.16.1.9:8787',
    'http://172.31.0.1', 'http://192.168.1.2', 'http://169.254.2.3']) {
    const bundle = encodePairingBundle({ ...input, url })
    expect(bundle).toMatch(/^hachimi-pair-v1:[A-Za-z0-9_-]+$/)
    expect(decodePairingBundle(bundle)).toEqual({ ...input, url })
    expect(() => decodePairingBundle(bundle + '=')).toThrow()
  }
  for (const url of ['http://example.com', 'http://172.15.0.1', 'http://172.32.0.1', 'http://127.1', 'http://127.0.0.2',
    'http://169.253.0.1', 'http://192.169.1.2', 'https://PAIR.example.com', origin + '/', origin + '?', origin + '#',
    'https://user@pair.example.com', 'https://pair.example.com:443']) {
    expect(() => encodePairingBundle({ ...input, url })).toThrow()
  }
  expect(() => encodePairingBundle({ ...input, url: origin, code: 'x'.repeat(2048) })).toThrow()
  expect(() => decodePairingBundle('hachimi-pair-v1:' + 'a'.repeat(2048))).toThrow()
  expect(() => decodePairingBundle('hachimi-pair-v1:_w')).toThrow()
})

test('v7 migration preserves existing push registrations and restore invalidates pairing and device credentials', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'hch-pair-db-'))
  const path = join(directory, 'gateway.sqlite')
  try {
    {
      using db = openDatabase(path)
      registerPushToken(db, 'legacy-push', 1)
      removeContextSchema(db)
      db.exec(`
        DROP INDEX push_tokens_device;
        ALTER TABLE push_tokens DROP COLUMN device_id;
        DROP TABLE device_tokens;
        DROP TABLE pairing_codes;
        PRAGMA user_version = 7;
      `)
    }
    using db = openDatabase(path)
    expectLatestSchema(db)
    expect(db.prepare('SELECT device_id FROM push_tokens').get()?.device_id).toBeNull()
    let time = 1000
    const auth = createAuth('legacy-token', db)
    const pairing = createPairingService(db, { publicOrigin: origin }, () => undefined, () => time)
    const expired = pairing.create({ label: 'Expires' }, { source: 'ops' })
    time = expired.expiresAtMs
    expect(pairing.redeem({ code: expired.code, deviceName: 'Test' })).toBeUndefined()
    const invitation = pairing.create({ role: 'owner' }, { source: 'ops' })
    expect(db.prepare('SELECT count(*) AS count FROM pairing_codes').get()?.count).toBe(1)
    const device = pairing.redeem({ code: invitation.code, deviceName: 'Mac' })!
    const pending = pairing.create({}, { source: 'ops' })
    expect(db.prepare('SELECT typeof(token_hash) AS storage, length(token_hash) AS size FROM device_tokens').get()).toMatchObject({ storage: 'blob', size: 32 })
    expect(auth.authenticate('Bearer ' + device.bearerToken)).toMatchObject({ id: device.deviceId, role: 'owner' })
    registerPushToken(db, 'device-push', time, device.deviceId)
    db.exec('UPDATE vault_state SET backup_restore_pending = 1 WHERE id = 1')
    invalidateBrokerState(db, 'backup_restore', time)
    expect(vaultState(db).backupRestorePending).toBe(false)
    expect(pairing.redeem({ code: pending.code, deviceName: 'Unpaired' })).toBeUndefined()
    expect(auth.authenticate('Bearer ' + device.bearerToken)).toBeNull()
    expect(listPushTokens(db)).toEqual([{ token: 'legacy-push', updated_at_ms: 1, locale: 'zh-CN' }])
    using reopened = openDatabase(path)
    expectLatestSchema(reopened)
    expect(listPushTokens(reopened)).toEqual([{ token: 'legacy-push', updated_at_ms: 1, locale: 'zh-CN' }])
  } finally {
    await rm(directory, { force: true, recursive: true })
  }
})

test('the per-IP and global limits slide across the same 60-second window', () => {
  using db = openDatabase(':memory:')
  let time = 1000
  const pairing = createPairingService(db, {}, () => undefined, () => time)
  for (let ip = 0; ip < 12; ip++) {
    for (let attempt = 0; attempt < 5; attempt++) expect(pairing.limit('10.0.0.' + ip)).toBeUndefined()
    expect(pairing.limit('10.0.0.' + ip)).toBe(60)
  }
  expect(pairing.limit('10.0.0.13')).toBe(60)
  time += 59_001
  expect(pairing.limit('10.0.0.13')).toBe(1)
  time += 999
  expect(pairing.limit('10.0.0.13')).toBeUndefined()
})

async function fixture(localMode = true, ops?: { port: number; token: string }) {
  const base = await mkdtemp(join(tmpdir(), 'hch-pair-http-'))
  const tcp = createTcpServer((socket) => socket.on('error', () => socket.destroy()))
  tcp.listen(0, '127.0.0.1')
  await once(tcp, 'listening')
  const target = tcp.address()
  if (!target || typeof target === 'string') throw new Error('Missing test TCP listener')
  const dbPath = join(base, 'gateway.sqlite')
  const gateway = await createGateway({
    path: dbPath, token: 'legacy-token', localMode, publicOrigin: origin,
    ...(ops ? { opsPort: ops.port, vaultOpsToken: ops.token } : {}),
    launch: { executable: 'unused', args: [], cwd: base }, desktop: { host: '127.0.0.1', port: target.port },
  })
  const rest = createRestHandler(gateway)
  const server = createHttpServer(rest)
  server.on('checkContinue', rest)
  const closeWs = attachWebSocket(server, gateway)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const opsServer = ops ? createHttpServer(opsPairingHandler(gateway, ops.port)) : undefined
  if (opsServer && ops) {
    opsServer.listen(ops.port, '127.0.0.1')
    await once(opsServer, 'listening')
  }
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing test HTTP listener')
  const url = 'http://127.0.0.1:' + address.port
  const request = (path: string, method: string, body?: unknown, token?: string, headers: Record<string, string> = {}) => fetch(url + path, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }), ...headers },
  })
  async function close() {
    closeWs()
    server.closeAllConnections()
    opsServer?.closeAllConnections()
    await Promise.all([
      new Promise<void>((resolve) => server.close(() => resolve())),
      ...(opsServer ? [new Promise<void>((resolve) => opsServer.close(() => resolve()))] : []),
      new Promise<void>((resolve) => tcp.close(() => resolve())),
      gateway.close(),
    ])
    await rm(base, { recursive: true, force: true })
  }
  return { url, request, close, dbPath, pairing: gateway.pairing, auth: 'legacy-token' }
}

test('exact redeem dispatch enforces origin, sizes, socket IP and no 100-continue on a limited request', async () => {
  const f = await fixture()
  try {
    for (const deniedOrigin of ['null', 'https://evil.example.com', 'http://localhost.evil.example.com']) {
      for (const method of ['OPTIONS', 'POST']) {
        const result = await f.request(redeemPath, method, undefined, undefined, { origin: deniedOrigin })
        expect(result.status).toBe(403)
        expect(result.headers.get('access-control-allow-origin')).toBeNull()
      }
    }
    for (const allowedOrigin of [f.url, origin, 'tauri://localhost', 'http://tauri.localhost', 'capacitor://localhost',
      'http://localhost:8080', 'http://127.0.0.1:8080']) {
      const preflight = await f.request(redeemPath, 'OPTIONS', undefined, undefined, { origin: allowedOrigin })
      expect(preflight.status).toBe(204)
      expect(preflight.headers.get('access-control-allow-origin')).toBe(allowedOrigin)
      expect(preflight.headers.get('vary')).toBe('Origin')
    }
    for (const path of [redeemPath + '?', redeemPath + '?code=test', '/api/other/../pairing/redeem']) {
      const result = path.includes('..') ? await new Promise<number | undefined>((resolve, reject) => {
        const req = httpRequest(f.url + '/health', { method: 'POST', path, headers: { origin } }, (res) => {
          res.resume()
          resolve(res.statusCode)
        })
        req.once('error', reject).end()
      }) : (await f.request(path, 'POST', {}, undefined, { origin })).status
      expect(result).toBe(404)
    }
    const oversized = await f.request(redeemPath, 'POST', { code: 'x'.repeat(2048), deviceName: 'Phone' }, undefined, { origin })
    expect(oversized.status).toBe(413)
    for (let index = 0; index < 4; index++) {
      const result = await f.request(redeemPath, 'POST', { code: 'unknown', deviceName: 'Phone' }, undefined, {
        origin, 'x-forwarded-for': '10.0.0.' + index,
      })
      expect(result.status).toBe(400)
      expect(result.headers.get('access-control-allow-origin')).toBe(origin)
      expect(await result.json()).toEqual({ error: 'invalid_pairing' })
    }
    const limited = await new Promise<{ status?: number; retry?: string }>((resolve, reject) => {
      const req = httpRequest(f.url + redeemPath, {
        method: 'POST', headers: { expect: '100-continue', 'content-length': '25', 'x-forwarded-for': '10.10.10.10' },
      }, (res) => {
        res.resume()
        resolve({ status: res.statusCode, retry: res.headers['retry-after'] })
      })
      req.once('continue', () => reject(new Error('Rate limited request received 100 Continue')))
      req.once('error', reject)
      req.flushHeaders()
    })
    expect(limited.status).toBe(429)
    expect(Number(limited.retry)).toBeGreaterThan(0)
  } finally {
    await f.close()
  }
})

test('an incomplete redemption body times out without consuming the code', async () => {
  const f = await fixture()
  try {
    const { code } = await issue(f, 'device')
    const result = await new Promise<{ status?: number; continued: boolean }>((resolve, reject) => {
      let continued = false
      const req = httpRequest(f.url + redeemPath, {
        method: 'POST', headers: { expect: '100-continue', 'content-length': '128', 'content-type': 'application/json' },
      }, (response) => {
        response.resume()
        resolve({ status: response.statusCode, continued })
      })
      req.once('continue', () => {
        continued = true
        req.write('{"code":"' + code + '"')
      })
      req.once('error', reject)
      req.flushHeaders()
    })
    expect(result).toEqual({ status: 408, continued: true })
    expect((await f.request(redeemPath, 'POST', { code, deviceName: 'Phone' })).status).toBe(201)
  } finally {
    await f.close()
  }
}, 10_000)

async function issue(f: Awaited<ReturnType<typeof fixture>>, role: 'owner' | 'device') {
  const create = await f.request(createPath, 'POST', { role }, f.auth)
  expect(create.status).toBe(201)
  return pairingCreateResponseSchema.parse(await create.json())
}

async function openSocket(url: string) {
  const socket = new WebSocket(url)
  await once(socket, 'open')
  return socket
}

test('one concurrent redeem wins and device revocation drops WS and VNC, invalidates tickets, and releases a takeover', async () => {
  const f = await fixture()
  try {
    const { code } = await issue(f, 'device')
    const replies = await Promise.all([1, 2].map(() => f.request(redeemPath, 'POST', { code, deviceName: 'Phone' })))
    expect(replies.map((reply) => reply.status).sort()).toEqual([201, 400])
    const winner = replies.find((reply) => reply.status === 201)!
    expect(winner.headers.get('cache-control')).toBe('no-store')
    expect(await replies.find((reply) => reply.status === 400)!.json()).toEqual({ error: 'invalid_pairing' })
    const { deviceId, bearerToken, role } = pairingRedeemResponseSchema.parse(await winner.json())
    expect(role).toBe('device')
    const ordinary = deviceListResponseSchema.parse(await (await f.request('/api/devices', 'GET', undefined, bearerToken)).json())
    expect(ordinary.devices).toMatchObject([{ id: deviceId, current: true }])
    expect(await (await f.request('/api/devices', 'GET', undefined, f.auth)).json()).toMatchObject({ devices: [{ id: deviceId, current: false }] })
    expect((await f.request('/api/devices/someone-else', 'DELETE', undefined, bearerToken)).status).toBe(403)
    expect((await f.request(createPath, 'POST', {}, bearerToken)).status).toBe(404)
    expect((await f.request('/api/push-tokens', 'POST', { token: 'device-push' }, bearerToken)).status).toBe(204)
    const wsUrl = f.url.replace('http:', 'ws:')
    const regular = async () => wsUrl + '/ws?appState=active&ticket='
      + (await (await f.request('/api/ws-ticket', 'POST', undefined, bearerToken)).json()).ticket
    const desktop = async (mode: string) => wsUrl + '/ws/vnc?ticket='
      + (await (await f.request('/api/desktop/ticket', 'POST', { mode, deviceId: 'user-chosen' }, bearerToken)).json()).ticket
    const unused = [await regular(), await desktop('view')]
    const sockets = await Promise.all([regular(), desktop('takeover'), desktop('view')].map(async (url) => openSocket(await url)))
    const closed = Promise.all(sockets.map((socket) => once(socket, 'close')))
    expect((await f.request('/api/desktop/ticket', 'POST', { mode: 'takeover', deviceId: 'user-chosen' }, f.auth)).status).toBe(409)
    expect((await f.request('/api/devices/' + deviceId, 'DELETE', undefined, f.auth)).status).toBe(204)
    await closed
    expect((await f.request('/api/desktop/ticket', 'POST', { mode: 'takeover', deviceId: 'user-chosen' }, f.auth)).status).toBe(200)
    expect((await f.request('/api/devices', 'GET', undefined, bearerToken)).status).toBe(401)
    for (const url of unused) await expect(openSocket(url)).rejects.toThrow('401')
    using db = openDatabase(f.dbPath)
    expect(listPushTokens(db)).toEqual([])
  } finally {
    await f.close()
  }
})

test('LAN binding requires explicit opt in and local mode', () => {
  expect(gatewayOptions({}).bindHost).toBe('127.0.0.1')
  expect(() => gatewayOptions({ HACHIMI_BIND_HOST: '0.0.0.0', HACHIMI_ALLOW_LAN: '1' })).toThrow()
  expect(() => gatewayOptions({ HACHIMI_BIND_HOST: '0.0.0.0', HACHIMI_LOCAL_MODE: '1' })).toThrow()
  expect(gatewayOptions({ HACHIMI_BIND_HOST: '0.0.0.0', HACHIMI_LOCAL_MODE: '1', HACHIMI_ALLOW_LAN: '1' }).bindHost).toBe('0.0.0.0')
})

test('a paired VPS owner can issue a phone invitation for its gateway only', async () => {
  const f = await fixture(false)
  try {
    const onboarding = f.pairing.create({ role: 'owner' }, { source: 'ops' })
    const owner = f.pairing.redeem({ code: onboarding.code, deviceName: 'Mac' })!
    const options = await f.request(createPath, 'OPTIONS', undefined, undefined, { origin: 'tauri://localhost' })
    expect(options.status).toBe(204)
    expect(options.headers.get('access-control-allow-headers')).toContain('authorization')
    expect((await f.request(createPath, 'POST', {}, f.auth)).status).toBe(404)
    expect((await f.request(createPath, 'POST', {}, owner.bearerToken, { origin: 'https://stranger.example' })).status).toBe(403)
    expect((await f.request(createPath, 'POST', { url: 'https://stranger.example' }, owner.bearerToken)).status).toBe(400)
    const created = await f.request(createPath, 'POST', { role: 'owner', url: origin }, owner.bearerToken, { origin: 'tauri://localhost' })
    expect(created.status).toBe(201)
    const invitation = pairingCreateResponseSchema.parse(await created.json())
    expect(invitation.role).toBe('device')
    const bundle = decodePairingBundle(invitation.pairing)
    expect(bundle).toMatchObject({ url: origin, code: invitation.code })
    const redeemed = await f.request(redeemPath, 'POST', { code: bundle.code, deviceName: 'iPhone' }, undefined, { origin: 'capacitor://localhost' })
    expect(redeemed.status).toBe(201)
    const phone = pairingRedeemResponseSchema.parse(await redeemed.json())
    expect(phone.role).toBe('device')
    expect((await f.request(createPath, 'POST', {}, phone.bearerToken)).status).toBe(404)
    expect((await f.request(redeemPath, 'POST', { code: bundle.code, deviceName: 'Replay' })).status).toBe(400)
    expect((await f.request('/api/devices/' + owner.deviceId, 'DELETE', undefined, f.auth)).status).toBe(204)
    expect((await f.request(createPath, 'POST', {}, owner.bearerToken)).status).toBe(404)
  } finally {
    await f.close()
  }
})

test('ops pairing supports extended TTL and multi-use for device role, enforces boundaries, and handles concurrent races', async () => {
  const probe = createTcpServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const opsPort = (probe.address() as { port: number }).port
  await new Promise<void>((resolve) => probe.close(() => resolve()))

  const opsToken = 'synthetic-ops-secret'
  const f = await fixture(false, { port: opsPort, token: opsToken })
  const opsFetch = (body: unknown) => fetch(`http://127.0.0.1:${opsPort}${createPath}`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + opsToken, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

  try {
    // 1. Ops rejects owner + extended TTL or maxUses > 1
    for (const forbidden of [
      { role: 'owner', ttlSeconds: 3600 },
      { role: 'owner', maxUses: 2 },
      { role: 'owner', ttlSeconds: 86400, maxUses: 5 },
    ]) {
      const rejected = await opsFetch(forbidden)
      expect(rejected.status).toBe(400)
      expect(await rejected.json()).toEqual({ error: 'extended_pairing_owner_forbidden' })
    }

    // 2. Owner-device route rejects ttlSeconds or maxUses even in local or remote mode
    const ownerInvite = f.pairing.create({ role: 'owner' }, { source: 'ops' })
    const ownerDevice = f.pairing.redeem({ code: ownerInvite.code, deviceName: 'Owner Mac' })!
    for (const forbidden of [{ ttlSeconds: 3600 }, { maxUses: 1 }, { maxUses: 3 }]) {
      const rejected = await f.request(createPath, 'POST', forbidden, ownerDevice.bearerToken)
      expect(rejected.status).toBe(400)
      expect(await rejected.json()).toEqual({ error: 'pairing_options_forbidden' })
    }
    expect(() => f.pairing.create({ ttlSeconds: 600 }, { source: 'owner-device', requestOrigin: origin }))
      .toThrow(WorkbenchError)

    // 3. Ops issues long-lived multi-use code (device role) without leaking extra response fields
    const before = Date.now()
    const createdRes = await opsFetch({ label: 'App Review', ttlSeconds: 14 * 86400, maxUses: 2 })
    expect(createdRes.status).toBe(201)
    const created = pairingCreateResponseSchema.parse(await createdRes.json())
    expect(created.role).toBe('device')
    expect(created.expiresAtMs).toBeGreaterThanOrEqual(before + 14 * 86400 * 1000 - 1000)

    // 4. Concurrent HTTP race of 3 redemptions against maxUses = 2 yields exactly 2 successes and 1 failure
    const replies = await Promise.all([1, 2, 3].map((i) =>
      f.request(redeemPath, 'POST', { code: created.code, deviceName: 'Reviewer ' + i }),
    ))
    expect(replies.map((reply) => reply.status).sort()).toEqual([201, 201, 400])
    const redeemedIds = new Set<string>()
    for (const reply of replies) {
      if (reply.status === 201) {
        const parsed = pairingRedeemResponseSchema.parse(await reply.json())
        expect(parsed.role).toBe('device')
        redeemedIds.add(parsed.deviceId)
      } else {
        expect(await reply.json()).toEqual({ error: 'invalid_pairing' })
      }
    }
    expect(redeemedIds.size).toBe(2)

    using db = openDatabase(f.dbPath)
    expect(db.prepare('SELECT count(*) AS count FROM pairing_codes').get()).toEqual({ count: 0 })
  } finally {
    await f.close()
  }
})

test('failed device insert rolls back remaining_uses and v28 -> v29 migration preserves outstanding codes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hch-v29-migrate-'))
  const dbPath = join(dir, 'gateway.sqlite')
  try {
    // Rollback check on failed device_tokens insert
    {
      using mem = openDatabase(':memory:')
      const codeHash = credentialDigest('multi-use-code')
      const tokHash = credentialDigest('dup-token')
      insertPairingCode(mem, codeHash, 'Review', 'device', 100, 10_000, 2)
      expect(redeemPairingCode(mem, codeHash, { id: 'dev-1', hash: tokHash, name: 'First' }, 200)).toBe('device')
      // Trigger UNIQUE constraint failure on device_tokens.id
      expect(() => redeemPairingCode(mem, codeHash, { id: 'dev-1', hash: credentialDigest('other-tok'), name: 'Dup' }, 300)).toThrow()
      expect(mem.prepare('SELECT remaining_uses FROM pairing_codes WHERE code_hash = ?').get(codeHash)).toEqual({ remaining_uses: 1 })
      // Code is still redeemable once for a valid device
      expect(redeemPairingCode(mem, codeHash, { id: 'dev-2', hash: credentialDigest('valid-tok'), name: 'Second' }, 400)).toBe('device')
      expect(mem.prepare('SELECT remaining_uses FROM pairing_codes WHERE code_hash = ?').get(codeHash)).toBeUndefined()
    }

    // Genuine v28 -> v29 migration preserving outstanding v28 pairing code
    const legacyCodeHash = credentialDigest('legacy-v28-code')
    {
      using v28 = openDatabase(dbPath, 28)
      expect(v28.prepare('PRAGMA user_version').get()).toEqual({ user_version: 28 })
      expect(v28.prepare("SELECT name FROM pragma_table_info('pairing_codes')").all().map((row) => row.name)).not.toContain('remaining_uses')
      v28.prepare('INSERT INTO pairing_codes (code_hash, label, role, expires_at_ms, created_at_ms) VALUES (?, ?, ?, ?, ?)').run(
        legacyCodeHash, 'Legacy', 'device', 9_999_999_999_999, 100,
      )
    }
    {
      using upgraded = openDatabase(dbPath)
      expectLatestSchema(upgraded)
      expect(upgraded.prepare('SELECT remaining_uses FROM pairing_codes WHERE code_hash = ?').get(legacyCodeHash)).toEqual({ remaining_uses: 1 })
    }
    {
      using reopened = openDatabase(dbPath)
      expectLatestSchema(reopened)
      expect(redeemPairingCode(reopened, legacyCodeHash, { id: 'dev-legacy', hash: credentialDigest('tok-legacy'), name: 'Legacy Phone' }, 500)).toBe('device')
      expect(redeemPairingCode(reopened, legacyCodeHash, { id: 'dev-replay', hash: credentialDigest('tok-replay'), name: 'Replay Phone' }, 600)).toBeUndefined()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
