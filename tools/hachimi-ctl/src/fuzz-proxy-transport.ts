import { readFile, realpath } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, resolve, sep } from 'node:path'
import type { Duplex } from 'node:stream'
import { WebSocket } from 'ws'
import type { RawData } from 'ws'
import { redactUrlQuery } from './fuzz-trace.ts'
import type { FuzzDirection, FuzzHardError, FuzzHoldFilter, FuzzHoldOutcome, FuzzHoldReleaseReason, FuzzWsEvent } from './fuzz-trace.ts'

export type FuzzProxyOptions = {
  targetUrl: string
  distDir?: string
  port?: number
  maxQueuePerDirection?: number
  defaultHoldTimeoutMs?: number
  defaultReachTimeoutMs?: number
  onCustomHttp?: (incoming: IncomingMessage, response: ServerResponse, pathname: string) => boolean | Promise<boolean>
}

export type FuzzHeldMatch = {
  holdId: string
  matched: boolean
  generation: number
  direction: FuzzDirection
  frameType: string | null
  sessionId?: string
  turnId?: string
  releasedBy?: FuzzHoldReleaseReason
}

export type FuzzHoldHandle = {
  id: string
  reached: Promise<FuzzHeldMatch>
  release: () => FuzzHoldOutcome | null
}

export type FuzzDisconnectFilter = {
  path?: string
  generation?: number
  code?: number
  reason?: string
  expected?: boolean
}

export type ExpectedCloseScope = {
  path?: string
  generation: number
}

export type FuzzProxySnapshot = {
  hardErrors: FuzzHardError[]
  activeHolds: Array<{ id: string; filter: Omit<FuzzHoldFilter, 'timeoutMs' | 'reachTimeoutMs'>; matchedCount: number; matchedFrameType: string | null; heldAtMs: number | null }>
  recentHoldOutcomes: FuzzHoldOutcome[]
  streamSummary: { totalFrames: number; heldFrames: number; droppedFrames: number; framesByType: Record<string, number> }
  wsGenerations: Record<string, number>
  rejectedUpgrades: Array<{ atMs: number; path: string; status: number; expected: boolean }>
  wsEvents: FuzzWsEvent[]
}

export type ParsedFrameMeta = {
  frameType: string | null
  sessionId?: string
  turnId?: string
  isAppHeartbeat: boolean
}

export type ManagedTunnel = {
  path: string
  generation: number
  clientSocket: Duplex
  upstreamSocket: Duplex
  expectedClose: boolean
}

const CONTENT_TYPES = new Map<string, string>([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.json', 'application/json; charset=utf-8'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.ico', 'image/x-icon'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
  ['.otf', 'font/otf'],
  ['.webmanifest', 'application/manifest+json; charset=utf-8'],
  ['.wasm', 'application/wasm'],
  ['.map', 'application/json; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
])

export function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1' || lower === '[::1]'
}

export function rawDataToText(data: RawData): string {
  if (typeof data === 'string') return data
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data)).toString('utf8')
  return data.toString('utf8')
}

function pickString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function extractFrameMeta(rawText: string): ParsedFrameMeta {
  try {
    const parsed: unknown = JSON.parse(rawText)
    const obj = asRecord(parsed)
    if (!obj) return { frameType: null, isAppHeartbeat: false }
    const frameType = pickString(obj, 'type') ?? null
    const isAppHeartbeat = frameType === 'ping' || frameType === 'pong'
    const nestedMessage = asRecord(obj.message)
    const nestedThread = asRecord(obj.thread) ?? asRecord(obj.taskThread)
    const nestedTurn = asRecord(obj.turn)
    const nestedTask = asRecord(obj.task)
    const nestedSession = asRecord(obj.session)
    const nestedState = asRecord(obj.state)
    const nestedPermission = asRecord(obj.permission)
    const sessionId = pickString(obj, 'sessionId')
      ?? pickString(obj, 'activeSessionId')
      ?? (nestedTask ? pickString(nestedTask, 'sessionId') : undefined)
      ?? (nestedSession ? pickString(nestedSession, 'id') : undefined)
      ?? (nestedThread ? pickString(nestedThread, 'sessionId') : undefined)
      ?? (nestedMessage ? pickString(nestedMessage, 'sessionId') : undefined)
      ?? (nestedPermission ? pickString(nestedPermission, 'sessionId') : undefined)
      ?? (nestedTurn ? pickString(nestedTurn, 'sessionId') : undefined)
    const turnId = pickString(obj, 'turnId')
      ?? (nestedTask ? pickString(nestedTask, 'id') : undefined)
      ?? (nestedTurn ? pickString(nestedTurn, 'id') : undefined)
      ?? (nestedState ? pickString(nestedState, 'turnId') : undefined)
      ?? (nestedMessage ? pickString(nestedMessage, 'turnId') : undefined)
      ?? (nestedPermission ? pickString(nestedPermission, 'turnId') : undefined)
    return { frameType, sessionId, turnId, isAppHeartbeat }
  } catch {
    return { frameType: null, isAppHeartbeat: false }
  }
}

export function isValidSendCloseCode(code: number): boolean {
  return Number.isInteger(code) && code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 && code !== 1015
}

export function closeSocketSafely(socket: WebSocket, code?: number, reason?: string) {
  if (socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) return
  if (code !== undefined && isValidSendCloseCode(code)) {
    try {
      socket.close(code, reason)
      return
    } catch {
      socket.terminate()
      return
    }
  }
  socket.terminate()
}

