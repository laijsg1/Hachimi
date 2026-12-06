import assert from 'node:assert/strict'
import { createHash, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, Server } from 'node:http'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { openD1Store } from '../src/db/d1-store.ts'
import type { D1DatabaseLike, D1StatementLike } from '../src/db/d1-store.ts'
import { openMemoryStore } from '../src/db/memory-store.ts'
import { createHandler } from '../src/handler.ts'
import { createBrokerServer } from '../src/main.ts'
import { acceptNodeWebSocket, connectNodeWebSocket } from '../src/node-ws.ts'
import type { VoiceServerFrame } from '../src/upstream.ts'
import worker from '../src/worker.ts'
import type {
  WebSocketPairLike,
  WorkerWebSocket,
  WorkerWebSocketCloseEvent,
  WorkerWebSocketMessageEvent,
} from '../src/worker-types.ts'

const openAiTestKey = 'test-openai-key-1234'
const geminiTestKey = 'test-gemini-key-5678'
const regTestSecret = 'test-reg-secret-9999'

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

async function listenServer(server: Server, t: TestContext): Promise<string> {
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
  return `http://127.0.0.1:${address.port}`
}

async function startMockWsServer(
  t: TestContext,
  onConnect: (ws: WorkerWebSocket, req: IncomingMessage) => void,
  rejectUpgrade?: (req: IncomingMessage) => number | undefined,
): Promise<string> {
  const server = createServer((_req, res) => res.writeHead(404).end())
  server.on('upgrade', (req, socket, head) => {
    const rejectStatus = rejectUpgrade?.(req)
    if (rejectStatus) {
      socket.end(`HTTP/1.1 ${rejectStatus} Rejected\r\nConnection: close\r\n\r\n`)
      return
    }
    const ws = acceptNodeWebSocket(req, socket, head)
    if (!ws) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }
    onConnect(ws, req)
  })
  return listenServer(server, t)
}

function createFrameReader(ws: WorkerWebSocket) {
  const frames: VoiceServerFrame[] = []
  const waiters: ((frame: VoiceServerFrame | null) => void)[] = []
  let closed = false
  const closedPromise = new Promise<number>((resolve) => {
    ws.addEventListener('close', (event) => {
      closed = true
      while (waiters.length > 0) waiters.shift()!(null)
      resolve(event.code ?? 1000)
    })
  })
  ws.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') return
    const frame = JSON.parse(event.data) as VoiceServerFrame
    const waiter = waiters.shift()
    if (waiter) waiter(frame)
    else frames.push(frame)
  })
  ws.accept()

  return {
    ws,
    closedPromise,
    async nextFrame(): Promise<VoiceServerFrame | null> {
      if (frames.length > 0) return frames.shift()!
      if (closed) return null
      return new Promise((resolve) => waiters.push(resolve))
    },
  }
}

