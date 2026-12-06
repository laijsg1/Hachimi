import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, resolve, sep } from 'node:path'
import type { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'

const dist = fileURLToPath(new URL('../../dist', import.meta.url))
const websocketPaths = new Set(['/ws', '/ws/vnc', '/api/voice/stream'])
const gatewayPaths = new Set(['/health', '/api', '/mcp-oauth/callback', ...websocketPaths])
const contentTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
])

async function serveStatic(pathname: string, response: ServerResponse) {
  const path = resolve(dist, '.' + decodeURIComponent(pathname))
  if (path !== dist && !path.startsWith(dist + sep)) {
    response.writeHead(404).end()
    return
  }
  const extension = extname(path)
  const file = extension ? path : resolve(dist, 'index.html')
  const bytes = await readFile(file).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && ['ENOENT', 'EISDIR', 'ENOTDIR'].includes(String(error.code))) return
    throw error
  })
  if (!bytes) {
    response.writeHead(404).end()
    return
  }
  response.writeHead(200, { 'content-type': contentTypes.get(extension || '.html') ?? 'application/octet-stream' }).end(bytes)
}

export async function startProductionProxy(gateway: string) {
  await readFile(resolve(dist, 'index.html')).catch(() => { throw new Error('Run pnpm build:web before production proxy E2E') })
  const target = new URL(gateway)
  const upstream = (incoming: IncomingMessage) => request({
    hostname: target.hostname, port: target.port, method: incoming.method, path: incoming.url,
    headers: incoming.headers, agent: false,
  })
  const server = createServer((incoming, response) => {
    const { pathname } = new URL(incoming.url ?? '/', 'http://127.0.0.1')
    if (gatewayPaths.has(pathname) || pathname.startsWith('/api/')) {
      const outbound = upstream(incoming)
      outbound.on('response', (reply) => {
        response.writeHead(reply.statusCode ?? 502, reply.headers)
        reply.on('error', () => response.destroy())
        reply.pipe(response)
      })
      outbound.on('error', () => {
        if (response.headersSent) response.destroy()
        else response.writeHead(502).end()
      })
      response.on('close', () => outbound.destroy())
      incoming.pipe(outbound)
      return
    }
    void serveStatic(pathname, response).catch(() => response.writeHead(500).end())
  })
  const sockets = new Set<Duplex>()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  server.on('upgrade', (incoming, socket, head) => {
    const { pathname } = new URL(incoming.url ?? '/', 'http://127.0.0.1')
    if (!websocketPaths.has(pathname)) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      return
    }
    const outbound = upstream(incoming)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => outbound.destroy())
    outbound.on('error', () => socket.destroy())
    outbound.on('response', (reply) => {
      reply.resume()
      socket.end('HTTP/1.1 ' + reply.statusCode + ' ' + reply.statusMessage + '\r\nConnection: close\r\n\r\n')
    })
    outbound.on('upgrade', (reply, peer, upstreamHead) => {
      const headers = Object.entries(reply.headers).flatMap(([name, values]) =>
        [values].flat().map((value) => name + ': ' + value))
      socket.write(['HTTP/1.1 101 Switching Protocols', ...headers, '', ''].join('\r\n'))
      if (upstreamHead.length) socket.write(upstreamHead)
      if (head.length) peer.write(head)
      peer.on('error', () => socket.destroy())
      peer.once('close', () => socket.destroy())
      socket.once('close', () => peer.destroy())
      socket.pipe(peer).pipe(socket)
    })
    outbound.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Proxy did not bind to a TCP port')
  return {
    url: 'http://127.0.0.1:' + address.port,
    async close() {
      const closed = once(server, 'close')
      server.close()
      for (const socket of sockets) socket.destroy()
      await closed
    },
  }
}
