import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { extname, join, resolve, sep } from 'node:path'
import type { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { ModelTierChannel } from '../../../../apps/server/src/acp/model-tier-channel.ts'
import { RouterAcpExecutor } from '../../../../apps/server/src/acp/router-acp-executor.ts'
import type { RouterBoundary } from '../../../../apps/server/src/acp/router-acp-executor.ts'
import { localRouterTransport } from '../../../../apps/server/src/acp/router-local-transport.ts'
import {
  prepareRouterCwd,
  routerAgentDefinition,
  routerGatePath,
  routerHooksConfig,
  zeroToolAgentProfile,
} from '../../../../apps/server/src/acp/router-profile.ts'
import { routerAgentName, routerLaunchArgs, zeroToolAgentName } from '../../../../apps/server/src/acp/scoped-router.ts'
import { createSessionCache, prepareSessionCacheRoot } from '../../../../apps/server/src/acp/session-cache-home.ts'
import { serveGateway } from '../../../../apps/server/src/http/gateway-server.ts'
import { createGateway, gatewayOptions } from '../../../../apps/server/src/services/gateway.ts'
import { createMemoryBudget } from '../../../../apps/server/src/services/memory-budget.ts'
import { createRouterCoordServer } from '../../../../apps/server/src/services/router-coord-server.ts'
import type { RouterModel } from '../../../../apps/server/src/services/router-channel.ts'
import { startComposioMock } from './server.ts'

const websocketPaths = new Set(['/ws', '/ws/vnc', '/api/voice/stream'])
const gatewayPaths = new Set(['/health', '/api', '/mcp-oauth/callback', ...websocketPaths])
const contentTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.json', 'application/json; charset=utf-8'],
])

async function copyAgyAuthFiles(sourceHome: string, destHome: string): Promise<void> {
  const srcCli = join(sourceHome, '.gemini', 'antigravity-cli')
  const dstCli = join(destHome, '.gemini', 'antigravity-cli')
  await mkdir(dstCli, { recursive: true, mode: 0o700 })
  for (const name of ['antigravity-oauth-token', 'installation_id', 'settings.json']) {
    const src = join(srcCli, name)
    if (existsSync(src)) {
      const dst = join(dstCli, name)
      await copyFile(src, dst)
      await chmod(dst, 0o600).catch(() => undefined)
    }
  }
}

async function startStaticProxy(gatewayUrl: string, webDistDir: string) {
  await readFile(resolve(webDistDir, 'index.html'))
  const target = new URL(gatewayUrl)
  const upstream = (incoming: IncomingMessage) => httpRequest({
    hostname: target.hostname,
    port: target.port,
    method: incoming.method,
    path: incoming.url,
    headers: incoming.headers,
    agent: false,
  })

  async function serveStatic(pathname: string, response: ServerResponse) {
    const filePath = resolve(webDistDir, '.' + decodeURIComponent(pathname))
    if (filePath !== webDistDir && !filePath.startsWith(webDistDir + sep)) {
      response.writeHead(404).end()
      return
    }
    const extension = extname(filePath)
    const targetFile = extension ? filePath : resolve(webDistDir, 'index.html')
    const bytes = await readFile(targetFile).catch(() => undefined)
    if (!bytes) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { 'content-type': contentTypes.get(extension || '.html') ?? 'application/octet-stream' }).end(bytes)
  }

  const server = createServer((incoming, response) => {
    const { pathname } = new URL(incoming.url ?? '/', 'http://127.0.0.1')
    if (gatewayPaths.has(pathname) || pathname.startsWith('/api/')) {
      const outbound = upstream(incoming)
      outbound.on('response', (reply) => {
        response.writeHead(reply.statusCode ?? 502, reply.headers)
        reply.on('error', () => response.destroy())
        reply.pipe(response)
      })
      outbound.on('error', () => {
        if (response.headersSent) response.destroy()
        else response.writeHead(502).end()
      })
      response.on('close', () => outbound.destroy())
      incoming.pipe(outbound)
      return
    }
    void serveStatic(pathname, response).catch(() => response.writeHead(500).end())
  })

  const sockets = new Set<Duplex>()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  server.on('upgrade', (incoming, socket, head) => {
    const { pathname } = new URL(incoming.url ?? '/', 'http://127.0.0.1')
    if (!websocketPaths.has(pathname)) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      return
    }
    const outbound = upstream(incoming)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => outbound.destroy())
    outbound.on('error', () => socket.destroy())
    outbound.on('response', (reply) => {
      reply.resume()
      socket.end(`HTTP/1.1 ${reply.statusCode} ${reply.statusMessage}\r\nConnection: close\r\n\r\n`)
    })
    outbound.on('upgrade', (reply, peer, upstreamHead) => {
      const headers = Object.entries(reply.headers).flatMap(([name, values]) =>
        [values].flat().map((value) => `${name}: ${value}`))
      socket.write(['HTTP/1.1 101 Switching Protocols', ...headers, '', ''].join('\r\n'))
      if (upstreamHead.length) socket.write(upstreamHead)
      if (head.length) peer.write(head)
      peer.on('error', () => socket.destroy())
      peer.once('close', () => socket.destroy())
      socket.once('close', () => peer.destroy())
      socket.pipe(peer).pipe(socket)
    })
    outbound.end()
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('proxy_listen_failed')
  return {
    url: `http://127.0.0.1:${address.port}`,
    async close() {
      const ended = once(server, 'close')
      for (const socket of sockets) socket.destroy()
      server.close()
      server.closeAllConnections()
      await ended
    },
  }
}