function createMockD1(): D1DatabaseLike & {
  installations: Map<string, { id: string; token_hash: string; created_at_ms: number; last_seen_at_ms: number; disabled_at_ms: number | null }>
  usageDaily: Map<string, { used_seconds: number; reserved_seconds: number }>
  usageGlobalDaily: Map<string, { used_seconds: number; reserved_seconds: number }>
  usageMonthly: Map<string, { used_cents: number; reserved_cents: number }>
  leases: Map<string, { session_id: string; expires_at_ms: number }>
  failNext: boolean
} {
  const installations = new Map<string, { id: string; token_hash: string; created_at_ms: number; last_seen_at_ms: number; disabled_at_ms: number | null }>()
  const usageDaily = new Map<string, { used_seconds: number; reserved_seconds: number }>()
  const usageGlobalDaily = new Map<string, { used_seconds: number; reserved_seconds: number }>()
  const usageMonthly = new Map<string, { used_cents: number; reserved_cents: number }>()
  const leases = new Map<string, { session_id: string; expires_at_ms: number }>()
  const state = {
    installations,
    usageDaily,
    usageGlobalDaily,
    usageMonthly,
    leases,
    failNext: false,
    prepare(sql: string): D1StatementLike {
      const normalized = sql.replace(/\s+/gu, ' ').trim()
      const makeBound = (...values: (string | number)[]): D1StatementLike => ({
        bind() { throw new Error('unexpected_rebind') },
        async first<T>() {
          if (state.failNext) throw new Error('d1_offline')
          if (normalized.startsWith('SELECT id, token_hash')) {
            return (installations.get(String(values[0])) ?? null) as T | null
          }
          return null
        },
        async run() {
          if (state.failNext) throw new Error('d1_offline')
          if (normalized.startsWith('INSERT INTO installations')) {
            installations.set(String(values[1]), {
              id: String(values[0]),
              token_hash: String(values[1]),
              created_at_ms: Number(values[2]),
              last_seen_at_ms: Number(values[3]),
              disabled_at_ms: null,
            })
            return { success: true, meta: { changes: 1 } }
          }
          if (normalized.startsWith('UPDATE installations SET last_seen_at_ms')) {
            const id = String(values[1])
            const row = [...installations.values()].find((item) => item.id === id)
            if (row && row.last_seen_at_ms <= Number(values[2])) {
              row.last_seen_at_ms = Math.max(row.last_seen_at_ms, Number(values[0]))
              return { success: true, meta: { changes: 1 } }
            }
            return { success: true, meta: { changes: 0 } }
          }
          if (normalized.startsWith('INSERT INTO active_leases')) {
            const instId = String(values[0])
            const sessionId = String(values[1])
            const expiresAtMs = Number(values[2])
            const nowMs = Number(values[3])
            const existing = leases.get(instId)
            if (!existing || existing.expires_at_ms <= nowMs) {
              leases.set(instId, { session_id: sessionId, expires_at_ms: expiresAtMs })
              return { success: true, meta: { changes: 1 } }
            }
            return { success: true, meta: { changes: 0 } }
          }
          if (normalized.startsWith('DELETE FROM active_leases')) {
            const instId = String(values[0])
            const sessionId = String(values[1])
            const existing = leases.get(instId)
            if (existing?.session_id === sessionId) {
              leases.delete(instId)
              return { success: true, meta: { changes: 1 } }
            }
            return { success: true, meta: { changes: 0 } }
          }
          if (normalized.startsWith('INSERT OR IGNORE INTO usage_daily')) {
            const key = `${String(values[0])}\u0000${String(values[1])}`
            if (!usageDaily.has(key)) usageDaily.set(key, { used_seconds: 0, reserved_seconds: 0 })
            return { success: true, meta: { changes: 1 } }
          }
          if (normalized.startsWith('INSERT OR IGNORE INTO usage_global_daily')) {
            const key = String(values[0])
            if (!usageGlobalDaily.has(key)) usageGlobalDaily.set(key, { used_seconds: 0, reserved_seconds: 0 })
            return { success: true, meta: { changes: 1 } }
          }
          if (normalized.startsWith('INSERT OR IGNORE INTO usage_monthly')) {
            const key = `${String(values[0])}\u0000${String(values[1])}`
            if (!usageMonthly.has(key)) usageMonthly.set(key, { used_cents: 0, reserved_cents: 0 })
            return { success: true, meta: { changes: 1 } }
          }
          if (normalized.startsWith('UPDATE usage_daily SET reserved_seconds = reserved_seconds +')) {
            const delta = Number(values[0])
            const key = `${String(values[1])}\u0000${String(values[2])}`
            const cap = Number(values[4])
            const row = usageDaily.get(key)
            if (row && row.used_seconds + row.reserved_seconds + delta <= cap) {
              row.reserved_seconds += delta
              return { success: true, meta: { changes: 1 } }
            }
            return { success: true, meta: { changes: 0 } }
          }
          if (normalized.startsWith('UPDATE usage_daily SET reserved_seconds = max(0')) {
            const key = `${String(values[1])}\u0000${String(values[2])}`
            const row = usageDaily.get(key)
            if (row) row.reserved_seconds = Math.max(0, row.reserved_seconds - Number(values[0]))
            return { success: true, meta: { changes: 1 } }
          }
          if (normalized.startsWith('UPDATE usage_global_daily SET reserved_seconds = reserved_seconds +')) {
            const delta = Number(values[0])
            const key = String(values[1])
            const cap = Number(values[3])
            const row = usageGlobalDaily.get(key)
            if (row && row.used_seconds + row.reserved_seconds + delta <= cap) {
              row.reserved_seconds += delta
              return { success: true, meta: { changes: 1 } }
            }
            return { success: true, meta: { changes: 0 } }
          }
          if (normalized.startsWith('UPDATE usage_global_daily SET reserved_seconds = max(0')) {
            const row = usageGlobalDaily.get(String(values[1]))
            if (row) row.reserved_seconds = Math.max(0, row.reserved_seconds - Number(values[0]))
            return { success: true, meta: { changes: 1 } }
          }
          if (normalized.startsWith('UPDATE usage_monthly SET reserved_cents = reserved_cents +')) {
            const delta = Number(values[0])
            const key = `${String(values[1])}\u0000${String(values[2])}`
            const cap = Number(values[4])
            const row = usageMonthly.get(key)
            if (row && row.used_cents + row.reserved_cents + delta <= cap) {
              row.reserved_cents += delta
              return { success: true, meta: { changes: 1 } }
            }
            return { success: true, meta: { changes: 0 } }
          }
          if (normalized.startsWith('UPDATE usage_daily SET used_seconds')) {
            const key = `${String(values[2])}\u0000${String(values[3])}`
            const row = usageDaily.get(key)
            if (row) {
              row.used_seconds += Number(values[0])
              row.reserved_seconds = Math.max(0, row.reserved_seconds - Number(values[1]))
            }
            return { success: true, meta: { changes: 1 } }
          }
          if (normalized.startsWith('UPDATE usage_global_daily SET used_seconds')) {
            const row = usageGlobalDaily.get(String(values[2]))
            if (row) {
              row.used_seconds += Number(values[0])
              row.reserved_seconds = Math.max(0, row.reserved_seconds - Number(values[1]))
            }
            return { success: true, meta: { changes: 1 } }
          }
          if (normalized.startsWith('UPDATE usage_monthly SET used_cents')) {
            const key = `${String(values[2])}\u0000${String(values[3])}`
            const row = usageMonthly.get(key)
            if (row) {
              row.used_cents += Number(values[0])
              row.reserved_cents = Math.max(0, row.reserved_cents - Number(values[1]))
            }
            return { success: true, meta: { changes: 1 } }
          }
          return { success: true, meta: { changes: 0 } }
        },
      })
      return {
        bind: makeBound,
        async first() { throw new Error('unbound') },
        async run() { throw new Error('unbound') },
      }
    },
    async batch(statements: D1StatementLike[]) {
      const results = []
      for (const stmt of statements) results.push(await stmt.run())
      return results
    },
  }
  return state
}

