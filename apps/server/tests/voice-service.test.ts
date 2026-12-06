import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { voiceConfigResponseSchema, voiceServerFrameSchema } from '@hachimi/protocol'
import type { VoiceServerFrame } from '@hachimi/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { createRestHandler } from '../src/http/rest.ts'
import { attachWebSocket } from '../src/http/websocket.ts'
import { OutboundError } from '../src/security/outbound-response.ts'
import { createOutboundHttp } from '../src/security/outbound-http.ts'
import { createOutboundWs } from '../src/security/outbound-ws.ts'
import { gatewayOptions } from '../src/services/gateway-options.ts'
import { createGateway } from '../src/services/gateway.ts'
import { connectProxyFixture } from './support/connect-proxy.ts'
import { tlsFixture } from './support/tls.ts'

const ownerToken = 'owner-voice-test-token'
const openAiTestKey = 'test-openai-key-1234'
const geminiTestKey = 'test-gemini-key-5678'
const brokerRegToken = 'test-broker-reg-9999'

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function startTlsWsMock(
  onConnection: (ws: WebSocket, request: IncomingMessage) => void,
  rejectUpgrade?: (request: IncomingMessage) => number | undefined,
) {
  const wss = new WebSocketServer({ noServer: true })
  const server = createHttpsServer(tlsFixture)
  server.on('upgrade', (request, socket, head) => {
    const status = rejectUpgrade?.(request)
    if (status) {
      socket.end(`HTTP/1.1 ${status} Rejected\r\nConnection: close\r\n\r\n`)
      return
    }
    wss.handleUpgrade(request, socket, head, (ws) => onConnection(ws, request))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address() as { port: number }
  const close = async () => {
    for (const client of wss.clients) client.terminate()
    wss.close()
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  }
  cleanups.push(close)
  return { origin: `wss://mcp.test:${address.port}`, port: address.port, close }
}

async function startLoopbackBrokerMock(options: {
  expectedRegToken?: string
  rejectFirstStream?: boolean
  onStream: (ws: WebSocket, request: IncomingMessage) => void
}) {
  const tokens = new Set<string>()
  const registrations: { header?: string }[] = []
  let rejectsLeft = options.rejectFirstStream ? 1 : 0
  const wss = new WebSocketServer({ noServer: true })
  const server = createHttpServer((request, response) => {
    if (request.method === 'POST' && request.url === '/v1/installations') {
      const regHeader = request.headers['x-broker-registration-token']
      registrations.push({ header: typeof regHeader === 'string' ? regHeader : undefined })
      if (options.expectedRegToken && regHeader !== options.expectedRegToken) {
        response.writeHead(401).end()
        return
      }
      const token = randomBytes(32).toString('hex')
      tokens.add(token)
      response.writeHead(201, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ installationId: '11111111-1111-4111-8111-111111111111', token }))
      return
    }
    response.writeHead(404).end()
  })

  server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/v1/voice/stream') {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      return
    }
    const auth = request.headers.authorization
    const bearer = auth?.startsWith('Bearer ') ? auth.slice(7) : ''
    if (!tokens.has(bearer) || rejectsLeft > 0) {
      if (rejectsLeft > 0) rejectsLeft -= 1
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      return
    }
    wss.handleUpgrade(request, socket, head, (ws) => options.onStream(ws, request))
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address() as { port: number }
  const close = async () => {
    for (const client of wss.clients) client.terminate()
    wss.close()
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  }
  cleanups.push(close)
  return {
    url: `http://127.0.0.1:${address.port}`,
    registrations,
    tokens,
    close,
  }
}

