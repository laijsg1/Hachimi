import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { openMemoryStore } from './db/memory-store.ts'
import type { ProviderName } from './db/store-types.ts'
import { createHandler } from './handler.ts'
import { acceptNodeWebSocket, connectNodeWebSocket } from './node-ws.ts'
import { parseAllowedOrigins } from './origins.ts'

type BrokerHandler = ReturnType<typeof createHandler>

function requestBody(message: IncomingMessage) {
  const chunks = message.iterator({ destroyOnReturn: false })
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = await chunks.next()
      if (chunk.done) controller.close()
      else controller.enqueue(chunk.value as Uint8Array)
    },
    async cancel() {
      await chunks.return?.()
    },
  }, { highWaterMark: 0 })
}

function hasBody(message: IncomingMessage) {
  return Boolean(message.headers['transfer-encoding']) || Number(message.headers['content-length']) > 0
}

function toRequest(message: IncomingMessage, signal: AbortSignal) {
  const target = message.url ?? ''
  if (!target.startsWith('/') || target.startsWith('//') || target.includes('\\')) throw new Error('invalid_target')
  const headers = new Headers()
  for (const [name, values] of Object.entries(message.headersDistinct)) {
    for (const value of values ?? []) headers.append(name, value)
  }
  const method = message.method ?? 'GET'
  const init: RequestInit & { duplex?: 'half' } = { method, headers, signal }
  if (method !== 'GET' && method !== 'HEAD' && hasBody(message)) {
    init.body = requestBody(message)
    init.duplex = 'half'
  }
  return new Request('http://localhost' + target, init)
}

export function createBrokerServer(handler: BrokerHandler) {
  const server = createServer({
    maxHeaderSize: 8 * 1024,
    headersTimeout: 10_000,
    requestTimeout: 15_000,
    connectionsCheckingInterval: 1_000,
  }, async (incoming, outgoing) => {
    const controller = new AbortController()
    outgoing.once('close', () => {
      if (!outgoing.writableFinished) controller.abort()
    })
    let response: Response
    try {
      response = await handler.fetch(toRequest(incoming, controller.signal))
    } catch {
      response = Response.json({ error: 'invalid_request' }, {
        status: 400,
        headers: { 'cache-control': 'no-store' },
      })
    }
    if (outgoing.destroyed) return
    try {
      if (!incoming.complete || (hasBody(incoming) && !incoming.readableEnded)) outgoing.shouldKeepAlive = false
      outgoing.writeHead(response.status, Object.fromEntries(response.headers))
      outgoing.end(incoming.method === 'HEAD' ? undefined : Buffer.from(await response.arrayBuffer()))
    } catch {
      outgoing.destroy()
    }
  })

  server.on('upgrade', async (incoming, socket, head) => {
    socket.on('error', () => socket.destroy())
    const controller = new AbortController()
    let authResult
    try {
      authResult = await handler.authorizeUpgrade(toRequest(incoming, controller.signal))
    } catch {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }
    if (!authResult.ok) {
      const body = await authResult.response.text()
      const headerLines = Array.from(authResult.response.headers.entries())
        .map(([name, value]) => `${name}: ${value}`)
        .join('\r\n')
      socket.end(
        `HTTP/1.1 ${authResult.response.status} Rejected\r\n` +
        `${headerLines ? headerLines + '\r\n' : ''}` +
        `Connection: close\r\n` +
        `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n` +
        body,
      )
      return
    }
    const ws = acceptNodeWebSocket(incoming, socket, head)
    if (!ws) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }
    void handler.startVoiceSession(ws, authResult.installationId)
  })

  return server
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 ? value : fallback
}

function parsePrimaryProvider(raw: string | undefined): ProviderName {
  return raw?.trim().toLowerCase() === 'gemini' ? 'gemini' : 'openai'
}

function start() {
  process.umask(0o077)
  const host = process.env.BROKER_HOST ?? '127.0.0.1'
  const port = Number(process.env.BROKER_PORT ?? '18791')
  const registration = process.env.BROKER_REGISTRATION_MODE ?? 'open'
  if (!['127.0.0.1', '::1'].includes(host) || !Number.isInteger(port) || port < 1 || port > 65535 ||
      !['open', 'closed'].includes(registration)) {
    throw new Error('invalid_broker_configuration')
  }
  const origins = parseAllowedOrigins(process.env.BROKER_CORS_ORIGINS)
  const store = openMemoryStore({ timingSafeEqual })
  const handler = createHandler({
    store,
    timingSafeEqual,
    openaiApiKey: process.env.OPENAI_API_KEY,
    geminiApiKey: process.env.GEMINI_API_KEY,
    openaiWsOrigin: process.env.OPENAI_WS_ORIGIN,
    geminiWsOrigin: process.env.GEMINI_WS_ORIGIN,
    primaryProvider: parsePrimaryProvider(process.env.PRIMARY_PROVIDER),
    openaiMonthlyCapCents: parseNonNegativeInt(process.env.OPENAI_MONTHLY_CAP_CENTS, 8500),
    geminiMonthlyCapCents: parseNonNegativeInt(process.env.GEMINI_MONTHLY_CAP_CENTS, 5000),
    openaiCentsPerMinute: parseNonNegativeInt(process.env.OPENAI_CENTS_PER_MINUTE, 1),
    geminiCentsPerMinute: parseNonNegativeInt(process.env.GEMINI_CENTS_PER_MINUTE, 1),
    maxSessionSeconds: parseNonNegativeInt(process.env.MAX_SESSION_SECONDS, 300),
    maxDailyDeviceSeconds: parseNonNegativeInt(process.env.MAX_DAILY_DEVICE_SECONDS, 3600),
    maxDailyGlobalSeconds: parseNonNegativeInt(process.env.MAX_DAILY_GLOBAL_SECONDS, 86400),
    registrationClosed: registration === 'closed',
    registrationToken: process.env.BROKER_REGISTRATION_TOKEN?.trim() || undefined,
    allowedOrigins: origins,
    connectUpstream: connectNodeWebSocket,
  })
  const server = createBrokerServer(handler)
  server.once('error', () => {
    console.error('stt_broker_listen_failed')
    process.exitCode = 1
  })
  server.listen(port, host, () => console.info('stt_broker_listening'))
  const stop = () => server.close()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

if (import.meta.main) {
  try {
    start()
  } catch {
    console.error('stt_broker_start_failed')
    process.exitCode = 1
  }
}
