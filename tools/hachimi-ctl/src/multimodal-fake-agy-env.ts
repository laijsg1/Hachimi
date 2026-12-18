import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createNetServer, type Socket } from 'node:net'
import { extname, isAbsolute, join, relative, resolve } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import {
  connectComposioAccount,
  emitComposioEvent,
  provisionTempVaultKeys,
  startComposioFuzzMock,
  withAmbientActiveHours,
} from './composio-fuzz-mock.ts'
import { startFuzzProxy } from './fuzz-proxy.ts'
import { writeTraceArtifact } from './fuzz-trace.ts'
import { createIsolation, startIsolatedServer } from './isolated-process.ts'
import type { FuzzControlChannel, FuzzHoldOptions, FuzzTimelineEvent } from './multimodal-types.ts'
import {
  allocateFreePort,
  buildFuzzScenario,
  issueOpsPairing,
  writeScenarioAtomically,
} from './ui-fuzz-sandbox.ts'

export const STATIC_ASSET_EXTENSIONS: ReadonlySet<string> = new Set([
  '.html', '.js', '.mjs', '.css', '.svg', '.png', '.jpg', '.jpeg', '.webp',
  '.woff', '.woff2', '.ttf', '.otf', '.ico', '.json', '.webmanifest', '.txt', '.map', '.wasm',
])

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
}

export type StaticDistValidationResult = {
  readonly realRoot: string
  readonly fileCount: number
  readonly totalBytes: number
}

export async function validateStaticDistDir(
  distDir: string,
  options?: { readonly maxFiles?: number; readonly maxTotalBytes?: number },
): Promise<StaticDistValidationResult> {
  const maxFiles = options?.maxFiles ?? 2_000
  const maxTotalBytes = options?.maxTotalBytes ?? 150 * 1024 * 1024
  const realRoot = await realpath(distDir)
  let fileCount = 0
  let totalBytes = 0
  let hasIndexHtml = false

  async function walk(currentDir: string): Promise<void> {
    const entries = await readdir(currentDir)
    for (const name of entries) {
      const fullPath = join(currentDir, name)
      const info = await lstat(fullPath)
      if (info.isSymbolicLink()) {
        throw new Error(`Static dist validation failed: symlink not allowed (${relative(realRoot, fullPath)})`)
      }
      if (info.isDirectory()) {
        await walk(fullPath)
        continue
      }
      if (!info.isFile()) {
        throw new Error(`Static dist validation failed: non-regular file not allowed (${relative(realRoot, fullPath)})`)
      }
      const ext = extname(name).toLowerCase()
      if (!STATIC_ASSET_EXTENSIONS.has(ext)) {
        throw new Error(`Static dist validation failed: disallowed asset extension "${ext}" (${relative(realRoot, fullPath)})`)
      }
      fileCount += 1
      totalBytes += info.size
      if (fileCount > maxFiles) {
        throw new Error(`Static dist validation failed: file count exceeds limit (${maxFiles})`)
      }
      if (totalBytes > maxTotalBytes) {
        throw new Error(`Static dist validation failed: total byte size exceeds limit (${maxTotalBytes})`)
      }
      if (relative(realRoot, fullPath) === 'index.html') {
        hasIndexHtml = true
      }
    }
  }

  await walk(realRoot)
  if (!hasIndexHtml) {
    throw new Error('Static dist validation failed: missing index.html')
  }

  return { realRoot, fileCount, totalBytes }
}

export function isPathStrictlyInsideRoot(realRoot: string, realTarget: string): boolean {
  const rel = relative(realRoot, realTarget)
  return rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel)
}

const API_PROXY_PREFIXES = ['/api/', '/health', '/mcp-oauth/callback']

function shouldProxyHttpPath(pathname: string): boolean {
  return API_PROXY_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(prefix))
}

function proxyHttpRequest(targetOrigin: string, req: IncomingMessage, res: ServerResponse): void {
  const targetUrl = new URL(req.url ?? '/', targetOrigin)
  const upstream = httpRequest(
    targetUrl,
    {
      method: req.method,
      headers: {
        ...req.headers,
        host: targetUrl.host,
      },
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
      upstreamRes.pipe(res)
    },
  )
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502).end('Bad Gateway')
  })
  req.pipe(upstream)
}