function createInMemoryWebSocketPair(options?: { deliverBinaryAsBlob?: boolean }): WebSocketPairLike {
  function makeSide(): {
    ws: WorkerWebSocket
    setPeer(peer: ReturnType<typeof makeSide>): void
    deliverMessage(data: string | ArrayBuffer | ArrayBufferView): void
    deliverClose(code: number): void
  } {
    const msgListeners = new Set<(event: WorkerWebSocketMessageEvent) => void>()
    const closeListeners = new Set<(event: WorkerWebSocketCloseEvent) => void>()
    const errorListeners = new Set<(event: unknown) => void>()
    const queued: Array<() => void> = []
    let accepted = false
    let closed = false
    let peer: ReturnType<typeof makeSide> | null = null

    function emit(fn: () => void) {
      if (accepted) queueMicrotask(fn)
      else queued.push(fn)
    }

    const ws: WorkerWebSocket = {
      accept() {
        if (accepted) return
        accepted = true
        for (const fn of queued.splice(0)) queueMicrotask(fn)
      },
      send(data) {
        if (closed || !peer) return
        peer.deliverMessage(data)
      },
      close(code = 1000) {
        if (closed) return
        closed = true
        emit(() => {
          for (const listener of closeListeners) listener({ code })
        })
        peer?.deliverClose(code)
      },
      addEventListener(type: string, listener: ((event: never) => void)) {
        if (type === 'message') msgListeners.add(listener as (event: WorkerWebSocketMessageEvent) => void)
        else if (type === 'close') closeListeners.add(listener as (event: WorkerWebSocketCloseEvent) => void)
        else if (type === 'error') errorListeners.add(listener as (event: unknown) => void)
      },
    }

    return {
      ws,
      setPeer(next) { peer = next },
      deliverMessage(data) {
        if (closed) return
        let delivered: WorkerWebSocketMessageEvent['data'] = data
        if (options?.deliverBinaryAsBlob && typeof data !== 'string') {
          const src = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          const copy = new Uint8Array(src.byteLength)
          copy.set(src)
          delivered = new Blob([copy])
        }
        emit(() => {
          for (const listener of msgListeners) listener({ data: delivered })
        })
      },
      deliverClose(code) {
        if (closed) return
        closed = true
        emit(() => {
          for (const listener of closeListeners) listener({ code })
        })
      },
    }
  }

  const a = makeSide()
  const b = makeSide()
  a.setPeer(b)
  b.setPeer(a)
  return { 0: a.ws, 1: b.ws }
}

