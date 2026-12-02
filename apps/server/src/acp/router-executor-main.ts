import { createHmac, randomBytes } from 'node:crypto'
import { createSessionCache } from './session-cache-home.ts'
import { acceptRouterPreface, readRouterPreface } from './router-cache-preface.ts'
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
import { routerFileDigest, readRouterAgentProfile, readRouterPromptBody, routerHooksConfig, routerProxyUrl, zeroToolAgentProfile } from './router-profile.ts'
import { assertVpsRouterProcess, readRouterHandshake, vpsRouterAgent, vpsRouterGate, vpsRouterIdentity } from './router-vps.ts'
import { assertRouterCwd, defaultRouterCoordPort, routerLaunchArgs, scopedRouterInput, vpsRouterCwd, zeroToolAgentName } from './scoped-router.ts'

const executable = process.env.HACHIMI_AGY
const port = Number(process.env.HACHIMI_ROUTER_COORD_PORT ?? defaultRouterCoordPort)
if (!executable || Number(process.env.LISTEN_PID) !== process.pid || process.env.LISTEN_FDS !== '1' || process.cwd() !== vpsRouterCwd) {
  throw new Error('Router requires the dedicated systemd socket')
}
const identity = vpsRouterIdentity(executable, port)
assertVpsRouterProcess(identity.uid)
const runtime = '/run/hachimi-router'
const credential = join(vpsRouterCredentials, routerTokenName)
const cache = createSessionCache(join(runtime, 'session-cache'), runtime)
await cache.purge()
let active: Socket | undefined
let activeCredential: string | undefined
const credentialKey = randomBytes(32)
const credentialDigest = () => createHmac('sha256', credentialKey).update(routerFileDigest(credential)).digest('hex')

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
    const request = await readRouterPreface(socket, AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)]))
    if (request.mode === 'purge') {
      await cache.purge(request.homeScope)
      active = undefined
      acceptRouterPreface(socket)
      return
    }
    const activation = request.mode === 'coord' ? request.activation : undefined
    const mount = request.mode === 'coord' ? request.mount : undefined
    if (mount && mount.url !== 'http://127.0.0.1:' + port + '/mcp') throw new Error('router_mount_invalid')
    if (activation && (activation.cwd !== vpsRouterCwd || activation.credential !== 'remote-managed'
      || activation.mount.headers[0].value !== mount?.headers[0].value)) throw new Error('router_activation_invalid')
    privateToken(credential, 0o027)
    assertRouterCwd(vpsRouterCwd)
    const credentialVersion = credentialDigest()
    const session = activation && await cache.activate({ ...activation, credential: credentialVersion }, false)
    home = session ? session.home : await mkdtemp(join(runtime, 'router-home-'))
    try {
      acceptRouterPreface(socket)
      if (!await acceptUsageProtocol(socket)) throw new Error('router_usage_transport_required')
      const cli = agyCliDir(home)
      const agents = join(home, '.gemini/config/agents')
      await Promise.all([mkdir(cli, { recursive: true, mode: 0o700 }), mkdir(agents, { recursive: true, mode: 0o700 })])
      await Promise.all([
        copyRouterToken(credential, join(cli, routerTokenName), 0o400, 0o027),
        writeFile(join(cli, 'settings.json'), '{}\n', { flag: 'wx', mode: 0o400 }),
        writeFile(join(home, '.gemini/config/hooks.json'), routerHooksConfig(realpathSync(process.execPath), vpsRouterGate), { flag: 'wx', mode: 0o400 }),
        writeFile(join(agents, 'hachimi-router.md'), readRouterAgentProfile(vpsRouterAgent), { flag: 'wx', mode: 0o400 }),
        writeFile(join(agents, zeroToolAgentName + '.md'), zeroToolAgentProfile(), { flag: 'wx', mode: 0o400 }),
      ])
      lifetime.signal.throwIfAborted()
      if (credentialDigest() !== credentialVersion) throw new Error('router_credential_changed')
      activeCredential = credentialVersion
      const storage = generationStorage(home)
      let opened: string | undefined
      const input = scopedRouterInput(vpsRouterCwd, port, undefined, readRouterPromptBody(vpsRouterAgent),
        request.mode, activation, mount, () => opened)
      const child = launchAcpProcess({ executable: binary, cwd: vpsRouterCwd, args: routerLaunchArgs(request.mode), home, routerProxy: routerProxyUrl(port, key) }, true)
      const disconnected = new Promise<void>((resolve) => {
        if (lifetime.signal.aborted) resolve()
        else lifetime.signal.addEventListener('abort', () => resolve(), { once: true })
      })
      let finished = false
      try {
        await serveExecutorUsage(socket, child, input, storage, disconnected, session && (async (id) => {
          let retain = false
          try { retain = Boolean(id) && credentialDigest() === credentialVersion }
          catch { /* An inaccessible credential cannot keep an activated library. */ }
          try { return await session.finish(retain ? id : undefined) }
          finally { finished = true }
        }), (id) => { opened = id })
      } finally {
        if (finished) home = undefined
      }
    } finally {
      if (session && home) {
        await session.finish()
        home = undefined
      }
    }
  } finally {
    try { if (home) await rm(home, { recursive: true, force: true }) }
    finally { if (active === socket) { active = undefined; activeCredential = undefined } }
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
    if (vpsRouterIdentity(executable, port).fingerprint === identity.fingerprint
      && (!activeCredential || activeCredential === credentialDigest())) return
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
