import { sendRouterPreface } from './router-cache-preface.ts'
import { closeSocket } from './executor-socket.ts'
import { executorUsageClient } from './executor-usage-client.ts'
import { negotiateUsageProtocol } from './executor-usage-wire.ts'
import { accessSync, constants, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { once } from 'node:events'
import { createConnection } from 'node:net'
import { dirname } from 'node:path'
import type { Socket } from 'node:net'
import { vpsRouterTokenReady } from './router-credentials.ts'
import type { RouterBoundary } from './router-acp-executor.ts'
import { readRouterAgentProfile, readRouterPromptBody, routerFileDigest, routerFingerprint, routerHooksConfig, zeroToolAgentProfile } from './router-profile.ts'
import { assertRouterCwd, defaultRouterCoordPort, routerLaunchArgs, vpsRouterCwd, vpsRouterFirewall, vpsRouterSocket } from './scoped-router.ts'

export const vpsRouterAgent = '/etc/hachimi/router/hachimi-router.md'
export const vpsRouterGate = '/etc/hachimi/router/tool-gate.mjs'
export const vpsRouterHiddenPaths = ['/var/lib/hachimi/gateway', '/etc/hachimi/gateway', '/var/lib/hachimi/workspace',
  '/home', '/root', '/var/lib/hachimi/agent']

export function validRouterCoordPort(value: number, broker?: number) {
  return Number.isInteger(value) && value > 0 && value <= 65535 && ![443, 18788, 9222, 9223, 5901, broker].includes(value)
}

function rootFile(path: string) {
  const info = lstatSync(path)
  if (!info.isFile() || info.uid !== 0 || (info.mode & 0o022) || realpathSync(path) !== path) {
    throw new Error('router_deployment_file_invalid')
  }
  return path
}

function optionalRootFileDigest(path: string) {
  try {
    return routerFileDigest(rootFile(path))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return ''
    throw error
  }
}

export function readRouterFirewallReceipt(port: number) {
  const state = rootFile(vpsRouterFirewall)
  if (Date.now() - lstatSync(state).mtimeMs > 12_000) throw new Error('router_vps_firewall_stale')
  const receipt = readFileSync(state, 'utf8').trim().split(' ')
  if (receipt.length !== 4 || receipt[3] !== 'proxy-only-v1' || receipt[0] !== String(port) || !/^[1-9]\d*$/u.test(receipt[1] ?? '') || !/^[a-f0-9]{64}$/u.test(receipt[2] ?? '')) {
    throw new Error('router_vps_firewall_invalid')
  }
  return receipt
}

export function vpsRouterIdentity(executable: string, port = defaultRouterCoordPort) {
  if (!validRouterCoordPort(port) || realpathSync(executable) !== executable || executable !== '/usr/local/bin/agy') {
    throw new Error('router_vps_config_invalid')
  }
  accessSync(executable, constants.X_OK)
  if (assertRouterCwd(vpsRouterCwd).uid !== 0) throw new Error('router_vps_cwd_invalid')
  const receipt = readRouterFirewallReceipt(port)
  const node = rootFile(realpathSync(process.execPath))
  const shell = rootFile(realpathSync('/bin/sh'))
  const policy = [
    '/etc/systemd/system/hachimi-router.service', '/etc/systemd/system/hachimi-router.socket',
    '/etc/systemd/system/hachimi-router-policy.service', '/etc/systemd/system/hachimi-router-policy.timer',
    '/etc/apparmor.d/hachimi-agy', '/opt/hachimi/deploy/setup-broker-firewall.sh', vpsRouterGate, node, shell,
  ].map((path) => routerFileDigest(rootFile(path)))
  return {
    uid: Number(receipt[1]),
    fingerprint: routerFingerprint([executable, routerFileDigest(rootFile(executable)), readRouterAgentProfile(rootFile(vpsRouterAgent)),
      zeroToolAgentProfile(), ...receipt, ...policy, optionalRootFileDigest('/etc/apparmor.d/local/hachimi-agy'),
      shell, routerHooksConfig(node, vpsRouterGate), routerLaunchArgs('coord').join(' '), routerLaunchArgs('zero_tool').join(' ')]),
  }
}

export function enforcesRouterSupervisorLabel(label: string) {
  const trimmed = label.trim().replace(/\0+$/u, '')
  if (!trimmed.endsWith(' (enforce)')) return false
  const profiles = trimmed.slice(0, -' (enforce)'.length).split('//&')
  return profiles.length > 0 && profiles.every((profile) => /^[A-Za-z0-9._:/-]+$/u.test(profile))
    && profiles.includes('hachimi-router-supervisor')
}

export function assertVpsRouterProcess(uid: number) {
  const label = readFileSync('/proc/self/attr/current', 'utf8')
  const account = readFileSync('/etc/passwd', 'utf8').split('\n').find((line) => line.startsWith('hachimi-router:'))?.split(':')
  const agent = readFileSync('/etc/passwd', 'utf8').split('\n').find((line) => line.startsWith('hachimi-agent:'))?.split(':')
  const gid = Number(account?.[3])
  if (process.getuid?.() !== uid || Number(account?.[2]) !== uid || !agent || Number(agent[2]) === uid
    || process.getgid?.() !== gid || process.getgroups?.().some((group) => group !== gid)
    || !enforcesRouterSupervisorLabel(label)) throw new Error('router_vps_identity_invalid')
  for (const path of vpsRouterHiddenPaths) {
    let accessible = false
    try {
      accessSync(path, constants.R_OK | constants.X_OK)
      accessible = true
    } catch {}
    if (accessible) throw new Error('router_vps_path_exposed')
  }
}

function assertSocket(path: string) {
  const info = lstatSync(path)
  const parent = lstatSync(dirname(path))
  if (path !== vpsRouterSocket || realpathSync(path) !== path || !info.isSocket()
    || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600
    || !parent.isDirectory() || parent.uid !== 0 || (parent.mode & 0o022)) throw new Error('router_vps_socket_invalid')
}

export async function readRouterHandshake(socket: Socket, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted()
    const bytes: unknown = socket.read(65)
    if (Buffer.isBuffer(bytes)) {
      const line = bytes.toString('ascii')
      if (/^[a-f0-9]{64}\n$/u.test(line)) return line.slice(0, -1)
      throw new Error('router_socket_handshake_invalid')
    }
    if (socket.destroyed || socket.readableEnded) throw new Error('router_socket_closed')
    await once(socket, 'readable', { signal })
  }
}

