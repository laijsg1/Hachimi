import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { VoiceServerFrame } from '@hachimi/protocol'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import type { GatewayAuth } from '../services/auth.ts'
import type { VoiceService } from '../services/voice-session.ts'

const heartbeatIntervalMs = 25_000
const maxBufferedBytes = 1024 * 1024
const maxPayloadBytes = 128 * 1024

function rawToBuffer(data: RawData): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data)
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data))
  return data
}

export function createVoiceProxy(voice: VoiceService, auth: GatewayAuth) {
  const server = new WebSocketServer({ noServer: true, maxPayload: maxPayloadBytes })
  const activeByPrincipal = new Map<string, () => void>()

  function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    const tickets = new URL('http://localhost' + (request.url ?? '')).searchParams.getAll('ticket')
    const [ticket] = tickets
    const principal = tickets.length === 1 && ticket && auth.consumePrincipalTicket(ticket)
    if (!principal) {
      return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
    }

    server.handleUpgrade(request, socket, head, (ws) => {
      const prior = activeByPrincipal.get(principal.id)
      if (prior) prior()

      let closed = false
      let session: ReturnType<VoiceService['openSession']> | undefined
      let untrack = () => {}
      let missedPongs = 0
      let heartbeat: ReturnType<typeof setInterval> | undefined

      const disconnect = (closeCode = 1000) => {
        if (closed) return
        closed = true
        if (activeByPrincipal.get(principal.id) === disconnect) activeByPrincipal.delete(principal.id)
        if (heartbeat) {
          clearInterval(heartbeat)
          heartbeat = undefined
        }
        untrack()
        session?.close()
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          if (closeCode === 1000) ws.close(1000)
          else ws.terminate()
        }
      }

      ws.on('error', () => disconnect(1008))
      ws.once('close', () => disconnect(1000))

      activeByPrincipal.set(principal.id, disconnect)
      untrack = auth.track(principal.id, () => disconnect(1008))
      if (closed) return

      session = voice.openSession({
        sendFrame(frame: VoiceServerFrame) {
          if (closed || ws.readyState !== WebSocket.OPEN) return
          if (ws.bufferedAmount > maxBufferedBytes) {
            disconnect(1008)
            return
          }
          ws.send(JSON.stringify(frame))
        },
        closeSocket(code = 1000) {
          disconnect(code)
        },
      })

      heartbeat = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return
        if (missedPongs >= 2) {
          disconnect(1008)
          return
        }
        missedPongs += 1
        ws.ping()
      }, heartbeatIntervalMs).unref()

      ws.on('pong', () => {
        missedPongs = 0
      })
      ws.on('message', (data, isBinary) => {
        if (closed) return
        const buffer = rawToBuffer(data)
        if (isBinary) session?.onBinary(buffer)
        else session?.onText(buffer.toString('utf8'))
      })
    })
  }

  return {
    upgrade,
    close() {
      for (const close of [...activeByPrincipal.values()]) close()
      for (const ws of server.clients) ws.terminate()
      server.close()
    },
  }
}
