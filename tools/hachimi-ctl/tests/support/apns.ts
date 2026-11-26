import { once } from 'node:events'
import { createServer } from 'node:http2'
import type { IncomingHttpHeaders, ServerHttp2Session, ServerHttp2Stream } from 'node:http2'

export type ApnsRequest = { headers: IncomingHttpHeaders; payload: unknown; token: string }

export async function localApns(handle: (request: ApnsRequest, stream: ServerHttp2Stream) => void) {
  const server = createServer()
  const connections = new Set<ServerHttp2Session>()
  const requests: ApnsRequest[] = []
  server.on('session', (connection) => {
    connections.add(connection)
    connection.on('error', () => undefined)
    connection.once('close', () => connections.delete(connection))
  })
  server.on('stream', (stream, headers) => {
    let body = ''
    stream.on('error', () => undefined)
    stream.setEncoding('utf8')
    stream.on('data', (chunk: string) => { body += chunk })
    stream.on('end', () => {
      const payload: unknown = JSON.parse(body)
      const request = { headers, payload, token: decodeURIComponent(String(headers[':path']).slice('/3/device/'.length)) }
      requests.push(request)
      handle(request, stream)
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('APNs 替身缺少端口')
  return {
    url: 'http://127.0.0.1:' + address.port,
    requests,
    async close() {
      for (const connection of connections) connection.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

export function answerApns(stream: ServerHttp2Stream, status: number, reason?: string) {
  stream.respond({ ':status': status })
  stream.end(reason ? JSON.stringify({ reason }) : undefined)
}