test('Worker runtime dependency graph contains no Node imports', async () => {
  const pending = [new URL('../src/worker.ts', import.meta.url)]
  const visited = new Set<string>()
  while (pending.length > 0) {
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
  assert.ok(visited.size >= 5)
})

test('D1 store enforces atomic leases, conditional reservations with rollback, and proportional settlement', async () => {
  const d1 = createMockD1()
  const scheduled: Promise<void>[] = []
  const store = openD1Store(d1, {
    timingSafeEqual,
    schedule: (promise) => scheduled.push(promise),
  })

  const tokenHash = sha256('token-1')
  await store.insertInstallation('inst-1', tokenHash, 1_000)
  assert.deepEqual(await store.authenticate(tokenHash, 3_601_000), { id: 'inst-1' })
  await Promise.all(scheduled)
  assert.equal(d1.installations.get(tokenHash)?.last_seen_at_ms, 3_601_000)

  // Lease concurrency and expiration
  assert.equal(await store.acquireSessionLease('inst-1', 'sess-1', 1_000, 10_000), true)
  assert.equal(await store.acquireSessionLease('inst-1', 'sess-2', 5_000, 10_000), false)
  // Expired lease can be overwritten
  assert.equal(await store.acquireSessionLease('inst-1', 'sess-3', 11_000, 10_000), true)
  // Mismatched sessionId cannot release newer lease
  await store.releaseSessionLease('inst-1', 'sess-1')
  assert.equal(d1.leases.get('inst-1')?.session_id, 'sess-3')
  await store.releaseSessionLease('inst-1', 'sess-3')
  assert.equal(d1.leases.has('inst-1'), false)

  // Reserve & settle (多退少补): reserve 300s (5 cents), use 10s (480_000 bytes -> 10s -> 1 cent)
  const res1 = await store.reserveQuota({
    installationId: 'inst-1',
    provider: 'openai',
    dayUtc: '2026-12-06',
    monthUtc: '2026-12',
    maxSessionSeconds: 300,
    maxDailyDeviceSeconds: 600,
    maxDailyGlobalSeconds: 900,
    monthlyCapCents: 10,
    centsPerMinute: 1,
  })
  assert.deepEqual(res1, { ok: true, reservedSeconds: 300, reservedCents: 5 })
  assert.deepEqual(d1.usageDaily.get('inst-1\u00002026-12-06'), { used_seconds: 0, reserved_seconds: 300 })

  // Rollback when global daily limit fails after device daily passed
  const resGlobalFail = await store.reserveQuota({
    installationId: 'inst-2',
    provider: 'openai',
    dayUtc: '2026-12-06',
    monthUtc: '2026-12',
    maxSessionSeconds: 700,
    maxDailyDeviceSeconds: 1000,
    maxDailyGlobalSeconds: 900,
    monthlyCapCents: 100,
    centsPerMinute: 1,
  })
  assert.deepEqual(resGlobalFail, { ok: false, reason: 'global_daily_limit' })
  assert.deepEqual(d1.usageDaily.get('inst-2\u00002026-12-06'), { used_seconds: 0, reserved_seconds: 0 })

  // Rollback both device and global when monthly budget cap fails
  const resMonthlyFail = await store.reserveQuota({
    installationId: 'inst-2',
    provider: 'openai',
    dayUtc: '2026-12-06',
    monthUtc: '2026-12',
    maxSessionSeconds: 400,
    maxDailyDeviceSeconds: 1000,
    maxDailyGlobalSeconds: 900,
    monthlyCapCents: 10,
    centsPerMinute: 1,
  })
  assert.deepEqual(resMonthlyFail, { ok: false, reason: 'monthly_budget_cap' })
  assert.deepEqual(d1.usageDaily.get('inst-2\u00002026-12-06'), { used_seconds: 0, reserved_seconds: 0 })
  assert.deepEqual(d1.usageGlobalDaily.get('2026-12-06'), { used_seconds: 0, reserved_seconds: 300 })

  // Settle inst-1 with 480_000 bytes (10s)
  await store.acquireSessionLease('inst-1', 'sess-settle', 20_000, 10_000)
  const settled = await store.settleQuota({
    installationId: 'inst-1',
    sessionId: 'sess-settle',
    provider: 'openai',
    dayUtc: '2026-12-06',
    monthUtc: '2026-12',
    reservedSeconds: 300,
    reservedCents: 5,
    receivedPcmBytes: 480_000,
    sampleRate: 24000,
    centsPerMinute: 1,
  })
  assert.deepEqual(settled, { usedSeconds: 10, usedCents: 1 })
  assert.deepEqual(d1.usageDaily.get('inst-1\u00002026-12-06'), { used_seconds: 10, reserved_seconds: 0 })
  assert.deepEqual(d1.usageGlobalDaily.get('2026-12-06'), { used_seconds: 10, reserved_seconds: 0 })
  assert.deepEqual(d1.usageMonthly.get('2026-12\u0000openai'), { used_cents: 1, reserved_cents: 0 })
  assert.equal(d1.leases.has('inst-1'), false)

  d1.failNext = true
  await assert.rejects(() => store.authenticate(tokenHash, 3_602_000), { name: 'Error' })
})

test('health, registration modes, token protection, and auth checks', async (t) => {
  const unconfiguredStore = openMemoryStore({ timingSafeEqual })
  const unconfiguredBase = await listenServer(createBrokerServer(createHandler({
    store: unconfiguredStore,
    timingSafeEqual,
  })), t)

  const healthUnconf = await (await fetch(`${unconfiguredBase}/health`)).json()
  assert.deepEqual(healthUnconf, { status: 'ok', configured: false, primaryProvider: null, providers: [] })

  const protectedStore = openMemoryStore({ timingSafeEqual })
  let regClosed = false
  const handler = createHandler({
    store: protectedStore,
    timingSafeEqual,
    openaiApiKey: openAiTestKey,
    geminiApiKey: geminiTestKey,
    primaryProvider: 'gemini',
    registrationToken: regTestSecret,
    get registrationClosed() { return regClosed },
  })
  const base = await listenServer(createBrokerServer(handler), t)

  assert.deepEqual(await (await fetch(`${base}/health`)).json(), {
    status: 'ok',
    configured: true,
    primaryProvider: 'gemini',
    providers: ['gemini', 'openai'],
  })

  // Missing or wrong registration token -> 403
  assert.equal((await fetch(`${base}/v1/installations`, { method: 'POST' })).status, 403)
  assert.equal((await fetch(`${base}/v1/installations`, {
    method: 'POST',
    headers: { 'x-broker-registration-token': 'wrong' },
  })).status, 403)

  // Valid registration token -> 201
  const regRes = await fetch(`${base}/v1/installations`, {
    method: 'POST',
    headers: { 'x-broker-registration-token': regTestSecret },
  })
  assert.equal(regRes.status, 201)
  const { installationId, token } = await regRes.json() as { installationId: string; token: string }
  assert.match(token, /^[a-f0-9]{64}$/u)

  // Closed registration -> 403
  const closedBase = await listenServer(createBrokerServer(createHandler({
    store: protectedStore,
    timingSafeEqual,
    openaiApiKey: openAiTestKey,
    registrationClosed: true,
  })), t)
  assert.equal((await fetch(`${closedBase}/v1/installations`, { method: 'POST' })).status, 403)

  // Invalid or missing Bearer token on /v1/voice/stream -> 401
  const wsRejected = await connectNodeWebSocket(`${base.replace('http://', 'ws://')}/v1/voice/stream`, {
    authorization: 'Bearer ' + '0'.repeat(64),
  })
  assert.equal(wsRejected.status, 401)
  assert.equal((await fetch(`${base}/v1/voice/stream`, {
    headers: { authorization: `Bearer ${token}` },
  })).status, 426)
  assert.ok(installationId)
})

test('OpenAI Realtime streaming lifecycle: ready -> 10s commit -> interim -> ordered final -> done and quota settle', async (t) => {
  const receivedMsgs: Record<string, unknown>[] = []
  let capturedAuth: string | undefined
  let capturedUrl: string | undefined
  const commitSeen = Promise.withResolvers<void>()

  const mockOpenAi = await startMockWsServer(t, (ws, req) => {
    capturedAuth = req.headers.authorization
    capturedUrl = req.url
    let commitCount = 0
    ws.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return
      const msg = JSON.parse(event.data) as Record<string, unknown>
      receivedMsgs.push(msg)
      if (msg.type === 'input_audio_buffer.commit') {
        commitCount += 1
        if (commitCount === 1) {
          commitSeen.resolve()
          ws.send(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'item_1' }))
          ws.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_1', delta: 'hello ' }))
          ws.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_1', delta: 'broker' }))
        } else if (commitCount === 2) {
          ws.send(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'item_2' }))
          ws.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_2', transcript: 'part two' }))
          ws.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_1', transcript: 'part one' }))
        }
      }
    })
    ws.accept()
  })

  const store = openMemoryStore({ timingSafeEqual })
  const nowMs = Date.UTC(2026, 11, 6, 8, 0, 0)
  const base = await listenServer(createBrokerServer(createHandler({
    store,
    timingSafeEqual,
    openaiApiKey: openAiTestKey,
    openaiWsOrigin: mockOpenAi,
    connectUpstream: connectNodeWebSocket,
    now: () => nowMs,
  })), t)

  const reg = await (await fetch(`${base}/v1/installations`, { method: 'POST' })).json() as { installationId: string; token: string }
  const conn = await connectNodeWebSocket(`${base.replace('http://', 'ws://')}/v1/voice/stream`, {
    authorization: `Bearer ${reg.token}`,
  })
  assert.equal(conn.status, 101)
  const client = createFrameReader(conn.webSocket!)

  const ready = await client.nextFrame()
  assert.equal(ready?.type, 'ready')
  if (ready?.type === 'ready') {
    assert.equal(ready.provider, 'openai')
    assert.equal(ready.source, 'broker')
    assert.equal(ready.sampleRate, 24000)
  }

  // Send 10s of 24kHz 16-bit PCM = 480_000 bytes to trigger automatic periodic commit
  const chunk48k = new Uint8Array(48_000).fill(1)
  for (let i = 0; i < 10; i += 1) client.ws.send(chunk48k)
  await commitSeen.promise

  assert.deepEqual(await client.nextFrame(), { type: 'interim', segmentId: 'item_1', text: 'hello ' })
  assert.deepEqual(await client.nextFrame(), { type: 'interim', segmentId: 'item_1', text: 'hello broker' })

  // Send 0.2s more (9600 bytes) then stop
  client.ws.send(new Uint8Array(9_600).fill(2))
  client.ws.send(JSON.stringify({ type: 'stop' }))

  assert.deepEqual(await client.nextFrame(), { type: 'final', segmentId: 'item_1', text: 'part one' })
  assert.deepEqual(await client.nextFrame(), { type: 'final', segmentId: 'item_2', text: 'part two' })
  assert.deepEqual(await client.nextFrame(), { type: 'done' })
  await client.closedPromise

  assert.equal(capturedAuth, `Bearer ${openAiTestKey}`)
  assert.equal(capturedUrl, '/v1/realtime?intent=transcription')
  assert.equal((receivedMsgs[0] as { session: { audio: { input: { transcription: { model: string } } } } }).session.audio.input.transcription.model, 'gpt-live-transcribe')
  // 489_600 bytes / 48_000 = 10.2s -> ceil = 11s
  assert.deepEqual(store.getDailyUsage(reg.installationId, '2026-12-06'), { usedSeconds: 11, reservedSeconds: 0 })
  assert.equal(store.hasActiveLease(reg.installationId), false)
})

