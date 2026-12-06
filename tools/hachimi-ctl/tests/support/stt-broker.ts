import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { WebSocketServer } from 'ws'
import type { WebSocket } from 'ws'

export type LoopbackBrokerSession = {
  ws: WebSocket
  audioBytes: number
  clientFrames: unknown[]
  sendInterim: (segmentId: string, text: string) => void
  sendFinal: (segmentId: string, text: string) => void
  sendDone: () => void
  sendError: (code: string) => void
}

export async function startLoopbackSttBroker(options?: { registrationToken?: string }) {
  const tokens = new Set<string>()
  const sessions: LoopbackBrokerSession[] = []
  const sessionWaiters: ((session: LoopbackBrokerSession) => void)[] = []
  const wss = new WebSocketServer({ noServer: true })

  const server = createServer((request, response) => {
    if (request.method === 'POST' && request.url === '/v1/installations') {
      if (options?.registrationToken && request.headers['x-broker-registration-token'] !== options.registrationToken) {
        response.writeHead(401).end()
        return
      }
      const token = randomBytes(24).toString('hex')
      tokens.add(token)
      response.writeHead(201, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ installationId: 'inst-e2e-1', token }))
      return
    }
    response.writeHead(404).end()
  })

  server.on('upgrade', (request: IncomingMessage, socket, head) => {
    if (request.url !== '/v1/voice/stream') {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      return
    }
    const auth = request.headers.authorization
    const bearer = auth?.startsWith('Bearer ') ? auth.slice(7) : ''
    if (!tokens.has(bearer)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      return
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      const session: LoopbackBrokerSession = {
        ws,
        audioBytes: 0,
        clientFrames: [],
        sendInterim: (segmentId, text) => ws.send(JSON.stringify({ type: 'interim', segmentId, text })),
        sendFinal: (segmentId, text) => ws.send(JSON.stringify({ type: 'final', segmentId, text })),
        sendDone: () => ws.send(JSON.stringify({ type: 'done' })),
        sendError: (code) => ws.send(JSON.stringify({ type: 'error', code })),
      }
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          session.audioBytes += (data as Buffer).byteLength
          return
        }
        try {
          session.clientFrames.push(JSON.parse(data.toString('utf8')))
        } catch {
          return
        }
      })
      sessions.push(session)
      const waiter = sessionWaiters.shift()
      if (waiter) waiter(session)
    })
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }

  return {
    url: `http://127.0.0.1:${port}`,
    sessions,
    nextSession(): Promise<LoopbackBrokerSession> {
      return new Promise((resolve) => sessionWaiters.push(resolve))
    },
    async close() {
      for (const client of wss.clients) client.terminate()
      wss.close()
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    },
  }
}