async function createVoiceGatewayFixture(opts?: {
  withVaultKey?: boolean
  sttBrokerUrl?: string
  sttBrokerRegistrationToken?: string
  openaiWsOrigin?: string
  geminiWsOrigin?: string
}) {
  const dir = mkdtempSync(join(tmpdir(), 'hachimi-voice-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const vaultKeysPath = join(dir, 'vault-keys.json')
  if (opts?.withVaultKey ?? true) {
    writeFileSync(
      vaultKeysPath,
      JSON.stringify({ currentKeyId: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
      { mode: 0o600 },
    )
  }
  const testLoopback = { hostname: 'mcp.test', ca: tlsFixture.cert }
  const resolve = async () => ['127.0.0.1']
  const outbound = createOutboundHttp({ isolated: true, resolve, testLoopback })
  const outboundWs = createOutboundWs({ isolated: true, resolve, testLoopback })
  const gateway = await createGateway({
    path: join(dir, 'gateway.sqlite'),
    dataDir: dir,
    vaultKeysPath,
    token: ownerToken,
    publicOrigin: 'https://voice.example.com',
    localMode: true,
    isolated: true,
    remindersEnabled: false,
    resetHeartbeat: true,
    launch: { executable: 'unused', args: [], cwd: dir },
    outbound,
    outboundWs,
    sttBrokerUrl: opts?.sttBrokerUrl,
    sttBrokerRegistrationToken: opts?.sttBrokerRegistrationToken,
    voiceTestOrigins: {
      openaiWsOrigin: opts?.openaiWsOrigin,
      geminiWsOrigin: opts?.geminiWsOrigin,
    },
  })
  const rest = createRestHandler(gateway)
  const server = createHttpServer(rest)
  server.on('checkContinue', rest)
  const closeWs = attachWebSocket(server, gateway)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  const baseUrl = `http://127.0.0.1:${port}`

  cleanups.push(async () => {
    closeWs()
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
    await gateway.close()
  })

  async function api(path: string, init?: RequestInit, token = ownerToken) {
    return fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        ...(init?.body ? { 'content-type': 'application/json' } : {}),
        ...init?.headers,
      },
    })
  }

  async function issueTicket(token = ownerToken) {
    const res = await api('/api/ws-ticket', { method: 'POST' }, token)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ticket: string }
    return body.ticket
  }

  async function connectVoiceWs(ticket: string) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/voice/stream?ticket=${encodeURIComponent(ticket)}`)
    const frames: VoiceServerFrame[] = []
    const waiters: ((frame: VoiceServerFrame | null) => void)[] = []
    let isClosed = false
    const closedPromise = new Promise<number>((resolveClose) => {
      ws.once('close', (code) => {
        isClosed = true
        while (waiters.length > 0) waiters.shift()!(null)
        resolveClose(code)
      })
    })
    ws.on('message', (raw, isBinary) => {
      if (isBinary) return
      const frame = voiceServerFrameSchema.parse(JSON.parse(raw.toString('utf8')))
      const waiter = waiters.shift()
      if (waiter) waiter(frame)
      else frames.push(frame)
    })
    await once(ws, 'open')

    async function nextFrame(): Promise<VoiceServerFrame | null> {
      if (frames.length > 0) return frames.shift()!
      if (isClosed) return null
      return new Promise((resolveFrame) => waiters.push(resolveFrame))
    }

    async function drainFrames() {
      await closedPromise
      return frames
    }

    return { ws, nextFrame, closedPromise, drainFrames }
  }

  return { dir, vaultKeysPath, gateway, baseUrl, api, issueTicket, connectVoiceWs }
}

describe('outbound-ws security transport', () => {
  it('enforces wss, blocks private/loopback unless allowLoopbackHttp, and supports CONNECT proxy', async () => {
    const mock = await startTlsWsMock((ws) => {
      ws.on('message', (data) => ws.send(data))
    })
    const proxy = await connectProxyFixture(mock.port)
    cleanups.push(proxy.close)

    const outboundWs = createOutboundWs({
      isolated: true,
      resolve: async () => ['127.0.0.1'],
      testLoopback: { hostname: 'mcp.test', ca: tlsFixture.cert },
    })

    await expect(outboundWs('ws://mcp.test:' + mock.port)).rejects.toMatchObject({ code: 'outbound_url' })
    await expect(outboundWs('wss://user:pass@mcp.test:' + mock.port)).rejects.toMatchObject({ code: 'outbound_url' })
    await expect(outboundWs('wss://127.0.0.1:' + mock.port)).rejects.toMatchObject({ code: 'outbound_destination' })
    await expect(outboundWs('wss://public.example.test')).rejects.toMatchObject({ code: 'outbound_destination' })

    const tlsWs = await outboundWs(mock.origin + '/echo')
    tlsWs.send('hello')
    const [reply] = await once(tlsWs, 'message')
    expect(reply.toString()).toBe('hello')
    tlsWs.close()
    await once(tlsWs, 'close')

    const plainLoopback = await startLoopbackBrokerMock({ onStream: (ws) => ws.on('message', (d) => ws.send(d)) })
    const wsUrl = plainLoopback.url.replace('http://', 'ws://') + '/v1/voice/stream'
    await expect(outboundWs(wsUrl)).rejects.toBeInstanceOf(OutboundError)

    const proxiedOutbound = createOutboundWs({
      env: { HTTPS_PROXY: proxy.url, NO_PROXY: '' },
      ca: tlsFixture.cert,
    })
    const proxiedWs = await proxiedOutbound(`wss://mcp.test:${mock.port}/via-proxy`)
    proxiedWs.close()
    await once(proxiedWs, 'close')
    expect(proxy.requests.map((r) => r.authority)).toContain(`mcp.test:${mock.port}`)
  })
})