test('Gemini Live streaming lifecycle: setupComplete gating and late interim drop', async (t) => {
  let apiKeyHeader: string | string[] | undefined
  let setupSeen: unknown
  let sentComplete = false
  const audioBeforeComplete: unknown[] = []
  const audioAfterComplete: unknown[] = []
  const gotSetup = Promise.withResolvers<WorkerWebSocket>()

  const mockGemini = await startMockWsServer(t, (ws, req) => {
    apiKeyHeader = req.headers['x-goog-api-key']
    ws.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return
      const msg = JSON.parse(event.data) as {
        setup?: unknown
        realtimeInput?: { audio?: unknown; audioStreamEnd?: boolean }
      }
      if (msg.setup) {
        setupSeen = msg.setup
        gotSetup.resolve(ws)
        return
      }
      if (msg.realtimeInput?.audio) {
        if (!sentComplete) audioBeforeComplete.push(msg.realtimeInput.audio)
        else audioAfterComplete.push(msg.realtimeInput.audio)
      }
      if (msg.realtimeInput?.audioStreamEnd) {
        ws.send(JSON.stringify({ serverContent: { inputTranscription: { text: 'final gemini' } } }))
        ws.send(JSON.stringify({ serverContent: { interimInputTranscription: { text: 'late stale interim' } } }))
      }
    })
    ws.accept()
  })

  const store = openMemoryStore({ timingSafeEqual })
  const base = await listenServer(createBrokerServer(createHandler({
    store,
    timingSafeEqual,
    geminiApiKey: geminiTestKey,
    geminiWsOrigin: mockGemini,
    connectUpstream: connectNodeWebSocket,
  })), t)

  const reg = await (await fetch(`${base}/v1/installations`, { method: 'POST' })).json() as { token: string }
  const conn = await connectNodeWebSocket(`${base.replace('http://', 'ws://')}/v1/voice/stream`, {
    authorization: `Bearer ${reg.token}`,
  })
  const client = createFrameReader(conn.webSocket!)
  client.ws.send(JSON.stringify({ type: 'start', sampleRate: 24000 }))
  client.ws.send(new Uint8Array([1, 2, 3, 4]))

  const upstreamWs = await gotSetup.promise
  assert.equal(audioBeforeComplete.length, 0)
  sentComplete = true
  upstreamWs.send(JSON.stringify({ setupComplete: {} }))

  const ready = await client.nextFrame()
  assert.equal(ready?.type, 'ready')
  if (ready?.type === 'ready') assert.equal(ready.provider, 'gemini')

  upstreamWs.send(JSON.stringify({ serverContent: { interimInputTranscription: { text: 'gem' } } }))
  assert.deepEqual(await client.nextFrame(), { type: 'interim', segmentId: 'seg-1', text: 'gem' })

  client.ws.send(JSON.stringify({ type: 'stop' }))
  assert.deepEqual(await client.nextFrame(), { type: 'final', segmentId: 'seg-1', text: 'final gemini' })
  assert.deepEqual(await client.nextFrame(), { type: 'done' })
  await client.closedPromise

  assert.equal(apiKeyHeader, geminiTestKey)
  assert.equal(audioAfterComplete.length, 1)
  assert.deepEqual(setupSeen, {
    model: 'models/gemini-3.5-transcribe-live',
    generationConfig: { responseModalities: ['TEXT'] },
    inputAudioTranscription: {},
  })
})

