import { createServer } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { createComposioClient } from './composio.ts'
import { createHandler } from './handler.ts'
import { openStore } from './db/store.ts'

type FetchHandler = (request: Request) => Promise<Response>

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

export function createBrokerServer(handler: FetchHandler) {
  return createServer({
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
      response = await handler(toRequest(incoming, controller.signal))
    } catch {
      response = Response.json({ error: 'invalid_request' }, {
        status: 400, headers: { 'cache-control': 'no-store' },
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
}

function allowedOrigins(value: string | undefined) {
  return new Set((value ?? '').split(',').map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const url = URL.parse(entry)
    if (!url || url.origin !== entry || !['https:', 'http:'].includes(url.protocol)) {
      throw new Error('invalid_cors_origin')
    }
    return url.origin
  }))
}

function start() {
  process.umask(0o077)
  const host = process.env.BROKER_HOST ?? '127.0.0.1'
  const port = Number(process.env.BROKER_PORT ?? '18790')
  const registration = process.env.BROKER_REGISTRATION_MODE ?? 'open'
  if (!['127.0.0.1', '::1'].includes(host) || !Number.isInteger(port) || port < 1 || port > 65535 ||
      !['open', 'closed'].includes(registration)) {
    throw new Error('invalid_broker_configuration')
  }
  const origins = allowedOrigins(process.env.BROKER_CORS_ORIGINS)
  const composio = createComposioClient(process.env.COMPOSIO_API_KEY?.trim(), process.env.COMPOSIO_API_BASE)
  const store = openStore(process.env.BROKER_DB_PATH ?? 'composio-broker.sqlite')
  const handler = createHandler({ store, composio, registrationClosed: registration === 'closed', allowedOrigins: origins })
  const server = createBrokerServer(handler)
  server.once('error', () => {
    store.close()
    console.error('composio_broker_listen_failed')
    process.exitCode = 1
  })
  server.listen(port, host, () => console.info('composio_broker_listening'))
  const stop = () => server.close(() => store.close())
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

if (import.meta.main) {
  try {
    start()
  } catch {
    console.error('composio_broker_start_failed')
    process.exitCode = 1
  }
}