async function createIsolatedRealRouter(options: {
  executable: string
  routerDir: string
  sourceHome: string
}) {
  const cwd = await prepareRouterCwd(options.routerDir)
  const proxyKey = randomBytes(32).toString('hex')
  const coord = await createRouterCoordServer({ port: 0, proxyKey, localMode: true })
  const cache = createSessionCache(await prepareSessionCacheRoot(options.routerDir, 'router'))
  const gate = routerGatePath()
  const boundary: RouterBoundary = {
    cwd,
    port: coord.port,
    available: () => true,
    launch: localRouterTransport({
      cache,
      fake: false,
      register: () => {},
      unregister: () => {},
      async prepare(home, mode) {
        await copyAgyAuthFiles(options.sourceHome, home)
        const agents = join(home, '.gemini', 'config', 'agents')
        await mkdir(agents, { recursive: true, mode: 0o700 })
        await Promise.all([
          writeFile(join(agents, routerAgentName + '.md'), routerAgentDefinition(), { mode: 0o600 }),
          writeFile(join(agents, zeroToolAgentName + '.md'), zeroToolAgentProfile(), { mode: 0o600 }),
          writeFile(join(agents, '../hooks.json'), routerHooksConfig(process.execPath, gate), { mode: 0o600 }),
        ])
        return {
          executable: options.executable,
          args: [...routerLaunchArgs(mode, { mac: process.platform === 'darwin' })],
          cwd,
          home,
        }
      },
    }),
    async cleanup() {},
  }
  const budget = createMemoryBudget({ maxPhysicalWorkerSlots: 2 })
  let coordChannel!: ModelTierChannel
  const guardedCoord: typeof coord = {
    ...coord,
    issue(task, signal, live, tool, disconnected) {
      return coord.issue(task, signal, () => coordChannel.coordinating && live(), tool, disconnected)
    },
    openConnection(sessionId, disconnected) {
      const conn = coord.openConnection(sessionId, disconnected)
      return {
        server: conn.server,
        get live() { return conn.live },
        get lateCalls() { return conn.lateCalls },
        revoke: conn.revoke,
        attachTurn(task, signal, live, tool) {
          return conn.attachTurn(task, signal, () => coordChannel.coordinating && live(), tool)
        },
      }
    },
  }
  const coordExecutor = new RouterAcpExecutor(boundary, budget.reserveRouterResident, {
    coord: guardedCoord,
    idleMs: 15 * 60_000,
    onError: (err) => { process.stderr.write(`[chaos-router] ${String(err)}\n`) },
  })
  coordChannel = new ModelTierChannel(coordExecutor, budget.backgroundRouterAllowed)
  const model: RouterModel = ({ usage, userText, context, coordination, turnLease, signal, onDisconnected, continuation, locale, drain, text }) => {
    if (!coordination && !turnLease) return Promise.resolve('failed')
    return coordChannel.execute({
      mode: 'coord',
      usage,
      blocks: context ? [...context.blocks] : [{ type: 'text', text: userText }],
      coordination,
      turnLease,
      signal,
      onDisconnected,
      continuation,
      locale,
      drain,
      text,
    })
  }
  return {
    coord: guardedCoord,
    model,
    async close() {
      await Promise.allSettled([coordChannel.close(), coord.close()])
    },
  }
}

