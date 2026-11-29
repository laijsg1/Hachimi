import { createHash, randomBytes } from 'node:crypto'
import { accessSync, constants, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchAcpProcess } from './process-launcher.ts'
import type { LaunchOptions } from './process-launcher.ts'
import { agyCliDir, copyRouterToken, privateToken, routerTokenName } from './router-credentials.ts'
import { assertRouterCwd, routerArgs } from './scoped-router.ts'

import { seatbeltAncestors } from './project-seatbelt.ts'
import { toolHooksConfig } from './tool-hooks.ts'

export { toolHooksConfig as routerHooksConfig }

export const routerAgentProfile = new URL('../../../../deploy/hachimi-router.md', import.meta.url)
export const routerGatePath = () => realpathSync(fileURLToPath(new URL('../../../../deploy/hachimi-router-gate.mjs', import.meta.url)))
const macRouterArgs = routerArgs.filter((arg) => arg !== '--sandbox')
const frontmatter = /^---\n([\s\S]*?)\n---\n/u
const seatbelt = '/usr/bin/sandbox-exec'
const seatbeltDyld = '/System/Library/Sandbox/Profiles/dyld-support.sb'
const fields = [
  'mainAgent: true', 'subagent: false', 'excludeDefaultComponents: true', 'inheritMcp: false',
  'inheritCustomizations: false', 'commandExecutionPolicy: "sandbox"', 'tools: []',
]

