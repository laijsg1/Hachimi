import { createHash, randomBytes } from 'node:crypto'
import { accessSync, constants, existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { chmod, mkdir, open, readdir, rm, writeFile } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchAcpProcess } from './process-launcher.ts'
import type { LaunchOptions } from './process-launcher.ts'
import { agyCliDir, copyRouterToken, ensureMacLibraryLinks, privateToken, routerTokenName } from './router-credentials.ts'
import { assertRouterCwd, routerAgentName, routerLaunchArgs, zeroToolAgentName } from './scoped-router.ts'
import type { RouterSessionMode } from './scoped-router.ts'

import { nodeRuntimeLibraryPaths, seatbeltAncestors } from './project-seatbelt.ts'
import { toolHooksConfig, toolHooksConfigFromCommand } from './tool-hooks.ts'

export { toolHooksConfig as routerHooksConfig, toolHooksConfigFromCommand as routerCommandHooksConfig }

export const routerAgentProfile = new URL('../../../../deploy/hachimi-router.md', import.meta.url)
export const routerGatePath = () => realpathSync(fileURLToPath(new URL('../../../../deploy/hachimi-router-gate.mjs', import.meta.url)))
const frontmatter = /^---\n([\s\S]*?)\n---\n/u
const seatbelt = '/usr/bin/sandbox-exec'
const seatbeltSystem = '/System/Library/Sandbox/Profiles/system.sb'
const seatbeltDyld = '/System/Library/Sandbox/Profiles/dyld-support.sb'
const fields = [
  'mainAgent: true', 'subagent: false', 'excludeDefaultComponents: true', 'inheritMcp: false',
  'inheritCustomizations: false', 'commandExecutionPolicy: "sandbox"', 'tools: []',
]

export function zeroToolAgentProfile() {
  return [
    '---',
    'name: ' + zeroToolAgentName,
    'description: Text-only inference for Hachimi without tools.',
    ...fields,
    '---',
    '',
  ].join('\n')
}

export function readRouterAgentProfile(path: string | URL = routerAgentProfile) {
  const profile = readFileSync(path, 'utf8')
  const metadata = frontmatter.exec(profile)?.[1]?.split('\n')
  if (!metadata || metadata.length !== fields.length + 2 || !metadata.includes('name: ' + routerAgentName)
    || metadata.filter((line) => line.startsWith('description: ')).length !== 1
    || fields.some((field) => !metadata.includes(field))) throw new Error('router_agent_profile_invalid')
  return profile
}

export function routerAgentDefinition(path?: string | URL) {
  const match = frontmatter.exec(readRouterAgentProfile(path))
  if (!match) throw new Error('router_agent_profile_invalid')
  return match[0]
}

export function readRouterPromptBody(path?: string | URL) {
  return readRouterAgentProfile(path).replace(frontmatter, '').trim()
}

const digests = new Map<string, { identity: string; digest: string }>()

export function routerFileDigest(path: string) {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isFile()) throw new Error('router_file_invalid')
  const identity = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
  const cached = digests.get(path)
  if (cached?.identity === identity) return cached.digest
  const digest = createHash('sha256').update(readFileSync(path)).digest('hex')
  digests.set(path, { identity, digest })
  return digest
}

export function routerFingerprint(parts: readonly (string | number)[]) {
  return createHash('sha256').update(JSON.stringify([process.platform, process.arch, ...parts])).digest('hex')
}

export function routerProxyUrl(port: number, key: string) {
  return 'http://router:' + key + '@127.0.0.1:' + port
}