describe('voice config, vault encryption, RBAC, and degradation', () => {
  it('defaults to unavailable without broker URL, encrypts keys in vault, enforces owner RBAC, routes modes strictly, and degrades when vault locks', async () => {
    const fixture = await createVoiceGatewayFixture()
    const initialRes = await fixture.api('/api/voice/config')
    expect(initialRes.status).toBe(200)
    const initial = voiceConfigResponseSchema.parse(await initialRes.json())
    expect(initial.effective).toEqual({ mode: 'unavailable', source: 'none', provider: 'none' })
    expect(initial.broker).toEqual({ configured: false, issuer: null })
    expect(initial.canManage).toBe(true)

    const invitation = fixture.gateway.pairing.create({ role: 'device', label: 'Phone' }, { source: 'ops' })
    const device = fixture.gateway.pairing.redeem({ code: invitation.code, deviceName: 'iPhone' })!
    const deviceGet = await fixture.api('/api/voice/config', undefined, device.bearerToken)
    expect(deviceGet.status).toBe(200)
    expect(voiceConfigResponseSchema.parse(await deviceGet.json()).canManage).toBe(false)

    const devicePatch = await fixture.api('/api/voice/config', {
      method: 'PATCH',
      body: JSON.stringify({ provider: 'openai' }),
    }, device.bearerToken)
    expect(devicePatch.status).toBe(403)

    const deviceDelete = await fixture.api('/api/voice/config/key?provider=openai', { method: 'DELETE' }, device.bearerToken)
    expect(deviceDelete.status).toBe(403)

    const patchedRes = await fixture.api('/api/voice/config', {
      method: 'PATCH',
      body: JSON.stringify({
        provider: 'auto',
        preferredProvider: 'gemini',
        openaiApiKey: openAiTestKey,
        geminiApiKey: geminiTestKey,
      }),
    })
    expect(patchedRes.status).toBe(200)
    const patched = voiceConfigResponseSchema.parse(await patchedRes.json())
    expect(patched.openai).toEqual({ configured: true, last4: '1234' })
    expect(patched.gemini).toEqual({ configured: true, last4: '5678' })
    expect(patched.effective).toEqual({ mode: 'ai_stream', source: 'custom_gemini', provider: 'gemini' })

    const rawKv = JSON.stringify(fixture.gateway.voice.getConfig({ kind: 'legacy', id: 'legacy', role: 'owner' }))
    expect(rawKv).not.toContain(openAiTestKey)
    expect(rawKv).not.toContain(geminiTestKey)

    const delGemini = await fixture.api('/api/voice/config/key?provider=gemini', { method: 'DELETE' })
    expect(delGemini.status).toBe(200)
    const afterDel = voiceConfigResponseSchema.parse(await delGemini.json())
    expect(afterDel.gemini).toEqual({ configured: false, last4: null })
    expect(afterDel.effective).toEqual({ mode: 'ai_stream', source: 'custom_openai', provider: 'openai' })

    writeFileSync(fixture.vaultKeysPath, '{corrupted', { mode: 0o600 })
    const lockedGet = await fixture.api('/api/voice/config')
    expect(lockedGet.status).toBe(200)
    const locked = voiceConfigResponseSchema.parse(await lockedGet.json())
    expect(locked.effective).toEqual({ mode: 'unavailable', source: 'none', provider: 'none' })
    expect(locked.openai).toEqual({ configured: false, last4: null })
    expect(fixture.gateway.voice.resolveRoute()).toEqual({ mode: 'unavailable', source: 'none', provider: 'none' })

    const lockedPatch = await fixture.api('/api/voice/config', {
      method: 'PATCH',
      body: JSON.stringify({ openaiApiKey: openAiTestKey }),
    })
    expect(lockedPatch.status).toBe(503)
  })

  it('routes explicit broker, openai, gemini, and auto modes without cross-falling back on explicit modes', async () => {
    const broker = await startLoopbackBrokerMock({ onStream: () => {} })
    const fixture = await createVoiceGatewayFixture({ sttBrokerUrl: broker.url })

    // Explicit gemini without gemini key -> unavailable (does not fall back to broker)
    const geminiOnly = await fixture.api('/api/voice/config', {
      method: 'PATCH',
      body: JSON.stringify({ provider: 'gemini' }),
    })
    expect(voiceConfigResponseSchema.parse(await geminiOnly.json()).effective).toEqual({
      mode: 'unavailable',
      source: 'none',
      provider: 'none',
    })

    // Explicit openai without openai key -> unavailable
    const openaiOnly = await fixture.api('/api/voice/config', {
      method: 'PATCH',
      body: JSON.stringify({ provider: 'openai' }),
    })
    expect(voiceConfigResponseSchema.parse(await openaiOnly.json()).effective).toEqual({
      mode: 'unavailable',
      source: 'none',
      provider: 'none',
    })

    // Explicit broker uses preferredProvider even if custom keys exist
    const brokerMode = await fixture.api('/api/voice/config', {
      method: 'PATCH',
      body: JSON.stringify({
        provider: 'broker',
        preferredProvider: 'gemini',
        openaiApiKey: openAiTestKey,
      }),
    })
    expect(voiceConfigResponseSchema.parse(await brokerMode.json()).effective).toEqual({
      mode: 'ai_stream',
      source: 'broker',
      provider: 'gemini',
    })

    // Auto falls back from preferred gemini -> custom openai -> broker
    const autoMode = await fixture.api('/api/voice/config', {
      method: 'PATCH',
      body: JSON.stringify({ provider: 'auto', preferredProvider: 'gemini' }),
    })
    expect(voiceConfigResponseSchema.parse(await autoMode.json()).effective).toEqual({
      mode: 'ai_stream',
      source: 'custom_openai',
      provider: 'openai',
    })
  })

  it('falls back to HACHIMI_DEFAULT_STT_BROKER_URL when HACHIMI_STT_BROKER_URL is unset', () => {
    expect(gatewayOptions({ HACHIMI_DEFAULT_STT_BROKER_URL: 'https://default-stt.example' }).sttBrokerUrl)
      .toBe('https://default-stt.example')
    expect(gatewayOptions({
      HACHIMI_STT_BROKER_URL: 'https://explicit-stt.example',
      HACHIMI_DEFAULT_STT_BROKER_URL: 'https://default-stt.example',
    }).sttBrokerUrl).toBe('https://explicit-stt.example')
  })
})