export async function vpsRouterBoundary(options: { path: string; executable: string; port: number; proxyKey: string }) {
  const { path, executable, port, proxyKey } = options
  const { fingerprint } = vpsRouterIdentity(executable, port)
  function available() {
    try {
      assertSocket(path)
      return vpsRouterIdentity(executable, port).fingerprint === fingerprint
    } catch {
      return false
    }
  }
  async function connect(signal: AbortSignal) {
    if (!available()) throw new Error('router_vps_unavailable')
    const socket = createConnection(path)
    socket.on('error', () => socket.destroy())
    const closed = new Promise<void>((resolve) => socket.once('close', resolve))
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(2000)])
      socket.setTimeout(0)
      if (await readRouterHandshake(socket, deadline) !== fingerprint) throw new Error('router_vps_identity_mismatch')
      return { socket, closed }
    } catch (error) {
      socket.destroy()
      throw error
    }
  }
  const probe = await connect(AbortSignal.timeout(2000))
  probe.socket.destroy()
  await probe.closed
  const boundary: RouterBoundary & { fingerprint: string; systemPromptAppend: string; purge(homeScope?: string): Promise<void> } = {
    cwd: vpsRouterCwd, port, fingerprint, systemPromptAppend: readRouterPromptBody(vpsRouterAgent),
    available() {
      try { return available() && lstatSync(vpsRouterTokenReady).isFile() }
      catch { return false }
    },
    async launch(signal, mode, activation, mount) {
      const { socket, closed } = await connect(signal)
      try {
        socket.write(proxyKey + '\n')
        await sendRouterPreface(socket, mode === 'coord' ? { version: 1, mode, activation, mount } : { version: 1, mode },
          AbortSignal.any([signal, AbortSignal.timeout(15_000)]))
        const processId = await negotiateUsageProtocol(socket, signal)
        return { ...executorUsageClient(socket, processId, Boolean(activation)), disconnected: closed }
      } catch (error) {
        await closeSocket(socket)
        throw error
      }
    },
    async purge(homeScope?: string) {
      const signal = AbortSignal.timeout(15_000)
      const { socket } = await connect(signal)
      try {
        socket.write(proxyKey + '\n')
        await sendRouterPreface(socket, { version: 1, mode: 'purge', homeScope }, signal)
      } finally {
        if (signal.aborted) socket.destroy()
        else await closeSocket(socket)
      }
    },
    async cleanup() {},
  }
  return boundary
}