export function routerSeatbeltProfile(executable: string, cwd: string, home: string, port: number, sourceHome?: string, deniedPorts: readonly number[] = []) {
  const literal = (path: string) => '(literal ' + JSON.stringify(path) + ')'
  const subpath = (path: string) => '(subpath ' + JSON.stringify(path) + ')'
  const node = realpathSync(process.execPath)
  const shells = ['/bin/sh', '/bin/bash', '/bin/dash', '/bin/zsh']
  const security = '/usr/bin/security'
  const hook = routerGatePath()
  const sourceLibs = sourceHome ? ['Library/Keychains', 'Library/Preferences'].flatMap((entry) => {
    const candidate = join(sourceHome, entry)
    return existsSync(candidate) ? [candidate, realpathSync(candidate)] : []
  }) : []
  const runtime = [executable, node, hook, security, '/private/var/select/sh', ...shells]
  const osPaths = ['/System/Library', '/usr/lib', '/usr/share/zoneinfo', '/Library/Keychains', '/Library/Security', '/Library/Preferences',
    '/private/var/db/mds', '/private/var/db/timezone', '/private/etc/ssl', '/private/etc/localtime',
    '/dev/null', '/dev/random', '/dev/urandom', '/dev/zero']
  const readable = [...new Set([...osPaths, ...sourceLibs, ...nodeRuntimeLibraryPaths(node), home, cwd])]
  const machNames = ['com.apple.system.logger', 'com.apple.system.notification_center', 'com.apple.mDNSResponder',
    'com.apple.SecurityServer', 'com.apple.securityd.xpc', 'com.apple.trustd', 'com.apple.trustd.agent',
    'com.apple.ocspd', 'com.apple.secd', 'com.apple.cfprefsd.agent', 'com.apple.cfprefsd.daemon',
    'com.apple.distributed_notifications@Uv3', 'com.apple.system.opendirectoryd.libinfo']
  return [
    '(version 1)', '(deny default)', '(import "system.sb")', '(allow user-preference-read)', '(allow ipc-posix-shm*)',
    '(allow signal (target self))', '(allow sysctl-read)',
    '(allow process-fork)', '(allow process-exec ' + [executable, node, security, ...shells].map(literal).join(' ') + ')',
    '(allow file-read* ' + readable.map(subpath).join(' ') + ' ' + runtime.map(literal).join(' ')
      + ' (regex #"^/private/var/folders/[^/]+/[^/]+/C(/|$)"))',
    '(allow file-read-metadata ' + seatbeltAncestors([...readable, ...runtime, '/private/var/folders']).map(literal).join(' ')
      + ' (regex #"^/private/var/folders/[^/]+/[^/]+$"))',
    '(allow file-write* ' + subpath(home) + ' ' + subpath('/private/var/db/mds') + ' ' + literal('/dev/null')
      + ' (regex #"^/private/var/folders/[^/]+/[^/]+/C/mds(/|$)"))',
    '(deny file-write* ' + literal(join(home, '.gemini')) + ' ' + subpath(join(home, '.gemini', 'config')) + ' '
      + literal(join(agyCliDir(home), 'settings.json')) + ' ' + literal(join(agyCliDir(home), routerTokenName)) + ')',
    '(allow mach-lookup ' + machNames.map((name) => '(global-name ' + JSON.stringify(name) + ')').join(' ') + ')',
    '(allow network-outbound (literal "/private/var/run/mDNSResponder"))',
    '(allow network-bind (local ip "localhost:*"))',
    '(allow network-inbound (local ip "localhost:*"))',
    '(allow network-outbound (remote tcp "localhost:' + port + '"))',
    ...deniedPorts.filter((denied) => Number.isInteger(denied) && denied > 0 && denied <= 65535 && denied !== port)
      .map((denied) => '(deny network-outbound (remote tcp "localhost:' + denied + '"))'),
  ].join('\n') + '\n'
}

const recoverableRouterCwdModes = new Set([0o500, 0o550, 0o2550, 0o2555, 0o2500])

export async function prepareRouterCwd(data: string) {
  const cwd = join(data, 'router-empty')
  let created = false
  try {
    await mkdir(cwd, { mode: 0o555 })
    created = true
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
  }
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
  let handle: FileHandle | undefined
  try {
    handle = await open(cwd, flags)
    const info = await handle.stat()
    const mode = info.mode & 0o7777
    const ownedByCurrentUser = process.getuid === undefined || info.uid === process.getuid()
    let recoverable = false
    if (!created && recoverableRouterCwdModes.has(mode) && ownedByCurrentUser) {
      const entries = await readdir(cwd)
      const pathStat = lstatSync(cwd)
      recoverable = entries.length === 0 && pathStat.dev === info.dev && pathStat.ino === info.ino
    }
    if ((created || recoverable) && mode !== 0o555) {
      await handle.chmod(0o555)
    }
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    if (code === 'ELOOP' || code === 'ENOTDIR' || code === 'ENOENT') {
      throw new Error('router_cwd_invalid')
    }
    throw error
  } finally {
    await handle?.close()
  }
  assertRouterCwd(cwd)
  return cwd
}