test('concurrent session lease rejection, device/global daily caps, and hard session byte cap', async (t) => {
  const upstreamSockets: WorkerWebSocket[] = []
  const mockOpenAi = await startMockWsServer(t, (ws) => {
    upstreamSockets.push(ws)
    ws.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return
      const msg = JSON.parse(event.data) as { type?: string }
      if (msg.type === 'input_audio_buffer.commit') {
        ws.send(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'item_cap' }))
        ws.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item_cap', transcript: 'capped ok' }))
      }
    })
    ws.accept()
  })

  const store = openMemoryStore({ timingSafeEqual })
  const nowMs = Date.UTC(2026, 11, 6, 9, 0, 0)
  const base = await listenServer(createBrokerServer(createHandler({
    store,
    timingSafeEqual,
    openaiApiKey: openAiTestKey,
    openaiWsOrigin: mockOpenAi,
    maxSessionSeconds: 2,
    maxDailyDeviceSeconds: 3,
    maxDailyGlobalSeconds: 5,
    connectUpstream: connectNodeWebSocket,
    now: () => nowMs,
  })), t)

  const reg1 = await (await fetch(`${base}/v1/installations`, { method: 'POST' })).json() as { installationId: string; token: string }
  const reg2 = await (await fetch(`${base}/v1/installations`, { method: 'POST' })).json() as { installationId: string; token: string }

  // Start Session 1 on device 1
  const c1Conn = await connectNodeWebSocket(`${base.replace('http://', 'ws://')}/v1/voice/stream`, {
    authorization: `Bearer ${reg1.token}`,
  })
  const c1 = createFrameReader(c1Conn.webSocket!)
  assert.equal((await c1.nextFrame())?.type, 'ready')

  // Concurrent Session 2 on same device 1 -> rejected with rate-limited
  const c2Conn = await connectNodeWebSocket(`${base.replace('http://', 'ws://')}/v1/voice/stream`, {
    authorization: `Bearer ${reg1.token}`,
  })
  const c2 = createFrameReader(c2Conn.webSocket!)
  assert.deepEqual(await c2.nextFrame(), { type: 'error', code: 'rate-limited' })
  await c2.closedPromise

  // Send 3 seconds of PCM (144_000 bytes) into 2s max session -> truncated at 96_000 bytes and auto-stopped
  c1.ws.send(new Uint8Array(144_000).fill(5))
  assert.deepEqual(await c1.nextFrame(), { type: 'final', segmentId: 'item_cap', text: 'capped ok' })
  assert.deepEqual(await c1.nextFrame(), { type: 'done' })
  await c1.closedPromise
  assert.deepEqual(store.getDailyUsage(reg1.installationId, '2026-12-06'), { usedSeconds: 2, reservedSeconds: 0 })

  // Device 1 now has 2s used, 1s left < 2s maxSessionSeconds -> device_daily_limit -> quota-exceeded
  const c3Conn = await connectNodeWebSocket(`${base.replace('http://', 'ws://')}/v1/voice/stream`, {
    authorization: `Bearer ${reg1.token}`,
  })
  const c3 = createFrameReader(c3Conn.webSocket!)
  assert.deepEqual(await c3.nextFrame(), { type: 'error', code: 'quota-exceeded' })
  await c3.closedPromise

  // Device 2 can still run (global has 3s left >= 2s), then next Device 2 fails global_daily_limit
  const d2Conn1 = await connectNodeWebSocket(`${base.replace('http://', 'ws://')}/v1/voice/stream`, {
    authorization: `Bearer ${reg2.token}`,
  })
  const d2c1 = createFrameReader(d2Conn1.webSocket!)
  assert.equal((await d2c1.nextFrame())?.type, 'ready')
  d2c1.ws.send(new Uint8Array(96_000).fill(3))
  assert.deepEqual(await d2c1.nextFrame(), { type: 'final', segmentId: 'item_cap', text: 'capped ok' })
  assert.deepEqual(await d2c1.nextFrame(), { type: 'done' })
  await d2c1.closedPromise

  // Now global has 4s used (1s left < 2s) -> device 3 would hit global_daily_limit; verify device 2 hits limit too
  const reg3 = await (await fetch(`${base}/v1/installations`, { method: 'POST' })).json() as { token: string }
  const d3Conn = await connectNodeWebSocket(`${base.replace('http://', 'ws://')}/v1/voice/stream`, {
    authorization: `Bearer ${reg3.token}`,
  })
  const d3 = createFrameReader(d3Conn.webSocket!)
  assert.deepEqual(await d3.nextFrame(), { type: 'error', code: 'quota-exceeded' })
  await d3.closedPromise
})

