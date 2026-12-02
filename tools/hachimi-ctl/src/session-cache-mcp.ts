import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { Frame } from './session-cache-rpc.ts'
import { record } from './session-cache-rpc.ts'

export function fixtureTool(name: string, description = 'Return a read-only synthetic receipt.') {
  return { name, description, inputSchema: { type: 'object', properties: {}, additionalProperties: false } }
}

export async function serveProbeMcp(options: {
  tools: () => ReturnType<typeof fixtureTool>[]
  call?: (name: string, args: Frame) => unknown | Promise<unknown>
  allowAnonymous?: boolean
  proxy?: (request: import('node:http').IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => void
}) {
  const tokens = new Map<string, string>()
  const events: { client: string; method: string; name?: string; status: number; connection: number }[] = []
  let connectionCount = 0
  let requests = 0
  const connections = new WeakMap<object, number>()
  const server = createServer(async (req, res) => {
    requests++
    if (req.url !== '/mcp' || req.method !== 'POST') { res.writeHead(405).end(); return }
    try {
      const chunks: Buffer[] = []
      let bytes = 0
      for await (const chunk of req) {
        if (!Buffer.isBuffer(chunk) || (bytes += chunk.length) > 65_536) throw new Error('Invalid MCP body')
        chunks.push(chunk)
      }
      const message = record(JSON.parse(Buffer.concat(chunks).toString()))
      const params = record(message.params)
      const name = typeof params.name === 'string' ? params.name : undefined
      const method = String(message.method)
      const authorization = req.headers.authorization
      const client = authorization ? tokens.get(authorization) : (!tokens.size || options.allowAnonymous ? 'static' : undefined)
      const status = client ? 200 : 401
      events.push({ client: client ?? 'revoked', method, name, status, connection: connections.get(req.socket) ?? 0 })
      if (!client) { res.writeHead(status).end(); return }
      if (message.id === undefined) { res.writeHead(202).end(); return }
      const tools = options.tools()
      const result = method === 'initialize' ? {
        protocolVersion: params.protocolVersion, serverInfo: { name: 'stage-zero', version: '1' }, capabilities: { tools: {} },
      } : method === 'tools/list' ? { tools } : method === 'ping' ? {} :
        method === 'tools/call' && name && tools.some((tool) => tool.name === name) ? {
          content: [{ type: 'text', text: JSON.stringify(await options.call?.(name, record(params.arguments)) ?? 'fixture receipt') }],
        } : undefined
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        jsonrpc: '2.0', id: message.id, ...(result ? { result } : { error: { code: -32601, message: 'Method not found' } }),
      }))
    } catch { res.writeHead(400).end() }
  })
  server.on('connection', (socket) => connections.set(socket, ++connectionCount))
  if (options.proxy) server.on('connect', options.proxy)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('MCP loopback address unavailable')
  const url = 'http://127.0.0.1:' + address.port + '/mcp'
  return {
    port: address.port, url, events, requests: () => requests,
    mount(name: string, label?: string) {
      const headers = label ? [{ name: 'Authorization', value: 'Bearer ' + randomBytes(32).toString('hex') }] : []
      for (const { value } of headers) tokens.set(value, label!)
      return { type: 'http', name, url, headers }
    },
    async close() {
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    },
  }
}