export async function startSafeStaticDistServer(
  distDir: string,
  options?: { readonly proxyTargetUrl?: string; readonly port?: number },
): Promise<{
  readonly url: string
  readonly port: number
  readonly close: () => Promise<void>
}> {
  const { realRoot } = await validateStaticDistDir(distDir)
  const indexHtmlPath = join(realRoot, 'index.html')

  const server: Server = createServer(async (req, res) => {
    const rawPath = (req.url ?? '/').split('?')[0] ?? '/'
    if (options?.proxyTargetUrl && shouldProxyHttpPath(rawPath)) {
      proxyHttpRequest(options.proxyTargetUrl, req, res)
      return
    }

    let decoded: string
    try {
      decoded = decodeURIComponent(rawPath)
    } catch {
      res.writeHead(400).end('Bad Request')
      return
    }
    if (decoded.includes('\0')) {
      res.writeHead(400).end('Bad Request')
      return
    }

    const relativePath = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/u, '')
    const candidatePath = resolve(realRoot, relativePath)

    if (!isPathStrictlyInsideRoot(realRoot, candidatePath)) {
      res.writeHead(403).end('Forbidden')
      return
    }

    try {
      let realTarget = await realpath(candidatePath)
      if (!isPathStrictlyInsideRoot(realRoot, realTarget)) {
        res.writeHead(403).end('Forbidden')
        return
      }
      const info = await lstat(realTarget)
      if (info.isDirectory()) {
        realTarget = await realpath(join(realTarget, 'index.html'))
        if (!isPathStrictlyInsideRoot(realRoot, realTarget)) {
          res.writeHead(403).end('Forbidden')
          return
        }
      }
      const ext = extname(realTarget).toLowerCase()
      if (!STATIC_ASSET_EXTENSIONS.has(ext)) {
        res.writeHead(403).end('Forbidden')
        return
      }
      const body = await readFile(realTarget)
      res.writeHead(200, { 'content-type': MIME_TYPES[ext] ?? 'application/octet-stream' })
      res.end(body)
    } catch {
      try {
        const fallback = await readFile(indexHtmlPath)
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(fallback)
      } catch {
        res.writeHead(404).end('Not Found')
      }
    }
  })

  let wss: WebSocketServer | null = null
  if (options?.proxyTargetUrl) {
    const wsTargetBase = options.proxyTargetUrl.replace(/^http/u, 'ws')
    wss = new WebSocketServer({ noServer: true })
    server.on('upgrade', (req, socket, head) => {
      const reqUrl = req.url ?? '/'
      if (!reqUrl.startsWith('/ws')) {
        socket.destroy()
        return
      }
      wss?.handleUpgrade(req, socket, head, (clientWs) => {
        const upstreamWs = new WebSocket(`${wsTargetBase}${reqUrl}`)
        upstreamWs.on('message', (data, isBinary) => {
          if (clientWs.readyState === WebSocket.OPEN) clientWs.send(data, { binary: isBinary })
        })
        clientWs.on('message', (data, isBinary) => {
          if (upstreamWs.readyState === WebSocket.OPEN) upstreamWs.send(data, { binary: isBinary })
        })
        upstreamWs.on('close', () => clientWs.close())
        clientWs.on('close', () => upstreamWs.close())
        upstreamWs.on('error', () => clientWs.close())
        clientWs.on('error', () => upstreamWs.close())
      })
    })
  }

  server.listen(options?.port ?? 0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind static dist server')
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    close: async () => {
      if (wss) {
        for (const client of wss.clients) client.terminate()
        await new Promise<void>((resolveWss) => wss.close(() => resolveWss()))
      }
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    },
  }
}

