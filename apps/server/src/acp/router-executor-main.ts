import { generationStorage } from '../db/agy-usage-counts.ts'
import { acceptUsageProtocol } from './executor-usage-wire.ts'
import { serveExecutorUsage } from './executor-usage-supervisor.ts'
import { realpathSync } from 'node:fs'
import { createServer } from 'node:net'
import type { Socket } from 'node:net'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { launchAcpProcess } from './process-launcher.ts'
import { agyCliDir, copyRouterToken, privateToken, routerTokenName, vpsRouterCredentials } from './router-credentials.ts'
import { readRouterAgentProfile, readRouterPromptBody, routerHooksConfig, routerProxyUrl } from './router-profile.ts'
import { assertVpsRouterProcess, readRouterHandshake, vpsRouterAgent, vpsRouterGate, vpsRouterIdentity } from './router-vps.ts'
import { assertRouterCwd, defaultRouterCoordPort, routerArgs, scopedRouterInput, vpsRouterCwd } from './scoped-router.ts'

const executable = process.env.HACHIMI_AGY
const port = Number(process.env.HACHIMI_ROUTER_COORD_PORT ?? defaultRouterCoordPort)
if (!executable || Number(process.env.LISTEN_PID) !== process.pid || process.env.LISTEN_FDS !== '1' || process.cwd() !== vpsRouterCwd) {
  throw new Error('Router requires the dedicated systemd socket')
}
const identity = vpsRouterIdentity(executable, port)
assertVpsRouterProcess(identity.uid)
const runtime = '/run/hachimi-router'
const credential = join(vpsRouterCredentials, routerTokenName)
let active: Socket | undefined

async function serve(socket: Socket, binary: string) {
  const lifetime = new AbortController()
  const disconnect = () => lifetime.abort()
  socket.once('end', disconnect).once('close', disconnect).once('error', disconnect)
  if (vpsRouterIdentity(binary, port).fingerprint !== identity.fingerprint) {
    throw new Error('router_vps_boundary_changed')
  }
  socket.write(identity.fingerprint + '\n')
  const key = await readRouterHandshake(socket, AbortSignal.any([lifetime.signal, AbortSignal.timeout(2000)]))
  if (active) throw new Error('router_vps_busy')
  active = socket
  let home: string | undefined
  try {
    const usage = await acceptUsageProtocol(socket)
    privateToken(credential, 0o027)
    assertRouterCwd(vpsRouterCwd)
    home = await mkdtemp(join(runtime, 'router-home-'))
    const cli = agyCliDir(home)
    const agents = join(home, '.gemini/config/agents')
    await Promise.all([mkdir(cli, { recursive: true, mode: 0o700 }), mkdir(agents, { recursive: true, mode: 0o700 })])
    await Promise.all([
      copyRouterToken(credential, join(cli, routerTokenName), 0o400, 0o027),
      writeFile(join(cli, 'settings.json'), '{}\n', { flag: 'wx', mode: 0o400 }),
      writeFile(join(home, '.gemini/config/hooks.json'), routerHooksConfig(realpathSync(process.execPath), vpsRouterGate), { flag: 'wx', mode: 0o400 }),
      writeFile(join(agents, 'hachimi-router.md'), readRouterAgentProfile(vpsRouterAgent), { flag: 'wx', mode: 0o400 }),
    ])
    lifetime.signal.throwIfAborted()
    const storage = usage ? generationStorage(home) : undefined
    const child = launchAcpProcess({ executable: binary, cwd: vpsRouterCwd, args: routerArgs, home, routerProxy: routerProxyUrl(port, key) }, true)
    const input = scopedRouterInput(vpsRouterCwd, port, undefined, readRouterPromptBody(vpsRouterAgent), 'both')
    const disconnected = new Promise<void>((resolve) => {
      if (lifetime.signal.aborted) resolve()
      else lifetime.signal.addEventListener('abort', () => resolve(), { once: true })
    })
    if (usage) {
      await serveExecutorUsage(socket, child, input, storage, disconnected)
      return
    }
    input.on('error', disconnect)
    child.stdin.on('error', disconnect)
    socket.pipe(input).pipe(child.stdin)
    child.stdout.pipe(socket, { end: false })
    try {
      await Promise.race([child.closed, disconnected])
    } finally {
      socket.unpipe(input)
      input.destroy()
      child.stdout.unpipe(socket)
      await child.stop()
    }
  } finally {
    try { if (home) await rm(home, { recursive: true, force: true }) }
    finally { active = undefined }
  }
}

const sockets = new Set<Socket>()
const server = createServer({ allowHalfOpen: true }, (socket) => {
  sockets.add(socket)
  void serve(socket, executable).catch(() => undefined).finally(() => {
    sockets.delete(socket)
    socket.destroy()
  })
})
const monitor = setInterval(() => {
  if (!active) return
  try {
    if (vpsRouterIdentity(executable, port).fingerprint === identity.fingerprint) return
  } catch {}
  active.destroy()
}, 1000).unref()

function close() {
  clearInterval(monitor)
  server.close()
  for (const socket of sockets) socket.destroy()
}
process.once('SIGINT', close)
process.once('SIGTERM', close)
server.listen({ fd: 3 })
