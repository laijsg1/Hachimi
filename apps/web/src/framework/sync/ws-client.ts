import { wsFrameV2Schema } from '@hachimi/protocol'
import type { WsFrameV2 } from '@hachimi/protocol'
import { t } from '../i18n/index.ts'
import { nativeAppState, subscribeNativeConnection } from '../native/app-lifecycle.ts'
import { GatewayError, taskThreadFlags } from './gateway-api.ts'
import type { GatewayApi } from './gateway-api.ts'

export type ConnectionStatus = 'connected' | 'reconnecting' | 'unconfigured'

export function protocolMismatchMessage() {
  return t('errors.protocolMismatch')
}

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
  | Pick<Extract<WsFrameV2, { type: 'app.state' }>, 'type' | 'state' | 'activeSessionId'>

type Options = {
  origin: string
  ticket: GatewayApi['ticket']
  signal: AbortSignal
  onStatus: (status: ConnectionStatus) => void
  onFrame: (frame: WsFrameV2) => void
  onOpen: () => void
  onProtocolMismatch?: (message: string) => void
  getActiveSessionId?: () => string | null
  canSendActiveSession?: () => boolean
}

function appState() {
  return (nativeAppState() ?? (document.visibilityState === 'visible')) ? 'active' : 'background'
}

function socketUrl(origin: string, ticket: string, activeSessionId?: string | null) {
  const url = new URL('/ws', origin)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.search = new URLSearchParams({
    ticket, appState: appState(), protocol: '2', memory: 'items', memoryV2: '1', ...taskThreadFlags,
    ...(activeSessionId ? { activeSessionId } : {}),
  }).toString()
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

export function startWsClient({
  origin, ticket, signal, onStatus, onFrame, onOpen, onProtocolMismatch, getActiveSessionId, canSendActiveSession,
}: Options) {
  const handshakeTimeoutMs = 15_000
  const pingIntervalMs = 20_000
  const pongDeadlineMs = 15_000
  const wakeProbeDeadlineMs = 8_000
  let socket: WebSocket | undefined
  let reconnect: ReturnType<typeof setTimeout> | undefined
  let handshake: ReturnType<typeof setTimeout> | undefined
  let watchdog: ReturnType<typeof setInterval> | undefined
  let wakeProbe: ReturnType<typeof setTimeout> | undefined
  let pendingPing: { sentAtMs: number; deadline: number } | undefined
  let connecting = false
  let refused = false
  let attempt = 0

  function clearWakeProbe() {
    clearTimeout(wakeProbe)
    wakeProbe = undefined
  }

  function send(frame: ClientFrame) {
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ ...frame, version: 2, kind: 'ephemeral' }))
    }
  }

  function retire() {
    clearTimeout(handshake)
    clearInterval(watchdog)
    clearWakeProbe()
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
    onProtocolMismatch?.(protocolMismatchMessage())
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

  function ping(deadlineMs = pongDeadlineMs) {
    if (pendingPing) {
      if (performance.now() >= pendingPing.deadline) retry()
      return
    }
    const sentAtMs = Date.now()
    pendingPing = { sentAtMs, deadline: performance.now() + deadlineMs }
    send({ type: 'ping', sentAtMs })
  }

  function sendAppState() {
    const state = appState()
    const activeSessionId = canSendActiveSession?.() ? (getActiveSessionId?.() ?? null) : undefined
    send({ type: 'app.state', state, ...(activeSessionId !== undefined && { activeSessionId }) })
  }

  function probeOnWake() {
    if (socket?.readyState === WebSocket.OPEN) {
      sendAppState()
      if (appState() === 'active') {
        // Clear stale pre-sleep pendingPing so a healthy socket gets a fresh 8s probe instead of immediate teardown
        pendingPing = undefined
        clearWakeProbe()
        const sentAtMs = Date.now()
        pendingPing = { sentAtMs, deadline: performance.now() + wakeProbeDeadlineMs }
        send({ type: 'ping', sentAtMs })
        const probed = socket
        wakeProbe = setTimeout(() => {
          wakeProbe = undefined
          if (socket === probed && pendingPing?.sentAtMs === sentAtMs) retry()
        }, wakeProbeDeadlineMs)
      }
    } else if (appState() === 'active' && !socket && !refused && !connecting) {
      clearTimeout(reconnect)
      reconnect = undefined
      void connect()
    }
  }

  async function connect() {
    if (signal.aborted || connecting || socket || refused) return
    connecting = true
    try {
      const { ticket: value } = await ticket()
      if (signal.aborted) return
      const connection = new WebSocket(socketUrl(origin, value, getActiveSessionId?.()))
      socket = connection
      handshake = setTimeout(retry, handshakeTimeoutMs)
      connection.onopen = () => {
        if (socket !== connection) return
        clearTimeout(handshake)
        sendAppState()
        ping()
        watchdog = setInterval(ping, pingIntervalMs)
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
          clearWakeProbe()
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

  subscribeNativeConnection((reconnectNow) => {
    if (!reconnectNow) {
      sendAppState()
      return
    }
    if (signal.aborted || refused) return
    if (socket?.readyState === WebSocket.OPEN) {
      probeOnWake()
      return
    }
    sendAppState()
    if (connecting) return
    retire()
    clearTimeout(reconnect)
    reconnect = undefined
    onStatus('reconnecting')
    void connect()
  }, signal)

  document.addEventListener('visibilitychange', probeOnWake, { signal })
  window.addEventListener('online', probeOnWake, { signal })
  window.addEventListener('focus', probeOnWake, { signal })
  signal.addEventListener('abort', () => {
    clearTimeout(reconnect)
    retire()
  }, { once: true })
  void connect()

  return { reconnect: retry, syncAppState: sendAppState }
}
