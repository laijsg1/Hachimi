import { once } from 'node:events'
import { realpath } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import type { RawData } from 'ws'
import {
  closeSocketSafely,
  extractFrameMeta,
  forwardBinaryWsTunnel,
  forwardHttpRequest,
  isLoopbackHost,
  rawDataToText,
  serveConfinedStatic,
} from './fuzz-proxy-transport.ts'
import type {
  ExpectedCloseScope,
  FuzzDisconnectFilter,
  FuzzHeldMatch,
  FuzzHoldHandle,
  FuzzProxyOptions,
  FuzzProxySnapshot,
  ManagedTunnel,
  ParsedFrameMeta,
} from './fuzz-proxy-transport.ts'
export type {
  ExpectedCloseScope,
  FuzzDisconnectFilter,
  FuzzHeldMatch,
  FuzzHoldHandle,
  FuzzProxyOptions,
  FuzzProxySnapshot,
} from './fuzz-proxy-transport.ts'
import { redactSensitiveObject, redactSensitiveText, redactUrlQuery } from './fuzz-trace.ts'
import type {
  FuzzDirection,
  FuzzHardError,
  FuzzHoldFilter,
  FuzzHoldOutcome,
  FuzzHoldReleaseReason,
  FuzzTraceAction,
  FuzzTraceArtifact,
  FuzzTraceEvent,
  FuzzWsEvent,
} from './fuzz-trace.ts'

const BINARY_WS_PATHS = new Set(['/ws/vnc', '/ws/browser', '/api/voice/stream'])
const GATEWAY_HTTP_PATHS = new Set(['/health', '/mcp-oauth/callback'])
const MAX_WS_EVENTS = 500
const MAX_RECENT_OUTCOMES = 100

type QueuedFrame = { data: RawData; isBinary: boolean; rawText?: string; meta?: ParsedFrameMeta }
type DirectionState = { heldByHoldId: string | null; queue: QueuedFrame[] }

type ActiveHold = {
  id: string
  filter: Omit<FuzzHoldFilter, 'timeoutMs' | 'reachTimeoutMs'>
  boundGeneration: number | null
  timeoutMs: number
  matchedCount: number
  matchedFrameType: string | null
  heldAtMs: number | null
  timer: ReturnType<typeof setTimeout> | null
  reachTimer: ReturnType<typeof setTimeout> | null
  released: boolean
  reachedResolver: (match: FuzzHeldMatch) => void
  reachedRejecter: (error: Error) => void
  reachedSettled: boolean
}

type ManagedWsConnection = {
  path: '/ws'
  generation: number
  client: WebSocket
  upstream: WebSocket
  serverToClient: DirectionState
  clientToServer: DirectionState
  closed: boolean
  expectedClose: boolean
}

