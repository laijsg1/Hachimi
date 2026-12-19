import type { Server } from 'node:http'
import { idSchema, projectMemoryState, wsEphemeralFrameSchema, wsEphemeralFrameV2Schema } from '@hachimi/protocol'
import type { MemoryFormat, WsFrame, WsFrameV2 } from '@hachimi/protocol'
import { WebSocket, WebSocketServer } from 'ws'
import type { RawData } from 'ws'
import type { AppState, TaskThreadsLevel } from '../services/gateway-events.ts'
import type { Gateway } from '../services/gateway.ts'

import { createBrowserStreamProxy } from './browser-stream-proxy.ts'
import { isAllowedLocalOrigin } from './origin-guard.ts'
import { createVoiceProxy } from './voice-proxy.ts'
import { createVncProxy } from './vnc-proxy.ts'
import { memoryItemsFormat, parseTaskThreadsVersion } from './workbench.ts'

function isAppState(value: string | null): value is AppState {
  return value === 'active' || value === 'inactive' || value === 'background'
}

function parseFrame(data: RawData, version: 1 | 2) {
  try {
    const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data)
    const raw: unknown = JSON.parse(bytes.toString('utf8'))
    return (version === 1 ? wsEphemeralFrameSchema : wsEphemeralFrameV2Schema).safeParse(raw).data
  } catch {
    return undefined
  }
}

export function attachWebSocket(server: Server, gateway: Gateway) {
  const vnc = createVncProxy(gateway.desktop, gateway.auth)
  const browserStream = createBrowserStreamProxy(gateway.desktop, gateway.auth)
  const voice = createVoiceProxy(gateway.voice, gateway.auth)
  const websocket = new WebSocketServer({ noServer: true, maxPayload: 4096 })
  const missedPongs = new Map<WebSocket, number>()
  const heartbeat = setInterval(() => {
    for (const socket of websocket.clients) {
      if (socket.readyState !== WebSocket.OPEN) continue
      const missed = missedPongs.get(socket) ?? 0
      if (missed >= 2) {
        missedPongs.delete(socket)
        socket.terminate()
      } else {
        missedPongs.set(socket, missed + 1)
        socket.ping()
      }
    }
  }, 25_000).unref()

  function connect(socket: WebSocket, state: AppState, version: 1 | 2, principalId: string, memoryFormat: MemoryFormat, taskThreads: TaskThreadsLevel, activeSessionId: string | null) {
    const untrack = gateway.auth.track(principalId, () => socket.terminate())
    function send(frame: WsFrame | WsFrameV2) {
      if (socket.readyState !== WebSocket.OPEN) return
      if (socket.bufferedAmount > 1024 * 1024) socket.terminate()
      else if (frame.type === 'memory.updated') {
        socket.send(JSON.stringify({ ...frame, memory: projectMemoryState(frame.memory, memoryFormat) }))
      } else socket.send(JSON.stringify(frame))
    }

    const presence = gateway.subscribe(send, state, () => socket.readyState === WebSocket.OPEN && (missedPongs.get(socket) ?? 0) < 2, version, taskThreads, activeSessionId)
    socket.on('pong', () => missedPongs.delete(socket))
    socket.on('message', (bytes, binary) => {
      if (binary) return socket.close(1003)
      const frame = parseFrame(bytes, version)
      if (frame?.type === 'app.state') {
        presence.update(frame.state, 'activeSessionId' in frame ? frame.activeSessionId : undefined)
      } else if (frame?.type === 'ping') {
        missedPongs.delete(socket)
        send({ version, kind: 'ephemeral', type: 'pong', sentAtMs: frame.sentAtMs })
      }
    })
    socket.on('error', () => socket.terminate())
    socket.once('close', (code) => {
      untrack()
      presence.close(code)
      missedPongs.delete(socket)
    })
  }

  server.on('upgrade', (request, socket, head) => {
    socket.on('error', () => socket.destroy())
    if (gateway.localMode && !isAllowedLocalOrigin(request.headers.origin, request.headers.host)) {
      return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    }
    const path = request.url?.split('?', 1)[0]
    if (path === '/ws/vnc') return vnc.upgrade(request, socket, head)
    if (path === '/ws/browser') return browserStream.upgrade(request, socket, head)
    if (path === '/api/voice/stream') return voice.upgrade(request, socket, head)
    if (path !== '/ws') {
      return socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
    }
    const url = new URL('http://localhost' + request.url)
    const tickets = url.searchParams.getAll('ticket')
    const states = url.searchParams.getAll('appState')
    const protocols = url.searchParams.getAll('protocol')
    const [protocol = '1'] = protocols
    if (protocols.length > 1 || (protocol !== '1' && protocol !== '2')) {
      return socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
    }
    const [ticket] = tickets
    const [state = null] = states
    const principal = tickets.length === 1 && ticket && states.length === 1 && isAppState(state) && gateway.auth.consumePrincipalTicket(ticket)
    if (!principal || !isAppState(state)) {
      return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
    }
    const memoryFormat = url.searchParams.get('memory') === 'items' ? memoryItemsFormat(url.searchParams) : 'docs'
    const rawActive = url.searchParams.get('activeSessionId')
    const parsedActive = rawActive ? idSchema.safeParse(rawActive) : undefined
    const activeSessionId = parsedActive?.success ? parsedActive.data : null
    websocket.handleUpgrade(request, socket, head, (connection) =>
      connect(connection, state, protocol === '2' ? 2 : 1, principal.id, memoryFormat, parseTaskThreadsVersion(url.searchParams), activeSessionId))
  })

  return () => {
    clearInterval(heartbeat)
    for (const socket of websocket.clients) socket.terminate()
    websocket.close()
    vnc.close()
    browserStream.close()
    voice.close()
  }
}