test('auto-failover to Gemini Live on OpenAI monthly budget cap and on 429/5xx handshake failure', async (t) => {
  let openAiUpgradeStatus = 429
  const mockOpenAi = await startMockWsServer(t, (ws) => ws.accept(), () => openAiUpgradeStatus)
  const mockGemini = await startMockWsServer(t, (ws) => {
    ws.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return
      const msg = JSON.parse(event.data) as { setup?: unknown; realtimeInput?: { audioStreamEnd?: boolean } }
      if (msg.setup) ws.send(JSON.stringify({ setupComplete: {} }))
      if (msg.realtimeInput?.audioStreamEnd) {
        ws.send(JSON.stringify({ serverContent: { inputTranscription: { text: 'gemini fallback ok' } } }))
      }
    })
    ws.accept()
  })

  const store = openMemoryStore({ timingSafeEqual })
  const nowMs = Date.UTC(2026, 11, 6, 10, 0, 0)
  const base = await listenServer(createBrokerServer(createHandler({
    store,
    timingSafeEqual,
    openaiApiKey: openAiTestKey,
    geminiApiKey: geminiTestKey,
    openaiWsOrigin: mockOpenAi,
    geminiWsOrigin: mockGemini,
    openaiMonthlyCapCents: 10,
    geminiMonthlyCapCents: 50,
    maxSessionSeconds: 300,
    connectUpstream: connectNodeWebSocket,
    now: () => nowMs,
  })), t)

  const reg = await (await fetch(`${base}/v1/installations`, { method: 'POST' })).json() as { installationId: string; token: string }

  // 1) OpenAI handshake returns 429 -> refunds OpenAI reservation, fails over to Gemini
  const c1Conn = await connectNodeWebSocket(`${base.replace('http://', 'ws://')}/v1/voice/stream`, {
    authorization: `Bearer ${reg.token}`,
  })
  const c1 = createFrameReader(c1Conn.webSocket!)
  const ready1 = await c1.nextFrame()
  assert.equal(ready1?.type, 'ready')
  if (ready1?.type === 'ready') assert.equal(ready1.provider, 'gemini')
  c1.ws.send(new Uint8Array(48_000).fill(1))
  c1.ws.send(JSON.stringify({ type: 'stop' }))
  assert.deepEqual(await c1.nextFrame(), { type: 'final', segmentId: 'seg-1', text: 'gemini fallback ok' })
  assert.deepEqual(await c1.nextFrame(), { type: 'done' })
  await c1.closedPromise
  assert.deepEqual(store.getMonthlyUsage('2026-12', 'openai'), { usedCents: 0, reservedCents: 0 })
  assert.deepEqual(store.getMonthlyUsage('2026-12', 'gemini'), { usedCents: 1, reservedCents: 0 })

  // 2) OpenAI reaches monthly cap -> skips OpenAI completely and routes to Gemini
  openAiUpgradeStatus = 200 // even if OpenAI would succeed
  store.seedMonthlyUsage('2026-12', 'openai', 10)
  const c2Conn = await connectNodeWebSocket(`${base.replace('http://', 'ws://')}/v1/voice/stream`, {
    authorization: `Bearer ${reg.token}`,
  })
  const c2 = createFrameReader(c2Conn.webSocket!)
  const ready2 = await c2.nextFrame()
  assert.equal(ready2?.type, 'ready')
  if (ready2?.type === 'ready') assert.equal(ready2.provider, 'gemini')
  c2.ws.send(JSON.stringify({ type: 'cancel' }))
  await c2.closedPromise
  assert.equal(store.hasActiveLease(reg.installationId), false)
})

test('sanitizes upstream error payloads without leaking raw text', async (t) => {
  const mockOpenAi = await startMockWsServer(t, (ws) => {
    ws.addEventListener('message', () => {
      ws.send(JSON.stringify({
        type: 'error',
        error: { type: 'tokens', code: 'rate_limit_exceeded', message: 'sensitive-upstream-secret-text' },
      }))
    })
    ws.accept()
  })

  const store = openMemoryStore({ timingSafeEqual })
  const base = await listenServer(createBrokerServer(createHandler({
    store,
    timingSafeEqual,
    openaiApiKey: openAiTestKey,
    openaiWsOrigin: mockOpenAi,
    connectUpstream: connectNodeWebSocket,
  })), t)

  const reg = await (await fetch(`${base}/v1/installations`, { method: 'POST' })).json() as { token: string }
  const conn = await connectNodeWebSocket(`${base.replace('http://', 'ws://')}/v1/voice/stream`, {
    authorization: `Bearer ${reg.token}`,
  })
  const client = createFrameReader(conn.webSocket!)
  assert.equal((await client.nextFrame())?.type, 'ready')
  const errFrame = await client.nextFrame()
  assert.deepEqual(errFrame, { type: 'error', code: 'rate-limited' })
  assert.equal(JSON.stringify(errFrame).includes('sensitive-upstream-secret-text'), false)
  await client.closedPromise
})