describe('OpenAI realtime transcription adapter', () => {
  it('handles session.update, 10s periodic commit, committed ordering, delta->completed, late interim drop, and short stop skip', async () => {
    const receivedMessages: Record<string, unknown>[] = []
    let authHeader: string | undefined
    let wsUrl: string | undefined
    const sessionUpdatedSeen = Promise.withResolvers<void>()
    const firstCommitSeen = Promise.withResolvers<void>()
    const upstreamSockets: WebSocket[] = []

    const mock = await startTlsWsMock((ws, request) => {
      upstreamSockets.push(ws)
      authHeader = request.headers.authorization
      wsUrl = request.url
      let commitCount = 0
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8')) as Record<string, unknown>
        receivedMessages.push(msg)
        if (msg.type === 'session.update') {
          sessionUpdatedSeen.resolve()
        }
        if (msg.type === 'input_audio_buffer.commit') {
          commitCount += 1
          if (commitCount === 1) {
            firstCommitSeen.resolve()
            ws.send(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'item_1' }))
            ws.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_1', delta: 'hello ' }))
            ws.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item_1', delta: 'world' }))
          } else if (commitCount === 2) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'item_2' }))
            ws.send(JSON.stringify({
              type: 'conversation.item.input_audio_transcription.completed',
              item_id: 'item_2',
              transcript: 'second segment',
            }))
            ws.send(JSON.stringify({
              type: 'conversation.item.input_audio_transcription.completed',
              item_id: 'item_1',
              transcript: 'first segment',
            }))
            ws.send(JSON.stringify({
              type: 'conversation.item.input_audio_transcription.delta',
              item_id: 'item_1',
              delta: 'late-stale',
            }))
          }
        }
      })
    })

    const fixture = await createVoiceGatewayFixture({ openaiWsOrigin: mock.origin })
    await fixture.api('/api/voice/config', {
      method: 'PATCH',
      body: JSON.stringify({ provider: 'openai', openaiApiKey: openAiTestKey }),
    })

    const ticket = await fixture.issueTicket()
    const client = await fixture.connectVoiceWs(ticket)
    client.ws.send(JSON.stringify({ type: 'start', sampleRate: 24000 }))
    expect(await client.nextFrame()).toMatchObject({ type: 'ready', provider: 'openai', source: 'custom', sampleRate: 24000 })

    // Send 1 chunk before upstream handshake finishes to verify pre-ready buffering, then await session.update
    const chunk48k = Buffer.alloc(48_000, 1)
    client.ws.send(chunk48k, { binary: true })
    await sessionUpdatedSeen.promise
    for (let i = 1; i < 10; i++) client.ws.send(chunk48k, { binary: true })
    await firstCommitSeen.promise

    expect(await client.nextFrame()).toEqual({ type: 'interim', segmentId: 'item_1', text: 'hello ' })
    expect(await client.nextFrame()).toEqual({ type: 'interim', segmentId: 'item_1', text: 'hello world' })

    client.ws.send(Buffer.alloc(4_800, 2), { binary: true })
    client.ws.send(JSON.stringify({ type: 'stop' }))

    expect(await client.nextFrame()).toEqual({ type: 'final', segmentId: 'item_1', text: 'first segment' })
    expect(await client.nextFrame()).toEqual({ type: 'final', segmentId: 'item_2', text: 'second segment' })
    expect(await client.nextFrame()).toEqual({ type: 'done' })
    expect(await client.closedPromise).toBe(1000)

    expect(authHeader).toBe(`Bearer ${openAiTestKey}`)
    expect(wsUrl).toBe('/v1/realtime?intent=transcription')
    expect(receivedMessages[0]).toEqual({
      type: 'session.update',
      session: {
        type: 'transcription',
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: 24000 },
            transcription: { model: 'gpt-live-transcribe' },
            turn_detection: null,
          },
        },
      },
    })

    receivedMessages.length = 0
    const ticket2 = await fixture.issueTicket()
    const shortClient = await fixture.connectVoiceWs(ticket2)
    shortClient.ws.send(JSON.stringify({ type: 'start', sampleRate: 24000 }))
    expect(await shortClient.nextFrame()).toMatchObject({ type: 'ready', provider: 'openai' })
    shortClient.ws.send(Buffer.alloc(2_400, 3), { binary: true })
    shortClient.ws.send(JSON.stringify({ type: 'stop' }))
    expect(await shortClient.nextFrame()).toEqual({ type: 'done' })
    await shortClient.closedPromise
    expect(receivedMessages.some((m) => m.type === 'input_audio_buffer.commit')).toBe(false)
  })

  it('sanitizes upstream OpenAI HTTP and JSON errors without leaking raw messages', async () => {
    const authMock = await startTlsWsMock(() => {}, () => 401)
    const rateMock = await startTlsWsMock((ws) => {
      ws.on('message', () => {
        ws.send(JSON.stringify({
          type: 'error',
          error: { type: 'tokens', code: 'rate_limit_exceeded', message: 'sensitive-upstream-detail-do-not-leak' },
        }))
      })
    })

    const fixture1 = await createVoiceGatewayFixture({ openaiWsOrigin: authMock.origin })
    await fixture1.api('/api/voice/config', {
      method: 'PATCH',
      body: JSON.stringify({ provider: 'openai', openaiApiKey: openAiTestKey }),
    })
    const client1 = await fixture1.connectVoiceWs(await fixture1.issueTicket())
    client1.ws.send(JSON.stringify({ type: 'start' }))
    expect(await client1.nextFrame()).toMatchObject({ type: 'ready' })
    expect(await client1.nextFrame()).toEqual({ type: 'error', code: 'auth-failed' })
    await client1.closedPromise

    const fixture2 = await createVoiceGatewayFixture({ openaiWsOrigin: rateMock.origin })
    await fixture2.api('/api/voice/config', {
      method: 'PATCH',
      body: JSON.stringify({ provider: 'openai', openaiApiKey: openAiTestKey }),
    })
    const client2 = await fixture2.connectVoiceWs(await fixture2.issueTicket())
    client2.ws.send(JSON.stringify({ type: 'start' }))
    expect(await client2.nextFrame()).toMatchObject({ type: 'ready' })
    const errFrame = await client2.nextFrame()
    expect(errFrame).toEqual({ type: 'error', code: 'rate-limited' })
    expect(JSON.stringify(errFrame)).not.toContain('sensitive-upstream-detail')
    await client2.closedPromise
  })
})