function hasPathTraversal(rawPathname: string): boolean {
  if (rawPathname.includes('\0') || rawPathname.includes('\\')) return true
  for (const segment of rawPathname.split('/')) {
    if (segment === '..' || segment === '.') return true
    try {
      const decoded = decodeURIComponent(segment)
      if (decoded === '..' || decoded === '.' || decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) {
        return true
      }
    } catch {
      return true
    }
  }
  return false
}

export async function serveConfinedStatic(distRealPath: string | null, rawPathname: string, response: ServerResponse) {
  if (!distRealPath) {
    response.writeHead(404).end()
    return
  }
  if (hasPathTraversal(rawPathname)) {
    response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('Forbidden')
    return
  }
  let decodedPath: string
  try {
    decodedPath = decodeURIComponent(rawPathname)
  } catch {
    response.writeHead(400).end()
    return
  }
  const candidate = resolve(distRealPath, '.' + decodedPath)
  if (candidate !== distRealPath && !candidate.startsWith(distRealPath + sep)) {
    response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('Forbidden')
    return
  }
  const extension = extname(candidate)
  const targetPath = extension ? candidate : resolve(distRealPath, 'index.html')
  let resolvedFile: string
  try {
    resolvedFile = await realpath(targetPath)
  } catch {
    response.writeHead(404).end()
    return
  }
  if (resolvedFile !== distRealPath && !resolvedFile.startsWith(distRealPath + sep)) {
    response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('Forbidden')
    return
  }
  const bytes = await readFile(resolvedFile).catch(() => null)
  if (!bytes) {
    response.writeHead(404).end()
    return
  }
  response.writeHead(200, { 'content-type': CONTENT_TYPES.get((extension || '.html').toLowerCase()) ?? 'application/octet-stream' }).end(bytes)
}

export function forwardHttpRequest(params: {
  target: URL
  incoming: IncomingMessage
  response: ServerResponse
  onHttpError: (status: number) => void
  onProxyError: (message: string) => void
}) {
  const { target, incoming, response, onHttpError, onProxyError } = params
  let clientAborted = false
  const outbound = httpRequest({
    hostname: target.hostname,
    port: target.port,
    method: incoming.method,
    path: incoming.url,
    headers: incoming.headers,
    agent: false,
  })
  outbound.on('response', (reply) => {
    const status = reply.statusCode ?? 502
    if (status >= 500) onHttpError(status)
    response.writeHead(status, reply.headers)
    reply.on('error', () => response.destroy())
    reply.pipe(response)
  })
  outbound.on('error', (error) => {
    if (clientAborted) return
    onProxyError(`HTTP proxy error: ${error.message}`)
    if (response.headersSent) response.destroy()
    else response.writeHead(502).end()
  })
  response.on('close', () => {
    if (!response.writableEnded) {
      clientAborted = true
      outbound.destroy()
    }
  })
  incoming.pipe(outbound)
}

export function forwardBinaryWsTunnel(params: {
  target: URL
  pathname: string
  allocateGeneration: () => number
  incoming: IncomingMessage
  socket: Duplex
  head: Buffer
  tunnels: Set<ManagedTunnel>
  onOpen: (generation: number, detail: string) => void
  onClose: (generation: number, expected: boolean) => void
  onUpgradeRejected: (status: number) => void
  onError: (message: string) => void
  consumeExpected: (generation: number) => boolean
}) {
  const { target, pathname, allocateGeneration, incoming, socket, head, tunnels, onOpen, onClose, onUpgradeRejected, onError, consumeExpected } = params
  const outbound = httpRequest({
    hostname: target.hostname,
    port: target.port,
    method: incoming.method,
    path: incoming.url,
    headers: incoming.headers,
    agent: false,
  })
  socket.on('error', () => socket.destroy())
  socket.once('close', () => outbound.destroy())
  outbound.on('error', (error) => {
    onError(`Binary tunnel error: ${error.message}`)
    socket.destroy()
  })
  outbound.on('response', (reply) => {
    reply.resume()
    const status = reply.statusCode ?? 502
    const message = reply.statusMessage ?? 'Bad Gateway'
    onUpgradeRejected(status)
    socket.end(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`)
  })
  outbound.on('upgrade', (reply, peer, upstreamHead) => {
    const generation = allocateGeneration()
    const headers = Object.entries(reply.headers).flatMap(([name, values]) =>
      [values].flat().filter((value): value is string => value !== undefined).map((value) => `${name}: ${value}`))
    socket.write(['HTTP/1.1 101 Switching Protocols', ...headers, '', ''].join('\r\n'))
    if (upstreamHead.length) socket.write(upstreamHead)
    if (head.length) peer.write(head)

    const tunnel: ManagedTunnel = { path: pathname, generation, clientSocket: socket, upstreamSocket: peer, expectedClose: false }
    tunnels.add(tunnel)
    onOpen(generation, redactUrlQuery(incoming.url ?? pathname))

    let closed = false
    const closeTunnel = () => {
      if (closed) return
      closed = true
      tunnels.delete(tunnel)
      onClose(generation, tunnel.expectedClose || consumeExpected(generation))
      socket.destroy()
      peer.destroy()
    }
    peer.on('error', closeTunnel)
    peer.once('close', closeTunnel)
    socket.once('close', closeTunnel)
    socket.pipe(peer).pipe(socket)
  })
  outbound.end()
}