export async function startFuzzProxy(options: FuzzProxyOptions) {
  const target = new URL(options.targetUrl)
  if (!isLoopbackHost(target.hostname)) {
    throw new Error(`Fuzz proxy target must be loopback, received: ${target.hostname}`)
  }
  const distRealPath = options.distDir ? await realpath(options.distDir) : null
  const maxQueue = options.maxQueuePerDirection ?? 256
  const defaultHoldTimeoutMs = options.defaultHoldTimeoutMs ?? 15_000
  const defaultReachTimeoutMs = options.defaultReachTimeoutMs ?? 25_000

  let nextHoldSeq = 1
  let reconnectBlocked = false
  const expectedGenerationCloses = new Set<string>()
  const expectedUpgradeRejections = new Map<string, number>()

  const hardErrors: FuzzHardError[] = []
  const wsEvents: FuzzWsEvent[] = []
  const recentHoldOutcomes: FuzzHoldOutcome[] = []
  const rejectedUpgrades: Array<{ atMs: number; path: string; status: number; expected: boolean }> = []
  const activeHolds: ActiveHold[] = []
  const wsGenerations: Record<string, number> = {}
  const framesByType: Record<string, number> = {}
  let totalFrames = 0
  let heldFrames = 0
  let droppedFrames = 0

  const wsConnections = new Set<ManagedWsConnection>()
  const tunnels = new Set<ManagedTunnel>()
  const tcpSockets = new Set<Duplex>()
  const wss = new WebSocketServer({ noServer: true, autoPong: false })

  function recordEvent(event: Omit<FuzzWsEvent, 'atMs'>) {
    wsEvents.push({
      atMs: Date.now(),
      ...event,
      detail: event.detail ? redactSensitiveText(redactUrlQuery(event.detail)) : undefined,
      reason: event.reason ? redactSensitiveText(event.reason) : undefined,
    })
    if (wsEvents.length > MAX_WS_EVENTS) wsEvents.splice(0, wsEvents.length - MAX_WS_EVENTS)
  }

  function recordHardError(error: Omit<FuzzHardError, 'atMs'>) {
    hardErrors.push({
      atMs: Date.now(),
      ...error,
      message: redactSensitiveText(redactUrlQuery(error.message)),
      path: error.path ? redactUrlQuery(error.path) : undefined,
    })
  }

  function addExpectedCloseScopes(scopes: ExpectedCloseScope | ExpectedCloseScope[]) {
    const list = Array.isArray(scopes) ? scopes : [scopes]
    for (const scope of list) {
      expectedGenerationCloses.add(`${scope.path ?? '*'}:${scope.generation}`)
    }
  }

  function consumeExpectedClose(path: string, generation: number): boolean {
    const exactKey = `${path}:${generation}`
    if (expectedGenerationCloses.delete(exactKey)) return true
    const anyPathKey = `*:${generation}`
    return expectedGenerationCloses.delete(anyPathKey)
  }

  function consumeExpectedUpgradeRejection(path: string, status: number): boolean {
    for (const key of [`${path}:${status}`, `*:${status}`]) {
      const remaining = expectedUpgradeRejections.get(key) ?? 0
      if (remaining > 0) {
        expectedUpgradeRejections.set(key, remaining - 1)
        return true
      }
    }
    return false
  }

  function recordUpgradeRejection(path: string, status: number) {
    const expected = consumeExpectedUpgradeRejection(path, status)
    rejectedUpgrades.push({ atMs: Date.now(), path, status, expected })
    recordEvent({ path, generation: wsGenerations[path] ?? 0, kind: 'upgrade_rejected', code: status, expected })
    if (!expected && status >= 400) {
      recordHardError({ source: 'ws', path, status, message: `Unexpected WS upgrade rejection (${status}) on ${path}` })
    }
  }

  function nextGeneration(path: string): number {
    const next = (wsGenerations[path] ?? 0) + 1
    wsGenerations[path] = next
    return next
  }

  function holdMatches(hold: ActiveHold, conn: ManagedWsConnection, direction: FuzzDirection, meta: ParsedFrameMeta, rawText: string) {
    const { filter } = hold
    if (hold.boundGeneration !== null && hold.boundGeneration !== conn.generation) return false
    if (filter.direction && filter.direction !== direction) return false
    if (filter.connectionGeneration !== undefined && filter.connectionGeneration !== conn.generation) return false
    if (filter.type && filter.type !== meta.frameType) return false
    if (filter.sessionId && filter.sessionId !== meta.sessionId) return false
    if (filter.turnId && filter.turnId !== meta.turnId) return false
    if (filter.matchText && !rawText.includes(filter.matchText)) return false
    return true
  }

  function sendImmediate(conn: ManagedWsConnection, direction: FuzzDirection, frame: QueuedFrame) {
    const dest = direction === 'server->client' ? conn.client : conn.upstream
    if (dest.readyState === WebSocket.OPEN) dest.send(frame.data, { binary: frame.isBinary })
  }

  function dispatchFrame(conn: ManagedWsConnection, direction: FuzzDirection, frame: QueuedFrame) {
    if (conn.closed) return
    const dirState = direction === 'server->client' ? conn.serverToClient : conn.clientToServer
    if (!frame.isBinary && frame.meta?.isAppHeartbeat) {
      sendImmediate(conn, direction, frame)
      return
    }
    if (dirState.heldByHoldId) {
      if (dirState.queue.length >= maxQueue) {
        dirState.queue.shift()
        droppedFrames += 1
        recordHardError({ source: 'ws', path: conn.path, message: `Held frame queue overflow (${maxQueue}) on ${direction}` })
      }
      dirState.queue.push(frame)
      heldFrames += 1
      const active = activeHolds.find((entry) => entry.id === dirState.heldByHoldId)
      if (active) active.matchedCount += 1
      return
    }
    if (!frame.isBinary && frame.meta && frame.rawText !== undefined) {
      for (const hold of activeHolds) {
        if (hold.released || !holdMatches(hold, conn, direction, frame.meta, frame.rawText)) continue
        hold.boundGeneration = conn.generation
        dirState.heldByHoldId = hold.id
        dirState.queue.push(frame)
        heldFrames += 1
        hold.matchedCount += 1
        hold.matchedFrameType ??= frame.meta.frameType
        if (hold.reachTimer) {
          clearTimeout(hold.reachTimer)
          hold.reachTimer = null
        }
        if (hold.heldAtMs === null) {
          hold.heldAtMs = Date.now()
          hold.timer = setTimeout(() => finalizeHold(hold.id, 'timeout'), hold.timeoutMs)
          hold.timer.unref()
        }
        recordEvent({
          path: conn.path,
          generation: conn.generation,
          kind: 'hold_matched',
          direction,
          frameType: frame.meta.frameType ?? undefined,
          sessionId: frame.meta.sessionId,
          turnId: frame.meta.turnId,
          detail: hold.id,
        })
        if (!hold.reachedSettled) {
          hold.reachedSettled = true
          hold.reachedResolver({
            holdId: hold.id,
            matched: true,
            generation: conn.generation,
            direction,
            frameType: frame.meta.frameType,
            sessionId: frame.meta.sessionId,
            turnId: frame.meta.turnId,
          })
        }
        return
      }
    }
    sendImmediate(conn, direction, frame)
  }

  function drainDirection(conn: ManagedWsConnection, direction: FuzzDirection, releasedHoldId: string) {
    const dirState = direction === 'server->client' ? conn.serverToClient : conn.clientToServer
    if (dirState.heldByHoldId !== releasedHoldId) return
    dirState.heldByHoldId = null
    for (const frame of dirState.queue.splice(0, dirState.queue.length)) {
      dispatchFrame(conn, direction, frame)
    }
  }

  function clearHoldTimers(hold: ActiveHold) {
    if (hold.timer) {
      clearTimeout(hold.timer)
      hold.timer = null
    }
    if (hold.reachTimer) {
      clearTimeout(hold.reachTimer)
      hold.reachTimer = null
    }
  }

  function finalizeHold(holdId: string, reason: FuzzHoldReleaseReason, targetGeneration?: number): FuzzHoldOutcome | null {
    const index = activeHolds.findIndex((entry) => entry.id === holdId)
    if (index === -1) return null
    const hold = activeHolds[index]!
    if (hold.released) return null
    if (targetGeneration !== undefined && hold.boundGeneration !== null && hold.boundGeneration !== targetGeneration) {
      return null
    }
    hold.released = true
    clearHoldTimers(hold)
    activeHolds.splice(index, 1)
    const now = Date.now()
    const outcome: FuzzHoldOutcome = {
      holdId: hold.id,
      filter: hold.filter,
      matchedCount: hold.matchedCount,
      matchedFrameType: hold.matchedFrameType,
      releasedBy: reason,
      heldAtMs: hold.heldAtMs ?? now,
      releasedAtMs: now,
    }
    recentHoldOutcomes.push(outcome)
    if (recentHoldOutcomes.length > MAX_RECENT_OUTCOMES) recentHoldOutcomes.splice(0, recentHoldOutcomes.length - MAX_RECENT_OUTCOMES)
    recordEvent({
      path: '/ws',
      generation: hold.boundGeneration ?? wsGenerations['/ws'] ?? 0,
      kind: 'hold_released',
      frameType: hold.matchedFrameType ?? undefined,
      detail: `${hold.id}:${reason}`,
    })
    if (!hold.reachedSettled) {
      hold.reachedSettled = true
      hold.reachedResolver({
        holdId: hold.id,
        matched: false,
        generation: hold.boundGeneration ?? wsGenerations['/ws'] ?? 0,
        direction: hold.filter.direction ?? 'server->client',
        frameType: hold.matchedFrameType,
        releasedBy: reason,
      })
    }
    for (const conn of wsConnections) {
      if (reason !== 'closed') {
        drainDirection(conn, 'server->client', hold.id)
        drainDirection(conn, 'client->server', hold.id)
      } else if (targetGeneration === undefined || conn.generation === targetGeneration) {
        for (const state of [conn.serverToClient, conn.clientToServer]) {
          if (state.heldByHoldId === hold.id) {
            state.heldByHoldId = null
            state.queue.length = 0
          }
        }
      }
    }
    return outcome
  }

  function handleWsClose(conn: ManagedWsConnection, from: 'client' | 'upstream', code: number, reasonText: string) {
    if (conn.closed) return
    conn.closed = true
    wsConnections.delete(conn)
    const expected = conn.expectedClose || consumeExpectedClose(conn.path, conn.generation)
    recordEvent({
      path: conn.path,
      generation: conn.generation,
      kind: 'close',
      code,
      reason: reasonText || undefined,
      expected,
      detail: `from=${from}`,
    })
    if (!expected && (code === 1006 || code === 1011)) {
      recordHardError({
        source: 'ws',
        path: conn.path,
        code,
        message: `Unexpected WS close (${code}) from ${from}${reasonText ? ': ' + reasonText : ''}`,
      })
    }
    const heldIds = new Set<string>()
    if (conn.serverToClient.heldByHoldId) heldIds.add(conn.serverToClient.heldByHoldId)
    if (conn.clientToServer.heldByHoldId) heldIds.add(conn.clientToServer.heldByHoldId)
    for (const id of heldIds) finalizeHold(id, 'closed', conn.generation)
    closeSocketSafely(from === 'client' ? conn.upstream : conn.client, code, reasonText)
  }

  function proxyHttpRequest(incoming: IncomingMessage, response: ServerResponse, pathname: string) {
    if (reconnectBlocked && pathname === '/api/ws-ticket') {
      recordEvent({ path: pathname, generation: wsGenerations['/ws'] ?? 0, kind: 'reconnect_blocked', detail: 'HTTP 503 on /api/ws-ticket' })
      response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ error: 'reconnect_blocked' }))
      return
    }
    forwardHttpRequest({
      target,
      incoming,
      response,
      onHttpError: (status) => recordHardError({ source: 'http', path: pathname, status, message: `Upstream HTTP ${status} on ${pathname}` }),
      onProxyError: (message) => recordHardError({ source: 'proxy', path: pathname, message }),
    })
  }

  function handleControlledWsUpgrade(incoming: IncomingMessage, socket: Duplex, head: Buffer) {
    if (reconnectBlocked) {
      recordEvent({ path: '/ws', generation: wsGenerations['/ws'] ?? 0, kind: 'reconnect_blocked', detail: 'WS 503' })
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
      return
    }
    const upstreamProtocol = target.protocol === 'https:' ? 'wss:' : 'ws:'
    const upstreamUrl = `${upstreamProtocol}//${target.host}${incoming.url ?? '/ws'}`
    const headers: Record<string, string> = {}
    for (const name of ['origin', 'cookie', 'authorization', 'user-agent', 'accept-language'] as const) {
      const val = incoming.headers[name]
      if (typeof val === 'string') headers[name] = val
    }
    const rawProtocols = incoming.headers['sec-websocket-protocol']
    const protocols = typeof rawProtocols === 'string'
      ? rawProtocols.split(',').map((item) => item.trim()).filter(Boolean)
      : undefined

    let settled = false
    const wsOpts = { headers, autoPong: false }
    const upstream = protocols?.length ? new WebSocket(upstreamUrl, protocols, wsOpts) : new WebSocket(upstreamUrl, wsOpts)
    const onClientAbort = () => {
      if (!settled) {
        settled = true
        upstream.terminate()
      }
    }
    socket.once('close', onClientAbort)

    upstream.once('unexpected-response', (_req, reply) => {
      if (settled) return
      settled = true
      socket.off('close', onClientAbort)
      reply.resume()
      const status = reply.statusCode ?? 502
      recordUpgradeRejection('/ws', status)
      socket.end(`HTTP/1.1 ${status} ${reply.statusMessage ?? 'Bad Gateway'}\r\nConnection: close\r\n\r\n`)
    })
    upstream.once('error', (error) => {
      if (settled) return
      settled = true
      socket.off('close', onClientAbort)
      recordHardError({ source: 'ws', path: '/ws', message: `Upstream WS connect error: ${error.message}` })
      socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
    })
    upstream.once('open', () => {
      if (settled) {
        upstream.terminate()
        return
      }
      settled = true
      socket.off('close', onClientAbort)
      const generation = nextGeneration('/ws')
      wss.handleUpgrade(incoming, socket, head, (client) => {
        const conn: ManagedWsConnection = {
          path: '/ws',
          generation,
          client,
          upstream,
          serverToClient: { heldByHoldId: null, queue: [] },
          clientToServer: { heldByHoldId: null, queue: [] },
          closed: false,
          expectedClose: false,
        }
        wsConnections.add(conn)
        recordEvent({ path: '/ws', generation, kind: 'open', detail: redactUrlQuery(incoming.url ?? '/ws') })

        client.on('ping', (data) => { if (upstream.readyState === WebSocket.OPEN) upstream.ping(data) })
        client.on('pong', (data) => { if (upstream.readyState === WebSocket.OPEN) upstream.pong(data) })
        upstream.on('ping', (data) => { if (client.readyState === WebSocket.OPEN) client.ping(data) })
        upstream.on('pong', (data) => { if (client.readyState === WebSocket.OPEN) client.pong(data) })

        const handleMessage = (direction: FuzzDirection, data: RawData, isBinary: boolean) => {
          totalFrames += 1
          if (isBinary) {
            framesByType['<binary>'] = (framesByType['<binary>'] ?? 0) + 1
            dispatchFrame(conn, direction, { data, isBinary: true })
            return
          }
          const rawText = rawDataToText(data)
          const meta = extractFrameMeta(rawText)
          const key = meta.frameType ?? '<text>'
          framesByType[key] = (framesByType[key] ?? 0) + 1
          if (!meta.isAppHeartbeat) {
            recordEvent({
              path: '/ws',
              generation,
              kind: 'frame',
              direction,
              frameType: meta.frameType ?? undefined,
              sessionId: meta.sessionId,
              turnId: meta.turnId,
            })
          }
          dispatchFrame(conn, direction, { data, isBinary: false, rawText, meta })
        }

        upstream.on('message', (data, isBinary) => handleMessage('server->client', data, isBinary))
        client.on('message', (data, isBinary) => handleMessage('client->server', data, isBinary))
        upstream.once('close', (code, reason) => handleWsClose(conn, 'upstream', code, reason.toString('utf8')))
        client.once('close', (code, reason) => handleWsClose(conn, 'client', code, reason.toString('utf8')))
        upstream.on('error', (error) => {
          recordEvent({ path: '/ws', generation, kind: 'error', detail: error.message })
          handleWsClose(conn, 'upstream', 1006, error.message)
        })
        client.on('error', (error) => {
          recordEvent({ path: '/ws', generation, kind: 'error', detail: error.message })
          handleWsClose(conn, 'client', 1006, error.message)
        })
      })
    })
  }

  const server = createServer((incoming, response) => {
    const rawPathname = (incoming.url ?? '/').split('?', 1)[0] ?? '/'
    const customHttp = options.onCustomHttp
    if (customHttp && rawPathname.startsWith('/__fuzz/')) {
      void Promise.resolve().then(() => customHttp(incoming, response, rawPathname)).then((handled) => {
        if (!handled && !response.headersSent) response.writeHead(404).end()
      }).catch(() => {
        if (!response.headersSent) response.writeHead(500).end()
      })
      return
    }
    if (!distRealPath || GATEWAY_HTTP_PATHS.has(rawPathname) || rawPathname.startsWith('/api/')) {
      proxyHttpRequest(incoming, response, rawPathname)
      return
    }
    void serveConfinedStatic(distRealPath, rawPathname, response, options.transformHtml).catch(() => {
      if (!response.headersSent) response.writeHead(500).end()
    })
  })

  server.on('connection', (socket) => {
    tcpSockets.add(socket)
    socket.once('close', () => tcpSockets.delete(socket))
  })

  server.on('upgrade', (incoming, socket, head) => {
    socket.on('error', () => socket.destroy())
    const pathname = (incoming.url ?? '/').split('?', 1)[0] ?? '/'
    if (pathname === '/ws') {
      handleControlledWsUpgrade(incoming, socket, head)
      return
    }
    if (BINARY_WS_PATHS.has(pathname)) {
      forwardBinaryWsTunnel({
        target,
        pathname,
        allocateGeneration: () => nextGeneration(pathname),
        incoming,
        socket,
        head,
        tunnels,
        onOpen: (generation, detail) => recordEvent({ path: pathname, generation, kind: 'open', detail }),
        onClose: (generation, expected) => recordEvent({ path: pathname, generation, kind: 'close', expected }),
        onUpgradeRejected: (status) => recordUpgradeRejection(pathname, status),
        onError: (message) => recordHardError({ source: 'ws', path: pathname, message }),
        consumeExpected: (generation) => consumeExpectedClose(pathname, generation),
      })
      return
    }
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
  })

  server.listen(options.port ?? 0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Fuzz proxy failed to bind loopback port')
  const url = `http://127.0.0.1:${address.port}`

  function hold(filter: FuzzHoldFilter = {}): FuzzHoldHandle {
    const id = `hold-${nextHoldSeq++}`
    const { timeoutMs = defaultHoldTimeoutMs, reachTimeoutMs = defaultReachTimeoutMs, ...cleanFilter } = filter
    const deferred = Promise.withResolvers<FuzzHeldMatch>()
    const entry: ActiveHold = {
      id,
      filter: cleanFilter,
      boundGeneration: cleanFilter.connectionGeneration ?? null,
      timeoutMs,
      matchedCount: 0,
      matchedFrameType: null,
      heldAtMs: null,
      timer: null,
      reachTimer: null,
      released: false,
      reachedResolver: deferred.resolve,
      reachedRejecter: deferred.reject,
      reachedSettled: false,
    }
    if (reachTimeoutMs > 0) {
      entry.reachTimer = setTimeout(() => {
        if (entry.released || entry.reachedSettled) return
        entry.released = true
        entry.reachedSettled = true
        clearHoldTimers(entry)
        const idx = activeHolds.indexOf(entry)
        if (idx !== -1) activeHolds.splice(idx, 1)
        recordEvent({ path: '/ws', generation: wsGenerations['/ws'] ?? 0, kind: 'hold_released', detail: `${entry.id}:reach_timeout` })
        entry.reachedRejecter(new Error(`Fuzz hold ${entry.id} timed out after ${reachTimeoutMs}ms waiting for filter ${JSON.stringify(cleanFilter)}`))
      }, reachTimeoutMs)
      entry.reachTimer.unref()
    }
    activeHolds.push(entry)
    return { id, reached: deferred.promise, release: () => finalizeHold(id, 'manual') }
  }

  function release(holdId?: string): FuzzHoldOutcome[] {
    if (holdId) {
      const outcome = finalizeHold(holdId, 'manual')
      return outcome ? [outcome] : []
    }
    return activeHolds.map((entry) => entry.id).flatMap((id) => {
      const outcome = finalizeHold(id, 'manual')
      return outcome ? [outcome] : []
    })
  }

  function disconnect(filter: FuzzDisconnectFilter = {}): number {
    const code = filter.code ?? 1012
    const reason = filter.reason ?? 'fuzz-disconnect'
    const expected = filter.expected ?? true
    let count = 0
    for (const conn of Array.from(wsConnections)) {
      if ((filter.path && filter.path !== conn.path) || (filter.generation !== undefined && filter.generation !== conn.generation)) continue
      conn.expectedClose = expected
      count += 1
      closeSocketSafely(conn.client, code, reason)
      closeSocketSafely(conn.upstream, code, reason)
    }
    for (const tunnel of Array.from(tunnels)) {
      if ((filter.path && filter.path !== tunnel.path) || (filter.generation !== undefined && filter.generation !== tunnel.generation)) continue
      tunnel.expectedClose = expected
      count += 1
      tunnel.clientSocket.destroy()
      tunnel.upstreamSocket.destroy()
    }
    return count
  }

  function activeConnections(): Array<{ path: string; generation: number }> {
    return [
      ...Array.from(wsConnections, ({ path, generation }) => ({ path, generation })),
      ...Array.from(tunnels, ({ path, generation }) => ({ path, generation })),
    ]
  }

  function step(): FuzzProxySnapshot {
    return redactSensitiveObject({
      hardErrors: [...hardErrors],
      activeHolds: activeHolds.map(({ id, filter, matchedCount, matchedFrameType, heldAtMs }) => ({
        id, filter, matchedCount, matchedFrameType, heldAtMs,
      })),
      recentHoldOutcomes: [...recentHoldOutcomes],
      streamSummary: { totalFrames, heldFrames, droppedFrames, framesByType: { ...framesByType } },
      wsGenerations: { ...wsGenerations },
      rejectedUpgrades: [...rejectedUpgrades],
      wsEvents: [...wsEvents],
    })
  }

  function exportTrace(
    actions: FuzzTraceAction[],
    meta?: Record<string, unknown>,
    extra?: { seed?: number; scenario?: string; events?: FuzzTraceEvent[]; hardErrors?: FuzzHardError[] },
  ): FuzzTraceArtifact {
    return redactSensitiveObject({
      version: 1,
      createdAt: new Date().toISOString(),
      seed: extra?.seed ?? 0,
      scenario: extra?.scenario,
      proxyOrigin: url,
      meta,
      actions,
      events: extra?.events ?? [],
      hardErrors: [...hardErrors, ...(extra?.hardErrors ?? [])],
      holdOutcomes: [...recentHoldOutcomes],
      wsGenerations: { ...wsGenerations },
    })
  }

  async function close() {
    for (const id of activeHolds.map((entry) => entry.id)) finalizeHold(id, 'closed')
    for (const conn of Array.from(wsConnections)) {
      conn.expectedClose = true
      conn.client.terminate()
      conn.upstream.terminate()
    }
    wsConnections.clear()
    for (const tunnel of Array.from(tunnels)) {
      tunnel.expectedClose = true
      tunnel.clientSocket.destroy()
      tunnel.upstreamSocket.destroy()
    }
    tunnels.clear()
    wss.close()
    const closed = once(server, 'close')
    server.close()
    for (const socket of tcpSockets) socket.destroy()
    await closed
  }

  return {
    url,
    port: address.port,
    hold,
    release,
    disconnect,
    activeConnections,
    blockReconnect: (enabled: boolean) => { reconnectBlocked = enabled },
    markExpectedDisconnect: (scopes: ExpectedCloseScope | ExpectedCloseScope[]) => addExpectedCloseScopes(scopes),
    markExpectedRevocation: (scopes: ExpectedCloseScope | ExpectedCloseScope[]) => addExpectedCloseScopes(scopes),
    markExpectedUpgradeRejection: (status: number, path = '*', count = 1) => {
      const key = `${path}:${status}`
      expectedUpgradeRejections.set(key, (expectedUpgradeRejections.get(key) ?? 0) + count)
    },
    step,
    exportTrace,
    close,
  }
}

export type FuzzProxyHandle = Awaited<ReturnType<typeof startFuzzProxy>>