describe('Gemini live transcription adapter', () => {
  it('verifies x-goog-api-key header, setup.inputAudioTranscription, pre-setupComplete buffer, and late interim drop', async () => {
    let apiKeyHeader: string | string[] | undefined
    let requestUrl: string | undefined
    let setupPayload: unknown
    const audioReceivedBeforeComplete: unknown[] = []
    const audioReceivedAfterComplete: unknown[] = []
    let sentComplete = false
    const setupReceived = Promise.withResolvers<WebSocket>()

    const mock = await startTlsWsMock((ws, request) => {
      apiKeyHeader = request.headers['x-goog-api-key']
      requestUrl = request.url
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8')) as {
          setup?: unknown
          realtimeInput?: { audio?: { mimeType: string; data: string }; audioStreamEnd?: boolean }
        }
        if (msg.setup) {
          setupPayload = msg.setup
          setupReceived.resolve(ws)
          return
        }
        if (msg.realtimeInput?.audio) {
          if (!sentComplete) audioReceivedBeforeComplete.push(msg.realtimeInput.audio)
          else audioReceivedAfterComplete.push(msg.realtimeInput.audio)
        }
        if (msg.realtimeInput?.audioStreamEnd) {
          ws.send(JSON.stringify({
            serverContent: { inputTranscription: { text: 'gemini final text' } },
          }))
          ws.send(JSON.stringify({
            serverContent: { interimInputTranscription: { text: 'late stale interim' } },
          }))
        }
      })
    })

    const fixture = await createVoiceGatewayFixture({ geminiWsOrigin: mock.origin })
    await fixture.api('/api/voice/config', {
      method: 'PATCH',
      body: JSON.stringify({ provider: 'gemini', geminiApiKey: geminiTestKey }),
    })

    const client = await fixture.connectVoiceWs(await fixture.issueTicket())
    client.ws.send(JSON.stringify({ type: 'start', sampleRate: 16000 }))
    expect(await client.nextFrame()).toMatchObject({ type: 'ready', provider: 'gemini', source: 'custom', sampleRate: 16000 })

    const upstreamWs = await setupReceived.promise
    client.ws.send(Buffer.from([1, 2, 3, 4]), { binary: true })
    client.ws.send(Buffer.from([5, 6, 7, 8]), { binary: true })
    expect(audioReceivedBeforeComplete).toEqual([])

    sentComplete = true
    upstreamWs.send(JSON.stringify({ setupComplete: {} }))

    await vi.waitFor(() => {
      expect(audioReceivedAfterComplete.length).toBe(2)
    })
    expect(audioReceivedAfterComplete[0]).toEqual({
      mimeType: 'audio/pcm;rate=16000',
      data: Buffer.from([1, 2, 3, 4]).toString('base64'),
    })

    upstreamWs.send(JSON.stringify({ serverContent: { interimInputTranscription: { text: 'gem' } } }))
    expect(await client.nextFrame()).toEqual({ type: 'interim', segmentId: 'seg-1', text: 'gem' })

    client.ws.send(JSON.stringify({ type: 'stop' }))
    expect(await client.nextFrame()).toEqual({ type: 'final', segmentId: 'seg-1', text: 'gemini final text' })
    expect(await client.nextFrame()).toEqual({ type: 'done' })
    expect(await client.closedPromise).toBe(1000)

    expect(apiKeyHeader).toBe(geminiTestKey)
    expect(requestUrl).toBe('/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent')
    expect(requestUrl).not.toContain(geminiTestKey)
    expect(setupPayload).toEqual({
      model: 'models/gemini-3.5-transcribe-live',
      generationConfig: { responseModalities: ['TEXT'] },
      inputAudioTranscription: {},
    })
  })
})

