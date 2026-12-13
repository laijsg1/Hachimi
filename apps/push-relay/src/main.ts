import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { openMemoryStore } from './db/memory-store.ts'
import { createHandler } from './handler.ts'
import { createNodeApnsSender } from './node-apns.ts'
import { parseAllowedOrigins } from './origins.ts'

type RelayHandler = ReturnType<typeof createHandler>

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

function hasBody(message: IncomingMessage): boolean {
  return Boolean(message.headers['transfer-encoding']) || Number(message.headers['content-length']) > 0
}

function toRequest(message: IncomingMessage, signal: AbortSignal): Request {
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

export function createRelayServer(handler: RelayHandler) {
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

  return server
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 ? value : fallback
}

export function validateLoopbackApnsOrigin(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  const url = URL.parse(trimmed)
  if (!url || url.origin !== trimmed || !['http:', 'https:'].includes(url.protocol)
      || url.username || url.password || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) {
    throw new Error('invalid_relay_configuration')
  }
  return url.origin
}

function start(): void {
  process.umask(0o077)
  const host = process.env.BROKER_HOST ?? '127.0.0.1'
  const port = Number(process.env.BROKER_PORT ?? '18792')
  const registration = process.env.BROKER_REGISTRATION_MODE ?? 'open'
  if (!['127.0.0.1', '::1'].includes(host) || !Number.isInteger(port) || port < 1 || port > 65535 ||
      !['open', 'closed'].includes(registration)) {
    throw new Error('invalid_relay_configuration')
  }
  const apnsOrigin = validateLoopbackApnsOrigin(process.env.APNS_ORIGIN)
  const origins = parseAllowedOrigins(process.env.BROKER_CORS_ORIGINS)
  const store = openMemoryStore({ timingSafeEqual })
  const apnsSender = createNodeApnsSender()
  const handler = createHandler({
    store,
    timingSafeEqual,
    apnsKeyId: process.env.APNS_KEY_ID,
    apnsTeamId: process.env.APNS_TEAM_ID,
    apnsPrivateKey: process.env.APNS_PRIVATE_KEY,
    apnsTopic: process.env.APNS_TOPIC,
    apnsEnv: process.env.APNS_ENV,
    apnsOrigin,
    maxDailyDevicePushes: parseNonNegativeInt(process.env.MAX_DAILY_DEVICE_PUSHES, 500),
    maxDailyGlobalPushes: parseNonNegativeInt(process.env.MAX_DAILY_GLOBAL_PUSHES, 25_000),
    registrationClosed: registration === 'closed',
    registrationToken: process.env.BROKER_REGISTRATION_TOKEN?.trim() || undefined,
    allowedOrigins: origins,
    sendApns: apnsSender.send,
  })
  const server = createRelayServer(handler)
  server.once('error', () => {
    console.error('push_relay_listen_failed')
    process.exitCode = 1
  })
  server.once('close', () => apnsSender.close())
  server.listen(port, host, () => console.info('push_relay_listening'))
  const stop = () => server.close()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

if (import.meta.main) {
  try {
    start()
  } catch {
    console.error('push_relay_start_failed')
    process.exitCode = 1
  }
}