export async function macRouterProfile(options: {
  dataDir: string; sourceHome: string; executable: string; port: number; proxyKey: string; deniedPorts?: readonly number[]
}) {
  const { port, proxyKey, deniedPorts } = options
  const data = realpathSync(options.dataDir)
  const resolvedSourceHome = realpathSync(options.sourceHome)
  const executable = realpathSync(options.executable)
  const cwd = await prepareRouterCwd(data)
  const temporary = join(data, 'router-home')
  const source = join(agyCliDir(resolvedSourceHome), routerTokenName)
  const keychainsSource = join(resolvedSourceHome, 'Library/Keychains')
  const jetskiStateSource = join(agyCliDir(resolvedSourceHome), 'jetski_state.pbtxt')
  const hooks = toolHooksConfig(realpathSync(process.execPath), routerGatePath())
  const cleanup = () => rm(temporary, { recursive: true, force: true })
  await cleanup()

  function fingerprint() {
    assertRouterCwd(cwd)
    accessSync(seatbelt, constants.X_OK)
    accessSync(executable, constants.X_OK)
    return routerFingerprint([executable, routerFileDigest(executable), routerFileDigest(seatbelt), routerFileDigest(seatbeltSystem),
      routerFileDigest(seatbeltDyld), readRouterAgentProfile(), routerAgentDefinition(), zeroToolAgentProfile(), routerSeatbeltProfile(executable, 'router-empty', 'router-home', 0),
      routerLaunchArgs('coord', { mac: true }).join(' '), routerLaunchArgs('zero_tool', { mac: true }).join(' '), hooks, routerFileDigest(routerGatePath())])
  }

  const initial = fingerprint()
  const activeHomes = new Map<string, { credentialId: string; policy: string; managed: boolean }>()
  const homeAliases = new Map<string, string>()

  function stripTrailingSlashes(path: string) {
    return path.length > 1 ? path.replace(/\/+$/u, '') || '/' : path
  }

  function deleteHomeAliases(canonical: string) {
    for (const [alias, target] of homeAliases) {
      if (target === canonical) homeAliases.delete(alias)
    }
  }

  function resolveTrackedHome(targetHome: string): string | undefined {
    if (activeHomes.has(targetHome)) return targetHome
    const trimmed = stripTrailingSlashes(targetHome)
    if (activeHomes.has(trimmed)) return trimmed
    const aliased = homeAliases.get(targetHome) ?? homeAliases.get(trimmed)
    if (aliased) return aliased
    try {
      const canonical = realpathSync(targetHome)
      return activeHomes.has(canonical) ? canonical : undefined
    } catch {
      return undefined
    }
  }

  function credentialState() {
    try {
      const credential = privateToken(source)
      if (credential.uid !== process.getuid?.()) return
      return { kind: 'file' as const, id: 'file:' + [credential.dev, credential.ino, credential.mtimeMs, credential.size].join(':') }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) return
    }
    if (process.platform !== 'darwin') return
    try {
      const keychains = statSync(keychainsSource)
      const jetski = statSync(jetskiStateSource)
      if (!keychains.isDirectory() || keychains.uid !== process.getuid?.()
        || !jetski.isFile() || !jetski.size || jetski.uid !== process.getuid?.()) return
      return { kind: 'keychain' as const, id: 'keychain:' + [keychains.dev, keychains.ino, jetski.dev, jetski.ino].join(':') }
    } catch {
      return
    }
  }

  function verifyHome(dir: string, entry: { policy: string }) {
    const info = lstatSync(dir)
    return info.isDirectory() && (info.mode & 0o777) === 0o700
      && readFileSync(join(dir, 'router.sb'), 'utf8') === entry.policy
      && readFileSync(join(dir, '.gemini/config/hooks.json'), 'utf8') === hooks
      && readFileSync(join(agyCliDir(dir), 'settings.json'), 'utf8') === '{}\n'
      && readFileSync(join(dir, '.gemini/config/agents/' + routerAgentName + '.md'), 'utf8') === routerAgentDefinition()
      && readFileSync(join(dir, '.gemini/config/agents/' + zeroToolAgentName + '.md'), 'utf8') === zeroToolAgentProfile()
  }

  function available() {
    try {
      const credential = credentialState()
      if (!credential || fingerprint() !== initial) return false
      for (const [dir, entry] of activeHomes) {
        if (entry.credentialId !== credential.id || !verifyHome(dir, entry)) return false
      }
      return true
    } catch {
      return false
    }
  }

  return {
    cwd, fingerprint: initial, available,
    async prepare(cacheHome?: string, mode: RouterSessionMode = 'coord'): Promise<LaunchOptions> {
      if (!available()) throw new Error('router_profile_unavailable')
      const credential = credentialState()
      if (!credential) throw new Error('router_profile_unavailable')
      const hasCacheHome = cacheHome !== undefined
      const targetHome = hasCacheHome ? realpathSync(cacheHome) : temporary
      const targetPolicy = routerSeatbeltProfile(executable, cwd, targetHome, port, resolvedSourceHome, deniedPorts)
      const targetPolicyPath = join(targetHome, 'router.sb')
      const targetHooksPath = join(targetHome, '.gemini/config/hooks.json')
      const cli = agyCliDir(targetHome)
      const agents = join(targetHome, '.gemini/config/agents')
      try {
        if (!hasCacheHome) await mkdir(targetHome, { mode: 0o700 })
        await Promise.all([mkdir(cli, { recursive: true, mode: 0o700 }), mkdir(agents, { recursive: true, mode: 0o700 })])
        await Promise.all([
          ...(credential.kind === 'file' ? [copyRouterToken(source, join(cli, routerTokenName), 0o400)] : []),
          ensureMacLibraryLinks(targetHome, resolvedSourceHome),
          writeFile(join(cli, 'settings.json'), '{}\n', { flag: 'wx', mode: 0o400 }),
          writeFile(join(agents, routerAgentName + '.md'), routerAgentDefinition(), { flag: 'wx', mode: 0o400 }),
          writeFile(join(agents, zeroToolAgentName + '.md'), zeroToolAgentProfile(), { flag: 'wx', mode: 0o400 }),
          writeFile(targetHooksPath, hooks, { flag: 'wx', mode: 0o400 }),
          writeFile(targetPolicyPath, targetPolicy, { flag: 'wx', mode: 0o400 }),
        ])
        await chmod(targetHome, 0o700)
        activeHomes.set(targetHome, { credentialId: credential.id, policy: targetPolicy, managed: !hasCacheHome })
        if (hasCacheHome) {
          const rawKey = stripTrailingSlashes(cacheHome)
          if (rawKey !== targetHome) homeAliases.set(rawKey, targetHome)
          if (cacheHome !== targetHome) homeAliases.set(cacheHome, targetHome)
        }
        if (!available()) throw new Error('router_profile_changed')
        return { executable, args: routerLaunchArgs(mode, { mac: true }), cwd, home: targetHome, seatbeltProfile: targetPolicyPath, routerProxy: routerProxyUrl(port, proxyKey) }
      } catch (error) {
        activeHomes.delete(targetHome)
        deleteHomeAliases(targetHome)
        if (!hasCacheHome) await rm(targetHome, { recursive: true, force: true })
        throw error
      }
    },
    async cleanup(targetHome?: string) {
      if (targetHome !== undefined) {
        const canonical = resolveTrackedHome(targetHome)
        homeAliases.delete(targetHome)
        homeAliases.delete(stripTrailingSlashes(targetHome))
        if (!canonical) return
        const entry = activeHomes.get(canonical)
        activeHomes.delete(canonical)
        deleteHomeAliases(canonical)
        if (entry?.managed) await rm(canonical, { recursive: true, force: true })
        return
      }
      const managedDirs = [...activeHomes.entries()].filter(([, entry]) => entry.managed).map(([dir]) => dir)
      activeHomes.clear()
      homeAliases.clear()
      await Promise.all([cleanup(), ...managedDirs.map((dir) => rm(dir, { recursive: true, force: true }))])
    },
  }
}

export async function checkSeatbelt(cwd: string, dataDir: string, port: number) {
  const home = realpathSync(dataDir)
  const path = join(home, '.router-seatbelt-' + randomBytes(12).toString('hex'))
  const executable = realpathSync(process.execPath)
  try {
    await writeFile(path, routerSeatbeltProfile(executable, cwd, join(home, 'router-home'), port), { flag: 'wx', mode: 0o600 })
    const child = launchAcpProcess({ executable, cwd, args: ['-e', 'process.exit(0)'], seatbeltProfile: path }, true)
    const timer = setTimeout(() => { void child.stop() }, 3000).unref()
    try {
      if ((await child.closed).code !== 0) throw new Error('router_seatbelt_unavailable')
    } finally {
      clearTimeout(timer)
    }
  } finally {
    await rm(path, { force: true })
  }
}