describe('voice-proxy auth, revocation, preemption, and loopback broker', () => {
  it('enforces single-use tickets, device revocation disconnect, concurrent session preemption, and 64KiB frame limit', async () => {
    const upstreamClosed: boolean[] = []
    const mock = await startTlsWsMock((ws) => {
      const idx = upstreamClosed.length
      upstreamClosed.push(false)
      ws.once('close', () => {
        upstreamClosed[idx] = true
      })
    })
    const fixture = await createVoiceGatewayFixture({ openaiWsOrigin: mock.origin })
    await fixture.api('/api/voice/config', {
      method: 'PATCH',
      body: JSON.stringify({ provider: 'openai', openaiApiKey: openAiTestKey }),
    })

    const badWs = new WebSocket(`${fixture.baseUrl.replace('http://', 'ws://')}/api/voice/stream?ticket=invalid`)
    await expect(once(badWs, 'unexpected-response').then(([, res]) => (res as IncomingMessage).statusCode)).resolves.toBe(401)

    const ticket1 = await fixture.issueTicket()
    const c1 = await fixture.connectVoiceWs(ticket1)
    c1.ws.send(JSON.stringify({ type: 'start' }))
    expect(await c1.nextFrame()).toMatchObject({ type: 'ready' })

    const reusedWs = new WebSocket(`${fixture.baseUrl.replace('http://', 'ws://')}/api/voice/stream?ticket=${encodeURIComponent(ticket1)}`)
    await expect(once(reusedWs, 'unexpected-response').then(([, res]) => (res as IncomingMessage).statusCode)).resolves.toBe(401)

    const c2 = await fixture.connectVoiceWs(await fixture.issueTicket())
    await c1.closedPromise
    await vi.waitFor(() => {
      expect(upstreamClosed[0]).toBe(true)
    })

    c2.ws.send(JSON.stringify({ type: 'start' }))
    expect(await c2.nextFrame()).toMatchObject({ type: 'ready' })
    c2.ws.send(Buffer.alloc(64 * 1024 + 2), { binary: true })
    expect(await c2.nextFrame()).toEqual({ type: 'error', code: 'unavailable' })
    await c2.closedPromise

    const invite = fixture.gateway.pairing.create({ role: 'device', label: 'Tablet' }, { source: 'ops' })
    const device = fixture.gateway.pairing.redeem({ code: invite.code, deviceName: 'iPad' })!
    const deviceClient = await fixture.connectVoiceWs(await fixture.issueTicket(device.bearerToken))
    deviceClient.ws.send(JSON.stringify({ type: 'start' }))
    expect(await deviceClient.nextFrame()).toMatchObject({ type: 'ready' })

    const revokeRes = await fixture.api(`/api/devices/${device.deviceId}`, { method: 'DELETE' })
    expect(revokeRes.status).toBe(204)
    await deviceClient.closedPromise
  })

  it('auto-registers with loopback broker, re-registers on 401, and streams frames end-to-end', async () => {
    const broker = await startLoopbackBrokerMock({
      expectedRegToken: brokerRegToken,
      rejectFirstStream: true,
      onStream(ws) {
        const audioBytes: number[] = []
        ws.on('message', (data, isBinary) => {
          if (isBinary) {
            audioBytes.push((data as Buffer).byteLength)
            ws.send(JSON.stringify({ type: 'interim', segmentId: 'b-1', text: 'from broker' }))
            return
          }
          const frame = JSON.parse(data.toString('utf8')) as { type: string }
          if (frame.type === 'stop') {
            ws.send(JSON.stringify({ type: 'final', segmentId: 'b-1', text: `broker:${audioBytes.reduce((a, b) => a + b, 0)}` }))
            ws.send(JSON.stringify({ type: 'done' }))
          }
        })
      },
    })

    const fixture = await createVoiceGatewayFixture({
      sttBrokerUrl: broker.url,
      sttBrokerRegistrationToken: brokerRegToken,
    })

    const cfgRes = await fixture.api('/api/voice/config')
    const cfg = voiceConfigResponseSchema.parse(await cfgRes.json())
    expect(cfg.broker).toEqual({ configured: true, issuer: broker.url })
    expect(cfg.effective).toEqual({ mode: 'ai_stream', source: 'broker', provider: 'openai' })

    const client = await fixture.connectVoiceWs(await fixture.issueTicket())
    client.ws.send(JSON.stringify({ type: 'start', sampleRate: 24000 }))
    expect(await client.nextFrame()).toMatchObject({
      type: 'ready',
      provider: 'openai',
      source: 'broker',
      sampleRate: 24000,
    })

    client.ws.send(Buffer.alloc(1024, 9), { binary: true })
    expect(await client.nextFrame()).toEqual({ type: 'interim', segmentId: 'b-1', text: 'from broker' })

    client.ws.send(JSON.stringify({ type: 'stop' }))
    expect(await client.nextFrame()).toEqual({ type: 'final', segmentId: 'b-1', text: 'broker:1024' })
    expect(await client.nextFrame()).toEqual({ type: 'done' })
    await client.closedPromise

    expect(broker.registrations).toEqual([{ header: brokerRegToken }, { header: brokerRegToken }])
  })
})
