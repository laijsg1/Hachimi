import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { once } from 'node:events'
import type { Duplex } from 'node:stream'
import { z } from 'zod'
import { DesktopMcpRpcError } from './desktop-mcp-bridge.ts'

const rpc = z.object({
  jsonrpc: z.literal('2.0'), id: z.union([z.string().max(128), z.number().int().safe(), z.null()]).optional(),
  method: z.string().max(64), params: z.unknown().optional(),
})
export type BrokerRpc = z.infer<typeof rpc>
export class BrokerError extends Error {
  readonly status: number
  readonly code: string
  readonly details?: Record<string, number>

  constructor(status: number, code: string, details?: Record<string, number>) {
    super(code)
    this.status = status
    this.code = code
    this.details = details
  }
}

function send(response: ServerResponse, status: number, value?: unknown) {
  if (response.destroyed) return
  response.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json' })
  response.end(value === undefined ? undefined : JSON.stringify(value))
}

async function readRpc(request: IncomingMessage) {
  if (!/^application\/json(?:\s*;|$)/iu.test(request.headers['content-type'] ?? '')) {
    throw new BrokerError(415, 'broker_content_type')
  }
  let bytes = 0
  const chunks: Buffer[] = []
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk) || (bytes += chunk.length) > 65536) throw new BrokerError(413, 'broker_request_limit')
    chunks.push(chunk)
  }
  try {
    return rpc.parse(JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')))
  } catch {
    throw new BrokerError(400, 'broker_invalid_rpc')
  }
}

export async function listenBroker<Grant extends { revoke: () => void }>(port: number, authenticate: (value: string | undefined) => Grant | undefined,
  dispatch: (grant: Grant, message: BrokerRpc) => Promise<unknown>, connect?: (request: IncomingMessage, socket: Duplex, head: Buffer) => void,
  track?: (grant: Grant, abort: () => void) => () => void) {
  let authority: string
  const active = new Set<Promise<void>>()
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const { host, origin, authorization } = request.headersDistinct
    if (host?.length !== 1 || host[0] !== authority || origin !== undefined) throw new BrokerError(403, 'broker_access_denied')
    if (request.url !== '/mcp') throw new BrokerError(404, 'broker_not_found')
    const grant = authenticate(authorization?.length === 1 ? authorization[0] : undefined)
    if (!grant) throw new BrokerError(401, 'broker_grant_invalid')
    if (request.method === 'DELETE') {
      grant.revoke()
      return send(response, 204)
    }
    if (request.method !== 'POST') throw new BrokerError(405, 'broker_method')
    if (request.headers.expect !== undefined) throw new BrokerError(417, 'broker_expectation')
    const done = track?.(grant, () => request.destroy())
    const flushed = done && Promise.withResolvers<void>()
    if (flushed) response.once('finish', flushed.resolve).once('close', flushed.resolve)
    let id: BrokerRpc['id']
    const disconnect = () => { if (!response.writableFinished) grant.revoke() }
    response.once('close', disconnect)
    response.once('finish', () => response.off('close', disconnect))
    try {
      const message = await readRpc(request)
      id = message.id
      const result = await dispatch(grant, message)
      if (id === undefined) return send(response, 202)
      send(response, 200, { jsonrpc: '2.0', id, result })
    } catch (error) {
      fail(request, response, error, id)
    } finally {
      if (flushed) await flushed.promise
      done?.()
    }
  }

  function fail(request: IncomingMessage, response: ServerResponse, error: unknown, id: BrokerRpc['id'] = null) {
    request.resume()
    if (response.destroyed) return
    if (!request.complete) response.setHeader('connection', 'close')
    if (error instanceof DesktopMcpRpcError) return send(response, 200, { jsonrpc: '2.0', id: id ?? null, error: error.rpc })
    const known = error instanceof BrokerError ? error : new BrokerError(500, 'broker_failed')
    if (known.status === 401) response.setHeader('www-authenticate', 'Bearer')
    send(response, known.status, { jsonrpc: '2.0', id: id ?? null,
      error: { code: known.status === 400 ? -32602 : -32000, message: known.code, data: known.details } })
  }

  function receive(request: IncomingMessage, response: ServerResponse) {
    const task = handle(request, response).catch((error: unknown) => fail(request, response, error)).finally(() => active.delete(task))
    active.add(task)
  }

  const server = createServer({ maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 60_000 }, receive)
  server.on('checkContinue', receive)
  if (connect) server.on('connect', connect)
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('broker_address_invalid')
  authority = '127.0.0.1:' + address.port
  return {
    url: 'http://' + authority + '/mcp',
    async close() {
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
      await Promise.allSettled(active)
    },
  }
}
