import { createConnection } from 'node:net'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer } from 'ws'
import type { GatewayAuth } from '../services/auth.ts'
import type { DesktopLease } from '../services/desktop-lease.ts'
import { createRfbInputGate } from './rfb-input-gate.ts'

function parseCutoverMarker(raw: string): number | null {
  try {
    const parsed = JSON.parse(raw) as { type?: unknown; cutoverSeq?: unknown }
    if (parsed?.type === 'hachimi.cutover' && typeof parsed.cutoverSeq === 'number' && Number.isSafeInteger(parsed.cutoverSeq) && parsed.cutoverSeq > 0) {
      return parsed.cutoverSeq
    }
  } catch {
    // ignore invalid text frames
  }
  return null
}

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
      const highWaterBytes = 512 * 1024
      const lowWaterBytes = 128 * 1024

      let gate: ReturnType<typeof createRfbInputGate> | undefined
      function disconnect() {
        gate?.destroy()
        tcp.destroy()
        ws.terminate()
      }

      gate = createRfbInputGate({
        mode: grant.mode,
        initialOpen: false,
        onCutoverTimeout: disconnect,
        forwardToServer(bytes) {
          if (tcp.destroyed) return
          tcp.write(bytes)
          if (tcp.writableNeedDrain) ws.pause()
        },
        forwardToClient(bytes) {
          if (ws.readyState !== ws.OPEN) return disconnect()
          ws.send(bytes, { binary: true }, (error) => {
            if (error) return disconnect()
            if (tcp.isPaused() && ws.bufferedAmount < lowWaterBytes) tcp.resume()
          })
          if (ws.bufferedAmount > highWaterBytes) tcp.pause()
        },
      })

      const untrack = auth.track(grant.principalId, disconnect)
      const detach = grant.mode === 'takeover'
        ? grant.attach(disconnect, {
          gate: gate.controller,
          isPrincipalActive: () => auth.active(grant.principalId),
        })
        : undefined
      tcp.on('error', disconnect)
      ws.on('error', disconnect)
      if (grant.mode === 'takeover' && !detach) {
        untrack()
        return disconnect()
      }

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

      tcp.on('data', (bytes: Buffer) => {
        if (!gate?.receiveServer(bytes)) return disconnect()
      })
      ws.on('message', (bytes, binary) => {
        if (!binary) {
          // On takeover sockets, allow JSON cutover markers on the same FIFO WebSocket!
          if (grant.mode === 'takeover') {
            const text = typeof bytes === 'string' ? bytes : Buffer.isBuffer(bytes) ? bytes.toString('utf8') : ''
            const cutoverSeq = parseCutoverMarker(text)
            if (cutoverSeq !== null) {
              gate?.controller.observeCutoverMarker(cutoverSeq)
              return
            }
          }
          return disconnect()
        }
        const buf = Buffer.isBuffer(bytes) ? bytes : Array.isArray(bytes) ? Buffer.concat(bytes) : Buffer.from(bytes)
        if (!gate?.receiveClient(buf)) return disconnect()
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