async function main() {
  const agyExecutable = process.env.HACHIMI_AGY?.trim() || '/usr/local/bin/agy'
  const sourceAgyHome = process.env.HACHIMI_CHAOS_SOURCE_AGY_HOME?.trim() || homedir()
  const webDistDir = process.env.HACHIMI_CHAOS_WEB_DIST?.trim()
    || fileURLToPath(new URL('../../../../apps/web/dist', import.meta.url))
  const syntheticGithubTools = Number(process.env.COMPOSIO_MOCK_SYNTHETIC_GITHUB_TOOLS ?? '60') || 60

  const root = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-chaos-stack-')))
  const dataDir = join(root, 'data')
  const workspace = join(root, 'workspace')
  const agyHome = join(root, 'agy-home')
  const routerDir = join(root, 'router')
  await Promise.all([
    mkdir(dataDir, { recursive: true, mode: 0o700 }),
    mkdir(workspace, { recursive: true, mode: 0o750 }),
    mkdir(agyHome, { recursive: true, mode: 0o700 }),
    mkdir(routerDir, { recursive: true, mode: 0o700 }),
  ])
  await copyAgyAuthFiles(sourceAgyHome, agyHome)

  const vaultKeysPath = join(dataDir, 'vault.keys.json')
  await writeFile(
    vaultKeysPath,
    JSON.stringify({ currentKeyId: 'chaos1', keys: { chaos1: randomBytes(32).toString('base64') } }),
    { mode: 0o600 },
  )

  const composioMock = await startComposioMock({ syntheticGithubTools })
  const authToken = `chaos-${randomBytes(16).toString('hex')}`
  const opsToken = `chaos-ops-${randomBytes(16).toString('hex')}`

  const isolatedRouter = await createIsolatedRealRouter({
    executable: agyExecutable,
    routerDir,
    sourceHome: agyHome,
  })

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: agyHome,
    HACHIMI_LOCAL_MODE: '1',
    HACHIMI_ISOLATED: '0',
    HACHIMI_PORT: '0',
    HACHIMI_BROKER_PORT: '0',
    HACHIMI_BIND_HOST: '127.0.0.1',
    HACHIMI_ALLOW_LAN: '0',
    HACHIMI_DATABASE: join(dataDir, 'hachimi.sqlite'),
    HACHIMI_DATA_DIR: dataDir,
    HACHIMI_VAULT_KEYS_PATH: vaultKeysPath,
    HACHIMI_WORKSPACE: workspace,
    HACHIMI_AUTH_TOKEN: authToken,
    HACHIMI_VAULT_OPS_TOKEN: opsToken,
    HACHIMI_AGY: agyExecutable,
    HACHIMI_AGY_HOME: agyHome,
    HACHIMI_WORKBENCH_ATTACHMENTS_VERIFIED: 'true',
    HACHIMI_MAX_WORKER_SLOTS: '2',
    HACHIMI_COMPOSIO_BROKER_URL: composioMock.brokerUrl,
    HACHIMI_HEARTBEAT_ENABLED: 'false',
    HACHIMI_DESKTOP_ENABLED: 'false',
  }

  const opts = gatewayOptions(env)
  const gateway = await createGateway({
    ...opts,
    localDesktop: false,
    routerModel: isolatedRouter.model,
    routerCoord: isolatedRouter.coord,
  })

  let capturedReady = ''
  const originalWrite = process.stdout.write.bind(process.stdout)
  let gatewayPort = 0
  process.stdout.write = ((chunk: string | Uint8Array) => {
    const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    capturedReady += text
    const trimmed = text.trim()
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as { port?: number }
        if (typeof parsed.port === 'number' && parsed.port > 0) gatewayPort = parsed.port
      } catch { /* ignore */ }
    }
    return true
  }) as typeof process.stdout.write

  const stopGateway = await serveGateway(gateway, 0)
  process.stdout.write = originalWrite
  if (!gatewayPort) {
    throw new Error(`failed_to_capture_gateway_port: ${capturedReady}`)
  }

  const gatewayUrl = `http://127.0.0.1:${gatewayPort}`
  const proxy = await startStaticProxy(gatewayUrl, webDistDir)

  const pairRes = await fetch(`${gatewayUrl}/api/pairing/create`, {
    method: 'POST',
    headers: { authorization: `Bearer ${authToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ url: proxy.url, role: 'owner' }),
  })
  if (!pairRes.ok) throw new Error(`pairing_create_failed_${pairRes.status}`)
  const pairBody = await pairRes.json() as { pairing: string }

  let closing = false
  const shutdown = async () => {
    if (closing) return
    closing = true
    await proxy.close().catch(() => undefined)
    stopGateway()
    await isolatedRouter.close().catch(() => undefined)
    await composioMock.close().catch(() => undefined)
    await rm(root, { recursive: true, force: true }).catch(() => undefined)
    process.exit(0)
  }
  process.once('SIGTERM', () => { void shutdown() })
  process.once('SIGINT', () => { void shutdown() })

  process.stdout.write(JSON.stringify({
    appUrl: proxy.url,
    gatewayUrl,
    authToken,
    pairingCode: pairBody.pairing,
    composioBrokerUrl: composioMock.brokerUrl,
    composioControlUrl: composioMock.controlUrl,
    rootDir: root,
  }) + '\n')
}

void main().catch((error: unknown) => {
  process.stderr.write(`[chaos-stack-fatal] ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exit(1)
})
