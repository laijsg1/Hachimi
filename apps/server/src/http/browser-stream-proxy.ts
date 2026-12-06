import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { browserStreamClientFrameSchema } from '@hachimi/protocol'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import type { GatewayAuth } from '../services/auth.ts'
import { DesktopControlHttpError, sanitizeControlErrorMessage, type DesktopScreencastEvent } from '../services/desktop-control-client.ts'
import type { DesktopInputGate, DesktopLease } from '../services/desktop-lease.ts'

const highWaterBytes = 512 * 1024
const maxControlBufferBytes = 2 * 1024 * 1024

function decodeTextFrame(data: RawData): string | null {
  try {
    const bytes = Array.isArray(data)
      ? Buffer.concat(data)
      : Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data)
    return bytes.toString('utf8')
  } catch {
    return null
  }
}

export function createBrowserStreamProxy(desktop: DesktopLease | undefined, auth: GatewayAuth) {
  const server = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 })

  function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    if (!desktop || desktop.transport !== 'screencast' || !desktop.control) {
      return socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
    }
    const control = desktop.control
    const tickets = new URL(request.url ?? '', 'http://localhost').searchParams.getAll('ticket')
    const [ticket] = tickets
    const grant = tickets.length === 1 && ticket && /^[\w-]{43}$/u.test(ticket) && desktop.consume(ticket)
    if (!grant || !auth.active(grant.principalId)) {
      return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
    }

    server.handleUpgrade(request, socket, head, (ws) => {
      let closed = false
      let takeoverReady = false
      let currentScopeId = grant.scopeId
      let currentBrowserEpoch = grant.browserEpoch
      let streamAbort: AbortController | null = null
      let stopScreencast: (() => void) | null = null

      function sendJsonFrame(payload: unknown, droppable = false) {
        if (closed || ws.readyState !== WebSocket.OPEN) return
        if (droppable && ws.bufferedAmount > highWaterBytes) return
        if (!droppable && ws.bufferedAmount > maxControlBufferBytes) return
        ws.send(JSON.stringify(payload))
      }

      type Input = Parameters<typeof control.dispatchInput>[0]
      const inputQueue: Array<{ seq: number; input: Input }> = []
      let draining = false

      function notReady(seq: number) {
        sendJsonFrame({ type: 'input_result', seq, ok: false, error: 'desktop_lease_not_ready' })
      }

      function rejectQueued() {
        for (const { seq } of inputQueue.splice(0)) notReady(seq)
      }

      const currentInputTarget = () => {
        const active = desktop.getActiveLease()
        if (!closed && takeoverReady && active?.leaseId === grant.leaseId && active?.state === 'connected' &&
            active.boundTargetId && active.targetScopeId === currentScopeId && active.browserEpoch === currentBrowserEpoch) {
          return { leaseId: active.leaseId, scopeId: currentScopeId, targetId: active.boundTargetId, browserEpoch: currentBrowserEpoch }
        }
      }

      async function drainInputs() {
        if (draining) return
        draining = true
        try {
          while (inputQueue.length) {
            const { seq, input } = inputQueue.shift()!
            const target = currentInputTarget()
            if (!target || target.scopeId !== input.scopeId || target.targetId !== input.targetId || target.browserEpoch !== input.browserEpoch) {
              notReady(seq)
              continue
            }
            try {
              const { data } = await control.dispatchInput(input)
              sendJsonFrame({ type: 'input_result', seq, ok: true, data })
            } catch (error) {
              if (error instanceof DesktopControlHttpError) {
                sendJsonFrame({
                  type: 'input_result',
                  seq,
                  ok: false,
                  error: sanitizeControlErrorMessage(error.message, error.code),
                })
              } else {
                process.stderr.write(`[browser-stream-proxy] input dispatch error: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
                sendJsonFrame({
                  type: 'input_result',
                  seq,
                  ok: false,
                  error: sanitizeControlErrorMessage(error, 'input_dispatch_failed'),
                })
              }
            }
          }
        } finally {
          draining = false
        }
      }

      function stopStream() {
        stopScreencast?.()
        stopScreencast = null
        streamAbort?.abort()
        streamAbort = null
      }

      function disconnect() {
        if (closed) return
        rejectQueued()
        closed = true
        takeoverReady = false
        stopStream()
        ws.terminate()
      }

      function startSubscription(
        scopeId: string,
        opts?: { maxWidth?: number; maxHeight?: number; quality?: number },
      ) {
        if (closed) return
        stopStream()
        if (currentScopeId !== scopeId) rejectQueued()
        currentScopeId = scopeId
        const abort = new AbortController()
        streamAbort = abort
        stopScreencast = control.subscribeScreencast(
          { scopeId, maxWidth: opts?.maxWidth, maxHeight: opts?.maxHeight, quality: opts?.quality },
          abort.signal,
          (event: DesktopScreencastEvent) => {
            if (closed || abort.signal.aborted) return
            if (event.type === 'meta') {
              if (currentBrowserEpoch !== event.browserEpoch) rejectQueued()
              currentBrowserEpoch = event.browserEpoch
              sendJsonFrame(event)
            } else if (event.type === 'frame') {
              sendJsonFrame(event, true)
            } else {
              sendJsonFrame({
                ...event,
                message: sanitizeControlErrorMessage(event.message, event.code || 'Screencast stream error'),
              })
            }
          },
        )
      }

      const gate: DesktopInputGate = {
        latestCutover: () => 0,
        isOpen: () => takeoverReady,
        open: () => { takeoverReady = true },
        close: () => { takeoverReady = false; rejectQueued() },
        releaseHeldInputs: () => undefined,
        awaitCutoverMarker: async () => false,
        drainServerFence: async () => 'ok',
      }

      const untrack = auth.track(grant.principalId, disconnect)
      const detach = grant.mode === 'takeover'
        ? grant.attach(disconnect, {
          gate,
          isPrincipalActive: () => auth.active(grant.principalId),
        })
        : undefined

      if (grant.mode === 'takeover' && !detach) {
        untrack()
        return disconnect()
      }

      startSubscription(currentScopeId)

      let missedPongs = 0
      const heartbeat = setInterval(() => {
        if (missedPongs >= 2) return disconnect()
        missedPongs += 1
        ws.ping()
      }, 25_000).unref()

      ws.on('pong', () => { missedPongs = 0 })
      ws.on('error', disconnect)
      ws.once('close', () => {
        untrack()
        clearInterval(heartbeat)
        disconnect()
        detach?.()
      })

      ws.on('message', (bytes, binary) => {
        if (binary) {
          sendJsonFrame({ type: 'error', code: 'binary_frame_unsupported', message: 'Binary frames are not supported' })
          return
        }
        const text = decodeTextFrame(bytes)
        let parsedJson: unknown
        try {
          parsedJson = text ? JSON.parse(text) : null
        } catch {
          sendJsonFrame({ type: 'error', code: 'invalid_json', message: 'Malformed JSON frame' })
          return
        }
        const parsed = browserStreamClientFrameSchema.safeParse(parsedJson)
        if (!parsed.success) {
          sendJsonFrame({ type: 'error', code: 'invalid_frame', message: 'Invalid browser stream frame' })
          return
        }
        const frame = parsed.data

        if (frame.type === 'subscribe') {
          if (grant.mode === 'takeover') {
            const active = desktop.getActiveLease()
            const allowedScopeId = active?.leaseId === grant.leaseId ? active.targetScopeId : grant.scopeId
            if (frame.scopeId !== allowedScopeId) {
              sendJsonFrame({
                type: 'error',
                code: 'focus_required',
                message: 'Takeover scope changes must go through /api/desktop/focus',
              })
              return
            }
          }
          startSubscription(frame.scopeId, {
            maxWidth: frame.maxWidth,
            maxHeight: frame.maxHeight,
            quality: frame.quality,
          })
          return
        }

        if (grant.mode !== 'takeover') {
          sendJsonFrame({
            type: 'input_result',
            seq: frame.seq,
            ok: false,
            error: 'view_mode_input_forbidden',
          })
          return
        }

        const target = currentInputTarget()
        if (!target) return notReady(frame.seq)
        const last = inputQueue.at(-1)
        if (frame.action.kind === 'mouse' && frame.action.type === 'mouseMoved' &&
            last?.input.action.kind === 'mouse' && last.input.action.type === 'mouseMoved') {
          inputQueue.pop()
          sendJsonFrame({ type: 'input_result', seq: last.seq, ok: true })
        }
        inputQueue.push({ seq: frame.seq, input: { ...target, action: frame.action } })
        void drainInputs()
      })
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