test('Worker fetch handles registration, rate limiters, disabled_at_ms, and WebSocketPair upgrade', async () => {
  const d1 = createMockD1()
  const counts = new Map<string, number>()
  const limiter = (max: number) => ({
    async limit({ key }: { key: string }) {
      const next = (counts.get(key) ?? 0) + 1
      counts.set(key, next)
      return { success: next <= max }
    },
  })

  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual?: typeof timingSafeEqual }
  subtle.timingSafeEqual = timingSafeEqual
  const globalRecord = globalThis as { WebSocketPair?: new () => WebSocketPairLike }
  const prevPair = globalRecord.WebSocketPair
  globalRecord.WebSocketPair = class {
    readonly 0: WorkerWebSocket
    readonly 1: WorkerWebSocket
    constructor() {
      const pair = createInMemoryWebSocketPair()
      this[0] = pair[0]
      this[1] = pair[1]
    }
  }

  const pendingWaitUntil: Promise<unknown>[] = []
  const ctx = { waitUntil(promise: Promise<unknown>) { pendingWaitUntil.push(promise) } }
  const env = {
    DB: d1,
    OPENAI_API_KEY: openAiTestKey,
    OPENAI_WS_ORIGIN: 'http://127.0.0.1:1',
    REGISTRATION_LIMITER: limiter(1),
    API_LIMITER: limiter(2),
    UPSTREAM_GLOBAL_LIMITER: limiter(2),
  }

  try {
    const health = await worker.fetch(new Request('https://stt.example.test/health'), env, ctx)
    assert.equal(health.status, 200)
    assert.deepEqual(await health.json(), {
      status: 'ok',
      configured: true,
      primaryProvider: 'openai',
      providers: ['openai'],
    })

    const reg1 = await worker.fetch(new Request('https://stt.example.test/v1/installations', {
      method: 'POST',
      headers: { 'cf-connecting-ip': '203.0.113.10' },
    }), env, ctx)
    assert.equal(reg1.status, 201)
    const { token } = await reg1.json() as { token: string }

    const reg2 = await worker.fetch(new Request('https://stt.example.test/v1/installations', {
      method: 'POST',
      headers: { 'cf-connecting-ip': '203.0.113.10' },
    }), env, ctx)
    assert.equal(reg2.status, 429)

    // Disable installation in D1 -> 401 before API limiter
    d1.installations.get(sha256(token))!.disabled_at_ms = Date.now()
    const disabledRes = await worker.fetch(new Request('https://stt.example.test/v1/voice/stream', {
      headers: { authorization: `Bearer ${token}`, upgrade: 'websocket' },
    }), env, ctx)
    assert.equal(disabledRes.status, 401)

    // Register another installation and test 101 WebSocketPair upgrade via Worker fetch
    const reg3 = await worker.fetch(new Request('https://stt.example.test/v1/installations', {
      method: 'POST',
      headers: { 'cf-connecting-ip': '203.0.113.11' },
    }), env, ctx)
    assert.equal(reg3.status, 201)
    const { token: token3 } = await reg3.json() as { token: string }
    const upgradeRes = await worker.fetch(new Request('https://stt.example.test/v1/voice/stream', {
      headers: { authorization: `Bearer ${token3}`, upgrade: 'websocket' },
    }), env, ctx) as Response & { webSocket?: WorkerWebSocket }
    assert.equal(upgradeRes.status, 101)
    assert.ok(upgradeRes.webSocket)
    upgradeRes.webSocket.accept()
    upgradeRes.webSocket.close(1000)
  } finally {
    delete subtle.timingSafeEqual
    if (prevPair) globalRecord.WebSocketPair = prevPair
    else delete globalRecord.WebSocketPair
    await Promise.all(pendingWaitUntil)
  }
})

test('handles Cloudflare Workers Blob binary WebSocket frames in order before stop', async () => {
  const store = openMemoryStore({ timingSafeEqual })
  const receivedAudioChunks: string[] = []
  let committed = false
  const connectUpstream = () => {
    const pair = createInMemoryWebSocketPair()
    const serverSide = pair[0]
    const clientSide = pair[1]
    serverSide.accept()
    serverSide.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return
      const msg = JSON.parse(event.data) as { type?: string; audio?: string }
      if (msg.type === 'input_audio_buffer.append' && msg.audio) {
        receivedAudioChunks.push(msg.audio)
      } else if (msg.type === 'input_audio_buffer.commit') {
        committed = true
        serverSide.send(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'blob_1' }))
        serverSide.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'blob_1', transcript: 'Blob音频正常' }))
      }
    })
    return Promise.resolve({ status: 101, webSocket: clientSide })
  }

  const pair = createInMemoryWebSocketPair({ deliverBinaryAsBlob: true })
  const clientPeer = pair[0]
  const handler = createHandler({
    store,
    timingSafeEqual,
    openaiApiKey: openAiTestKey,
    connectUpstream,
    createWebSocketPair: () => pair,
  })
  const reg = await handler.fetch(new Request('https://stt.example.test/v1/installations', { method: 'POST' }))
  const { installationId, token } = await reg.json() as { installationId: string; token: string }

  const received: unknown[] = []
  let doneResolve!: () => void
  const donePromise = new Promise<void>((resolve) => { doneResolve = resolve })
  clientPeer.accept()
  clientPeer.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') return
    const frame = JSON.parse(event.data) as { type?: string }
    received.push(frame)
    if (frame.type === 'ready') {
      clientPeer.send(new Uint8Array(9600))
      clientPeer.send(JSON.stringify({ type: 'stop' }))
    }
    if (frame.type === 'done' || frame.type === 'error') doneResolve()
  })

  const waitUntil: Promise<unknown>[] = []
  const upgrade = await handler.fetch(new Request('https://stt.example.test/v1/voice/stream', {
    headers: { authorization: `Bearer ${token}`, upgrade: 'websocket' },
  }), { waitUntil: (p) => waitUntil.push(p) })
  assert.equal(upgrade.status, 101)
  await donePromise
  await Promise.all(waitUntil)

  assert.ok(receivedAudioChunks.length >= 1)
  assert.equal(committed, true)
  assert.ok(received.some((f) => typeof f === 'object' && f !== null && 'type' in f && f.type === 'final' && 'text' in f && f.text === 'Blob音频正常'))
  assert.equal(store.getDailyUsage(installationId, new Date().toISOString().slice(0, 10)).usedSeconds, 1)
})
