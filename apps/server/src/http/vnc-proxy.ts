import { createConnection } from 'node:net'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer } from 'ws'
import type { GatewayAuth } from '../services/auth.ts'
import type { DesktopLease } from '../services/desktop-lease.ts'
import { createRfbView } from './rfb-view.ts'

export function createVncProxy(desktop: DesktopLease | undefined, auth: GatewayAuth) {
  const server = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 })
  function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    if (!desktop) return socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
    const tickets = new URL(request.url ?? '', 'http://localhost').searchParams.getAll('ticket')
    const [ticket] = tickets
    const grant = tickets.length === 1 && ticket && /^[\w-]{43}$/u.test(ticket) && desktop.consume(ticket)
    if (!grant || !auth.active(grant.principalId)) return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
    server.handleUpgrade(request, socket, head, (ws) => {
      const tcp = createConnection(desktop.target)
      function disconnect() {
        tcp.destroy()
        ws.terminate()
      }
      const untrack = auth.track(grant.principalId, disconnect)
      const detach = grant.mode === 'takeover' ? grant.connect(disconnect) : undefined
      tcp.on('error', disconnect)
      ws.on('error', disconnect)
      if (grant.mode === 'takeover' && !detach) return disconnect()
      const filter = grant.mode === 'view' ? createRfbView((bytes) => tcp.write(bytes)) : undefined
      let pong = true
      const heartbeat = setInterval(() => {
        if (!pong) return disconnect()
        pong = false
        ws.ping()
      }, 15000).unref()
      ws.on('pong', () => { pong = true })
      ws.once('close', () => {
        untrack()
        clearInterval(heartbeat)
        disconnect()
        detach?.()
      })
      tcp.once('close', disconnect)
      tcp.on('data', (bytes: Buffer) => {
        if (filter && !filter.receiveServer(bytes)) return disconnect()
        tcp.pause()
        ws.send(bytes, { binary: true }, (error) => error ? disconnect() : tcp.resume())
      })
      ws.on('message', (bytes, binary) => {
        if (!binary || !Buffer.isBuffer(bytes)) return disconnect()
        if (filter) {
          if (!filter.receiveClient(bytes)) return disconnect()
        } else tcp.write(bytes)
        if (tcp.writableNeedDrain) ws.pause()
      })
      tcp.on('drain', () => ws.resume())
    })
  }

  return {
    upgrade,
    close() {
      for (const ws of server.clients) ws.terminate()
      server.close()
    },
  }
}