export function readRouterAgentProfile(path: string | URL = routerAgentProfile) {
  const profile = readFileSync(path, 'utf8')
  const metadata = frontmatter.exec(profile)?.[1]?.split('\n')
  if (!metadata || metadata.length !== fields.length + 2 || !metadata.includes('name: hachimi-router')
    || metadata.filter((line) => line.startsWith('description: ')).length !== 1
    || fields.some((field) => !metadata.includes(field))) throw new Error('router_agent_profile_invalid')
  return profile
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

export function routerSeatbeltProfile(executable: string, cwd: string, home: string, port: number, sourceHome?: string) {
  const literal = (path: string) => '(literal ' + JSON.stringify(path) + ')'
  const subpath = (path: string) => '(subpath ' + JSON.stringify(path) + ')'
  const node = realpathSync(process.execPath)
  const shells = ['/bin/sh', '/bin/bash', '/bin/dash', '/bin/zsh']
  const hook = routerGatePath()
  const keychains = sourceHome ? [join(sourceHome, 'Library/Keychains')] : []
  const runtime = [executable, node, hook, '/private/var/select/sh', ...shells]
  const osPaths = ['/System/Library', '/usr/lib', '/usr/share/zoneinfo', '/private/var/db/timezone', '/private/etc/ssl', '/private/etc/localtime',
    '/dev/null', '/dev/random', '/dev/urandom', '/dev/zero']
  const readable = [...osPaths, ...keychains, join(dirname(dirname(node)), 'lib'), home, cwd]
  return [
    '(version 1)', '(deny default)', '(import "dyld-support.sb")', '(allow signal (target self))', '(allow sysctl-read)',
    '(allow process-fork)', '(allow process-exec ' + [executable, node, ...shells].map(literal).join(' ') + ')',
    '(allow file-read* ' + readable.map(subpath).join(' ') + ' ' + runtime.map(literal).join(' ') + ')',
    '(allow file-read-metadata ' + seatbeltAncestors([...readable, ...runtime]).map(literal).join(' ') + ')',
    '(allow file-write* ' + subpath(home) + ' ' + literal('/dev/null') + ')',
    '(deny file-write* ' + literal(join(home, '.gemini')) + ' ' + subpath(join(home, '.gemini', 'config')) + ' '
      + literal(join(agyCliDir(home), 'settings.json')) + ' ' + literal(join(agyCliDir(home), routerTokenName)) + ')',
    '(allow mach-lookup (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center")'
      + ' (global-name "com.apple.mDNSResponder") (global-name "com.apple.trustd") (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))',
    '(allow network-bind (local ip "localhost:*"))',
    '(allow network-outbound (remote ip "localhost:' + port + '"))',
  ].join('\n') + '\n'
}

export async function prepareRouterCwd(data: string) {
  const cwd = join(data, 'router-empty')
  try {
    await mkdir(cwd, { mode: 0o555 })
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
  }
  assertRouterCwd(cwd)
  return cwd
}

export async function macRouterProfile(options: { dataDir: string; sourceHome: string; executable: string; port: number; proxyKey: string }) {
  const { sourceHome, port, proxyKey } = options
  const data = realpathSync(options.dataDir)
  const executable = realpathSync(options.executable)
  const cwd = await prepareRouterCwd(data)
  const home = join(data, 'router-home')
  const source = join(agyCliDir(realpathSync(sourceHome)), routerTokenName)
  const policyPath = join(home, 'router.sb')
  const hooksPath = join(home, '.gemini/config/hooks.json')
  const hooks = toolHooksConfig(realpathSync(process.execPath), routerGatePath())
  const profile = routerSeatbeltProfile(executable, cwd, home, port, realpathSync(sourceHome))
  const cleanup = () => rm(home, { recursive: true, force: true })
  await cleanup()

  function fingerprint() {
    assertRouterCwd(cwd)
    accessSync(seatbelt, constants.X_OK)
    accessSync(executable, constants.X_OK)
    return routerFingerprint([executable, routerFileDigest(executable), routerFileDigest(seatbelt), routerFileDigest(seatbeltDyld), readRouterAgentProfile(),
      routerSeatbeltProfile(executable, 'router-empty', 'router-home', 0), macRouterArgs.join(' '), hooks, routerFileDigest(routerGatePath())])
  }

  const initial = fingerprint()
  let activeToken: string | undefined
  const tokenIdentity = (token: ReturnType<typeof privateToken>) => [token.dev, token.ino, token.mtimeMs, token.size].join(':')

  function available() {
    try {
      const credential = privateToken(source)
      return credential.uid === process.getuid?.() && fingerprint() === initial && (!activeToken || (
        activeToken === tokenIdentity(credential)
        && lstatSync(home).isDirectory() && (lstatSync(home).mode & 0o777) === 0o700
        && readFileSync(policyPath, 'utf8') === profile
        && readFileSync(hooksPath, 'utf8') === hooks
        && readFileSync(join(agyCliDir(home), 'settings.json'), 'utf8') === '{}\n'
        && readFileSync(join(home, '.gemini/config/agents/hachimi-router.md'), 'utf8') === readRouterAgentProfile()
      ))
    } catch {
      return false
    }
  }

  return {
    cwd, fingerprint: initial, available,
    async prepare(): Promise<LaunchOptions> {
      if (!available()) throw new Error('router_profile_unavailable')
      const token = tokenIdentity(privateToken(source))
      const cli = agyCliDir(home)
      const agents = join(home, '.gemini/config/agents')
      try {
        await mkdir(home, { mode: 0o700 })
        await Promise.all([mkdir(cli, { recursive: true, mode: 0o700 }), mkdir(agents, { recursive: true, mode: 0o700 })])
        await Promise.all([
          copyRouterToken(source, join(cli, routerTokenName), 0o400),
          writeFile(join(cli, 'settings.json'), '{}\n', { flag: 'wx', mode: 0o400 }),
          writeFile(join(agents, 'hachimi-router.md'), readRouterAgentProfile(), { flag: 'wx', mode: 0o400 }),
          writeFile(hooksPath, hooks, { flag: 'wx', mode: 0o400 }),
          writeFile(policyPath, profile, { flag: 'wx', mode: 0o400 }),
        ])
        await chmod(home, 0o700)
        activeToken = token
        if (!available()) throw new Error('router_profile_changed')
        return { executable, args: macRouterArgs, cwd, home, seatbeltProfile: policyPath, routerProxy: routerProxyUrl(port, proxyKey) }
      } catch (error) {
        activeToken = undefined
        await cleanup()
        throw error
      }
    },
    async cleanup() {
      activeToken = undefined
      await cleanup()
    },
  }
}

export async function checkSeatbelt(cwd: string, dataDir: string, port: number) {
  const home = realpathSync(dataDir)
  const path = join(home, '.router-seatbelt-' + randomBytes(12).toString('hex'))
  const executable = '/usr/bin/true'
  try {
    await writeFile(path, routerSeatbeltProfile(executable, cwd, join(home, 'router-home'), port), { flag: 'wx', mode: 0o600 })
    const process = launchAcpProcess({ executable, cwd, args: [], seatbeltProfile: path }, true)
    const timer = setTimeout(() => { void process.stop() }, 2000).unref()
    try {
      if ((await process.closed).code !== 0) throw new Error('router_seatbelt_unavailable')
    } finally {
      clearTimeout(timer)
    }
  } finally {
    await rm(path, { force: true })
  }
}
