import { wsFrameV2Schema } from '@hachimi/protocol'
import type { WsFrameV2 } from '@hachimi/protocol'
import { nativeAppState, subscribeNativeConnection } from '../native/app-lifecycle.ts'
import { GatewayError } from './gateway-api.ts'
import type { GatewayApi } from './gateway-api.ts'

export type ConnectionStatus = 'connected' | 'reconnecting' | 'unconfigured'

export const protocolMismatchMessage = '客户端与网关协议版本不匹配，请刷新或升级客户端。'

export function isProtocolMismatchClose(event: Pick<CloseEvent, 'code' | 'reason'>) {
  return (event.code >= 4000 && event.code <= 4099)
    || (Boolean(event.reason) && /protocol|version|unsupported/iu.test(event.reason))
}

function isProtocolMismatchError(error: unknown) {
  return error instanceof GatewayError
    && (error.status === 400 || error.status === 426
      || (typeof error.code === 'string' && /protocol|version|unsupported/iu.test(error.code)))
}

type ClientFrame =
  | Pick<Extract<WsFrameV2, { type: 'ping' }>, 'type' | 'sentAtMs'>
  | Pick<Extract<WsFrameV2, { type: 'pong' }>, 'type' | 'sentAtMs'>
  | Pick<Extract<WsFrameV2, { type: 'app.state' }>, 'type' | 'state'>

type Options = {
  origin: string
  ticket: GatewayApi['ticket']
  signal: AbortSignal
  onStatus: (status: ConnectionStatus) => void
  onFrame: (frame: WsFrameV2) => void
  onOpen: () => void
  onProtocolMismatch?: (message: string) => void
}

function appState() {
  return (nativeAppState() ?? (document.visibilityState === 'visible')) ? 'active' : 'background'
}

function socketUrl(origin: string, ticket: string) {
  const url = new URL('/ws', origin)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.search = new URLSearchParams({ ticket, appState: appState(), protocol: '2', memory: 'items', taskThreads: '1' }).toString()
  return url
}

function decodeFrame(data: unknown) {
  if (typeof data !== 'string') return
  try {
    const payload: unknown = JSON.parse(data)
    return wsFrameV2Schema.safeParse(payload).data
  } catch {
    return undefined
  }
}

export function startWsClient({ origin, ticket, signal, onStatus, onFrame, onOpen, onProtocolMismatch }: Options) {
  let socket: WebSocket | undefined
  let reconnect: ReturnType<typeof setTimeout> | undefined
  let handshake: ReturnType<typeof setTimeout> | undefined
  let watchdog: ReturnType<typeof setInterval> | undefined
  let pendingPing: { sentAtMs: number; deadline: number } | undefined
  let connecting = false
  let refused = false
  let attempt = 0

  function send(frame: ClientFrame) {
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ ...frame, version: 2, kind: 'ephemeral' }))
    }
  }

  function retire() {
    clearTimeout(handshake)
    clearInterval(watchdog)
    pendingPing = undefined
    const previous = socket
    socket = undefined
    previous?.close()
  }

  function failProtocolMismatch() {
    refused = true
    clearTimeout(reconnect)
    reconnect = undefined
    retire()
    onStatus('unconfigured')
    onProtocolMismatch?.(protocolMismatchMessage)
  }

  function retry() {
    retire()
    if (signal.aborted || refused || reconnect !== undefined) return
    onStatus('reconnecting')
    const delay = Math.min(8000, 250 * 2 ** Math.min(attempt++, 5))
    reconnect = setTimeout(() => {
      reconnect = undefined
      void connect()
    }, delay)
  }

  function ping() {
    if (pendingPing) {
      if (performance.now() >= pendingPing.deadline) retry()
      return
    }
    const sentAtMs = Date.now()
    pendingPing = { sentAtMs, deadline: performance.now() + 10000 }
    send({ type: 'ping', sentAtMs })
  }

  async function connect() {
    if (signal.aborted || connecting || socket || refused) return
    connecting = true
    try {
      const { ticket: value, expiresAtMs } = await ticket()
      if (signal.aborted) return
      const connection = new WebSocket(socketUrl(origin, value))
      socket = connection
      handshake = setTimeout(retry, Math.max(0, Math.min(5000, expiresAtMs - Date.now())))
      connection.onopen = () => {
        if (socket !== connection) return
        clearTimeout(handshake)
        send({ type: 'app.state', state: appState() })
        ping()
        watchdog = setInterval(ping, 10000)
        onStatus('connected')
        onOpen()
      }
      connection.onmessage = (event: MessageEvent<unknown>) => {
        if (socket !== connection) return
        const frame = decodeFrame(event.data)
        if (!frame) return
        if (frame.type === 'ping') send({ type: 'pong', sentAtMs: frame.sentAtMs })
        else if (frame.type === 'pong' && frame.sentAtMs === pendingPing?.sentAtMs) {
          pendingPing = undefined
          attempt = 0
        } else if (frame.type !== 'pong') onFrame(frame)
      }
      connection.onerror = () => undefined
      connection.onclose = (event: CloseEvent) => {
        if (socket !== connection) return
        if (isProtocolMismatchClose(event)) failProtocolMismatch()
        else retry()
      }
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof GatewayError && error.status === 401) {
        refused = true
        onStatus('unconfigured')
      } else if (isProtocolMismatchError(error)) failProtocolMismatch()
      else retry()
    } finally {
      connecting = false
    }
  }

  function wake() {
    if (socket?.readyState === WebSocket.OPEN) {
      send({ type: 'app.state', state: appState() })
      if (appState() === 'active') ping()
    } else if (appState() === 'active' && !socket && !refused) {
      clearTimeout(reconnect)
      reconnect = undefined
      void connect()
    }
  }

  subscribeNativeConnection((reconnectNow) => {
    send({ type: 'app.state', state: appState() })
    if (!reconnectNow || signal.aborted || refused || connecting) return
    retire()
    clearTimeout(reconnect)
    reconnect = undefined
    onStatus('reconnecting')
    void connect()
  }, signal)

  document.addEventListener('visibilitychange', wake, { signal })
  window.addEventListener('online', wake, { signal })
  signal.addEventListener('abort', () => {
    clearTimeout(reconnect)
    retire()
  }, { once: true })
  void connect()

  return { reconnect: retry }
}