async function startLoopbackRfbMock(): Promise<{
  readonly port: number
  readonly framesSent: () => number
  readonly close: () => Promise<void>
}> {
  let frames = 0
  const sockets = new Set<Socket>()
  const server = createNetServer((socket) => {
    sockets.add(socket)
    frames += 1
    socket.write('RFB 003.008\n')
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => sockets.delete(socket))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind RFB mock server')
  return {
    port: addr.port,
    framesSent: () => frames,
    close: async () => {
      for (const s of sockets) s.destroy()
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    },
  }
}

export type FakeAgyFuzzEnvironment = {
  readonly targetUrl: string
  readonly gatewayUrl: string
  readonly allowedOrigins: readonly string[]
  readonly extraSecrets: readonly string[]
  readonly fuzzControl: FuzzControlChannel
  readonly hooks: {
    readonly pairTestDevice: (operation: 'pair_second' | 'revoke_second') => Promise<{ readonly ok: boolean; readonly summary: string }>
    readonly injectComposioEvent: (eventKind: 'oauth_complete' | 'ambient_event' | 'approval_write') => Promise<{ readonly ok: boolean; readonly summary: string }>
  }
  readonly close: () => Promise<void>
}

export function createFuzzProxyControlChannel(
  proxy: Awaited<ReturnType<typeof startFuzzProxy>>,
): FuzzControlChannel {
  let seq = 0
  const events: FuzzTimelineEvent[] = []
  const record = (kind: FuzzTimelineEvent['kind'], detail: string) => {
    seq += 1
    events.push({ seq, timestampMs: Date.now(), kind, detail })
  }

  return {
    isNoop: false,
    capabilities: { wsInterception: true },
    async hold(options?: FuzzHoldOptions) {
      const direction = options?.direction === 'client-to-server'
        ? 'client->server'
        : options?.direction === 'server-to-client'
          ? 'server->client'
          : undefined
      const handle = proxy.hold({
        direction,
        type: options?.matchType,
        timeoutMs: options?.maxHoldMs ?? 15_000,
        reachTimeoutMs: options?.maxHoldMs ?? 15_000,
      })
      void handle.reached.catch(() => undefined)
      record('hold', `hold=${handle.id} dir=${direction ?? 'both'} match=${options?.matchType ?? '*'}`)
      return { holdId: handle.id, active: true }
    },
    async release(holdId?: string) {
      const outcomes = proxy.release(holdId)
      const primary = outcomes[0]
      const releasedCount = outcomes.reduce((acc, item) => acc + item.matchedCount, 0)
      const releasedBy = primary?.releasedBy === 'timeout'
        ? 'timeout'
        : primary?.releasedBy === 'closed'
          ? 'close'
          : 'manual'
      const resolvedId = primary?.holdId ?? holdId ?? 'none'
      record('release', `hold=${resolvedId} released=${releasedCount} by=${releasedBy}`)
      return { holdId: resolvedId, releasedCount, releasedBy }
    },
    async disconnect(reason?: string) {
      const count = proxy.disconnect({ reason: reason ?? 'multimodal-fuzz-disconnect', expected: true })
      record('disconnect', `count=${count} reason=${reason ?? 'multimodal-fuzz-disconnect'}`)
      return { disconnected: count > 0, count }
    },
    async blockReconnect(enabled: boolean) {
      proxy.blockReconnect(enabled)
      record('block_reconnect', `enabled=${enabled}`)
      return { blocked: enabled }
    },
    async step() {
      const snap = proxy.step()
      const bufferedCount = snap.activeHolds.reduce((acc, item) => acc + item.matchedCount, 0)
      record('step', `buffered=${bufferedCount} activeHolds=${snap.activeHolds.length}`)
      return { stepped: true, bufferedCount }
    },
    async exportTrace(outputPath?: string) {
      const artifact = proxy.exportTrace([], { source: 'multimodal-fuzz-agent' })
      if (outputPath) {
        await writeTraceArtifact(outputPath, artifact)
      }
      return {
        version: 1,
        events: [...events],
        exportedPath: outputPath,
      }
    },
  }
}

export async function startFakeAgyFuzzEnvironment(options: {
  readonly distDir: string
}): Promise<FakeAgyFuzzEnvironment> {
  await validateStaticDistDir(options.distDir)
  const isolation = await createIsolation()
  const scenarioPath = join(isolation.root, 'scenario.json')
  const dumpPath = join(isolation.root, 'fake-agy-dump.json')
  const wireLogPath = join(isolation.root, 'wire.log')

  const initial = buildFuzzScenario('rich-reply')
  await writeScenarioAtomically(scenarioPath, initial.scenario)

  const vaultKeysPath = await provisionTempVaultKeys(isolation.root)
  const composioMock = await startComposioFuzzMock()
  const rfbMock = await startLoopbackRfbMock()
  const [proxyPort, opsPort] = await Promise.all([allocateFreePort(), allocateFreePort()])
  const proxyOrigin = `http://127.0.0.1:${proxyPort}`
  const opsToken = randomBytes(24).toString('base64url')

  const serverIsolation = withAmbientActiveHours(isolation)
  const gateway = await startIsolatedServer(serverIsolation, 'http://127.0.0.1:9000', {
    routerEnabled: true,
    workerSlots: 2,
    localMode: true,
    vncPort: rfbMock.port,
    composioBrokerUrl: composioMock.brokerUrl,
    vaultKeysPath,
    ops: { port: opsPort, token: opsToken, publicOrigin: proxyOrigin },
    fakeAgy: { scenarioPath, dumpPath, gateDir: isolation.gateDir },
    fakeWireLog: wireLogPath,
  })

  const fuzzProxy = await startFuzzProxy({
    targetUrl: gateway.url,
    distDir: options.distDir,
    port: proxyPort,
  })
  const fuzzControl = createFuzzProxyControlChannel(fuzzProxy)

  const extraSecrets: string[] = [gateway.authToken, opsToken, composioMock.controlToken]
  let secondDeviceId: string | null = null

  const composioTarget = {
    gatewayUrl: gateway.url,
    authToken: gateway.authToken,
    composioBrokerUrl: composioMock.brokerUrl,
    composioControlUrl: composioMock.controlUrl,
    composioControlToken: composioMock.controlToken,
  }

  return {
    targetUrl: fuzzProxy.url,
    gatewayUrl: gateway.url,
    allowedOrigins: [fuzzProxy.url, gateway.url, composioMock.brokerUrl],
    extraSecrets,
    fuzzControl,
    hooks: {
      async pairTestDevice(operation) {
        if (operation === 'pair_second') {
          const paired = await issueOpsPairing(opsPort, opsToken, proxyOrigin, 'Fuzz Secondary Device', 'device')
          extraSecrets.push(paired.pairing)
          const devicesRes = await fetch(`${gateway.url}/api/devices`, {
            headers: { authorization: `Bearer ${gateway.authToken}` },
          })
          if (devicesRes.ok) {
            const payload = await devicesRes.json() as { devices?: { id?: string; label?: string }[] }
            const match = payload.devices?.find((d) => d.label === 'Fuzz Secondary Device')
            secondDeviceId = match?.id ?? null
          }
          return { ok: true, summary: 'Issued isolated pairing for secondary device without exposing raw bundle.' }
        }
        if (!secondDeviceId) {
          return { ok: false, summary: 'No paired secondary device ID available to revoke.' }
        }
        const revokeRes = await fetch(`${gateway.url}/api/devices/${encodeURIComponent(secondDeviceId)}/revoke`, {
          method: 'POST',
          headers: { authorization: `Bearer ${gateway.authToken}` },
        })
        return {
          ok: revokeRes.ok,
          summary: revokeRes.ok
            ? 'Revoked secondary device cleanly.'
            : `Revoke failed with HTTP ${revokeRes.status}`,
        }
      },
      async injectComposioEvent(eventKind) {
        if (eventKind === 'oauth_complete') {
          await connectComposioAccount(composioTarget, { toolkit: 'gmail' })
          return { ok: true, summary: 'Completed mock Composio OAuth connection for gmail.' }
        }
        if (eventKind === 'ambient_event') {
          await emitComposioEvent(composioTarget, {
            toolkit: 'gmail',
            subject: 'Fuzz ambient verification message',
            from: 'ci-audit@example.test',
            snippet: 'Verifying ambient inbox event delivery',
          })
          return { ok: true, summary: 'Emitted mock Composio ambient event.' }
        }
        const writeScenario = buildFuzzScenario('composio-write')
        await writeScenarioAtomically(scenarioPath, writeScenario.scenario)
        return { ok: true, summary: 'Activated composio-write approval scenario on fake-agy.' }
      },
    },
    async close() {
      await fuzzProxy.close().catch(() => undefined)
      await gateway.stop('SIGTERM', 3_000).catch(() => undefined)
      await composioMock.close().catch(() => undefined)
      await rfbMock.close().catch(() => undefined)
      await isolation.cleanup().catch(() => undefined)
    },
  }
}
