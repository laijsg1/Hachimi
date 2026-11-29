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
      tcp.setNoDelay(true)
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
      let missedPongs = 0
      const heartbeat = setInterval(() => {
        if (missedPongs >= 2) return disconnect()
        missedPongs += 1
        ws.ping()
      }, 25_000).unref()
      ws.on('pong', () => { missedPongs = 0 })
      ws.once('close', () => {
        untrack()
        clearInterval(heartbeat)
        disconnect()
        detach?.()
      })
      tcp.once('close', disconnect)
      const highWaterBytes = 512 * 1024
      const lowWaterBytes = 128 * 1024
      tcp.on('data', (bytes: Buffer) => {
        if (filter && !filter.receiveServer(bytes)) return disconnect()
        if (ws.readyState !== ws.OPEN) return disconnect()
        ws.send(bytes, { binary: true }, (error) => {
          if (error) return disconnect()
          if (tcp.isPaused() && ws.bufferedAmount < lowWaterBytes) tcp.resume()
        })
        if (ws.bufferedAmount > highWaterBytes) tcp.pause()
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
