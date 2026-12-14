import { accessSync, constants, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { bwrapSupportsDisableUserns, launchAcpProcess } from './process-launcher.ts'
import { canonicalRuntime } from './project-seatbelt.ts'
import { agyCliDir, routerTokenName } from './router-credentials.ts'
import { isRecord } from './session-updates.ts'

export const bwrapExecutable = '/usr/bin/bwrap'
export const isolationManifestPath = '/etc/hachimi/isolation-backend.json'
export const apparmorEnabledPath = '/sys/module/apparmor/parameters/enabled'

export type KernelAppArmorState = 'enabled' | 'disabled' | 'absent' | 'indeterminate'
export type LinuxIsolationBackend = 'apparmor' | 'bwrap-systemd'
export type IsolationManifest = {
  version: 1
  backend: LinuxIsolationBackend
  policyVersion: string
}

const routerOsPaths = [
  '/usr/bin', '/usr/lib', '/usr/lib64', '/usr/libexec', '/usr/share', '/usr/sbin',
  '/lib', '/lib64', '/bin', '/sbin',
  '/etc/ssl', '/etc/pki', '/etc/crypto-policies',
  '/etc/hosts', '/etc/resolv.conf', '/etc/nsswitch.conf', '/etc/passwd', '/etc/group',
  '/etc/localtime', '/etc/mime.types', '/etc/os-release',
] as const

const hookOsPaths = [
  '/usr/bin', '/usr/lib', '/usr/lib64', '/usr/libexec', '/usr/share', '/usr/sbin',
  '/lib', '/lib64', '/bin', '/sbin',
] as const

export { bwrapSupportsDisableUserns }

export function rootFile(path: string, errorCode = 'router_deployment_file_invalid') {
  const info = lstatSync(path)
  if (!info.isFile() || info.uid !== 0 || (info.mode & 0o022) || realpathSync(path) !== path) {
    throw new Error(errorCode)
  }
  return path
}

export function rootDir(path: string, errorCode = 'router_deployment_file_invalid') {
  const info = lstatSync(path)
  if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022) || realpathSync(path) !== path) {
    throw new Error(errorCode)
  }
  return path
}

export function detectKernelAppArmorState(path = apparmorEnabledPath): KernelAppArmorState {
  try {
    const value = readFileSync(path, 'utf8').trim()
    if (value === 'Y') return 'enabled'
    if (value === 'N') return 'disabled'
    return 'indeterminate'
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return 'absent'
    return 'indeterminate'
  }
}

function parseIsolationManifest(raw: unknown): IsolationManifest {
  if (!isRecord(raw) || raw.version !== 1
    || (raw.backend !== 'apparmor' && raw.backend !== 'bwrap-systemd')
    || typeof raw.policyVersion !== 'string' || raw.policyVersion.length === 0) {
    throw new Error('linux_isolation_manifest_invalid')
  }
  return {
    version: 1,
    backend: raw.backend,
    policyVersion: raw.policyVersion,
  }
}

export function readIsolationManifest(path = isolationManifestPath): IsolationManifest | undefined {
  try {
    lstatSync(path)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
  rootFile(path, 'linux_isolation_manifest_invalid')
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new Error('linux_isolation_manifest_invalid')
  }
  return parseIsolationManifest(parsed)
}

export function resolveLinuxIsolationBackend(options?: {
  kernelState?: KernelAppArmorState
  kernelStatePath?: string
  manifest?: IsolationManifest
  manifestPath?: string
}): LinuxIsolationBackend {
  const kernel = options?.kernelState ?? detectKernelAppArmorState(options?.kernelStatePath)
  if (kernel === 'indeterminate') throw new Error('linux_isolation_indeterminate')

  const manifest = options && 'manifest' in options
    ? (options.manifest === undefined ? undefined : parseIsolationManifest(options.manifest))
    : readIsolationManifest(options?.manifestPath)

  if (kernel === 'enabled') {
    if (manifest?.backend === 'bwrap-systemd') throw new Error('linux_isolation_backend_mismatch')
    return 'apparmor'
  }

  if (!manifest || manifest.backend !== 'bwrap-systemd') {
    throw new Error('linux_isolation_backend_unavailable')
  }
  return 'bwrap-systemd'
}

function parseProcStatus(content: string): Map<string, string> {
  const fields = new Map<string, string>()
  for (const line of content.split(/\r?\n/u)) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    fields.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim())
  }
  return fields
}

export function assertLinuxHiddenPaths(hiddenPaths: readonly string[]) {
  for (const path of hiddenPaths) {
    for (const mode of [constants.R_OK | constants.X_OK, constants.R_OK]) {
      let accessible = false
      try {
        accessSync(path, mode)
        accessible = true
      } catch (error) {
        const code = error instanceof Error && 'code' in error ? error.code : undefined
        if (code !== 'EACCES' && code !== 'ENOENT') throw error
      }
      if (accessible) throw new Error('linux_hidden_path_exposed')
    }
  }
}

export function assertLinuxProcessHardening(
  hiddenPaths: readonly string[],
  options?: { statusPath?: string; bwrapPath?: string; verifyRootBwrap?: boolean },
) {
  const status = parseProcStatus(readFileSync(options?.statusPath ?? '/proc/self/status', 'utf8'))
  if (status.get('NoNewPrivs') !== '1'
    || status.get('CapEff') !== '0000000000000000'
    || status.get('CapBnd') !== '0000000000000000') {
    throw new Error('linux_process_hardening_invalid')
  }
  if (options?.verifyRootBwrap !== false) {
    const bwrapPath = options?.bwrapPath ?? bwrapExecutable
    rootFile(bwrapPath, 'linux_bwrap_invalid')
    accessSync(bwrapPath, constants.X_OK)
  }
  assertLinuxHiddenPaths(hiddenPaths)
}

export async function assertBwrapMinimalProbe(cwd: string, bwrapPath = bwrapExecutable) {
  const probe = launchAcpProcess({
    executable: bwrapPath,
    cwd,
    args: [
      '--unshare-user', '--unshare-pid', '--die-with-parent', '--new-session',
      '--tmpfs', '/', '--proc', '/proc', '--dev', '/dev',
      '--ro-bind-try', '/usr', '/usr',
      '--ro-bind-try', '/lib', '/lib',
      '--ro-bind-try', '/lib64', '/lib64',
      '--ro-bind-try', '/bin', '/bin',
      '--', '/usr/bin/true',
    ],
  }, true)
  const timer = setTimeout(() => { void probe.stop() }, 3000).unref()
  try {
    if ((await probe.closed).code !== 0) throw new Error('linux_bwrap_unavailable')
  } finally {
    clearTimeout(timer)
  }
}

export async function assertLinuxIsolationReady(
  role: 'executor' | 'router',
  hiddenPaths: readonly string[],
  probeCwd?: string,
): Promise<LinuxIsolationBackend> {
  const backend = resolveLinuxIsolationBackend()
  if (backend === 'apparmor') {
    if (role === 'executor') {
      const profileState = readFileSync('/proc/self/attr/current', 'utf8')
      if (!profileState.includes('hachimi-executor') || !profileState.includes('(enforce)')) {
        throw new Error('project_apparmor_unavailable')
      }
    }
    assertLinuxHiddenPaths(hiddenPaths)
    return backend
  }

  assertLinuxProcessHardening(hiddenPaths)
  await assertBwrapMinimalProbe(probeCwd ?? (role === 'router' ? '/var/lib/hachimi/router-empty' : (process.env.HACHIMI_WORKSPACE ?? '/')))
  return backend
}

function assertNoBlanketRuntimeDir(paths: readonly string[]) {
  for (const path of paths) {
    if (path === '/opt' || path === '/usr/local') {
      throw new Error('linux_router_blanket_mount_forbidden')
    }
  }
}

export function trustedRouterRuntime(options: {
  executable: string
  nodePath?: string
  bwrapPath?: string
  routerDir?: string
  cwd?: string
}) {
  const nodeReal = rootFile(realpathSync(options.nodePath ?? process.execPath))
  const nodeDir = rootDir(dirname(nodeReal))
  const agyReal = rootFile(options.executable)
  const bwrapReal = rootFile(options.bwrapPath ?? bwrapExecutable)
  const routerDir = rootDir(options.routerDir ?? '/etc/hachimi/router')
  rootFile(join(routerDir, 'tool-gate.mjs'))
  rootFile(join(routerDir, 'hachimi-router.md'))
  const cwd = rootDir(options.cwd ?? '/var/lib/hachimi/router-empty')
  const runtimePaths = canonicalRuntime([nodeDir, agyReal, bwrapReal, routerDir, cwd])
  assertNoBlanketRuntimeDir(runtimePaths)
  return { nodeReal, nodeDir, agyReal, bwrapReal, routerDir, cwd, runtimePaths }
}

export function linuxRouterBwrapArgs(options: {
  home: string
  cwd?: string
  executable?: string
  nodePath?: string
  gateDir?: string
  bwrapPath?: string
  runtimePaths?: readonly string[]
}) {
  const cwd = options.cwd ?? '/var/lib/hachimi/router-empty'
  const executable = options.executable ?? '/usr/local/bin/agy'
  const nodePath = options.nodePath ?? process.execPath
  const gateDir = options.gateDir ?? '/etc/hachimi/router'
  const bwrapPath = options.bwrapPath ?? bwrapExecutable
  const runtimePaths = [...new Set(options.runtimePaths ?? [dirname(nodePath), executable, bwrapPath, gateDir, cwd])]
  assertNoBlanketRuntimeDir(runtimePaths)

  const { home } = options
  const cli = agyCliDir(home)
  return [
    '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--die-with-parent', '--new-session',
    '--tmpfs', '/', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    ...routerOsPaths.flatMap((path) => ['--ro-bind-try', path, path]),
    ...runtimePaths.flatMap((path) => ['--ro-bind', path, path]),
    '--bind', home, home,
    '--ro-bind', join(home, '.gemini', 'config'), join(home, '.gemini', 'config'),
    '--ro-bind', join(cli, 'settings.json'), join(cli, 'settings.json'),
    '--ro-bind', join(cli, routerTokenName), join(cli, routerTokenName),
    '--chdir', cwd, '--',
  ]
}

function shellQuote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

export function linuxRouterHookCommand(
  nodePath: string,
  gatePath: string,
  options?: { bwrapPath?: string; disableUserns?: boolean },
) {
  const bwrapPath = options?.bwrapPath ?? bwrapExecutable
  const disableUserns = options?.disableUserns ?? bwrapSupportsDisableUserns(bwrapPath)
  const nodeDir = dirname(nodePath)
  assertNoBlanketRuntimeDir([nodeDir])
  const args = [
    '--unshare-user', '--unshare-net', '--unshare-pid', '--die-with-parent', '--new-session',
    ...(disableUserns ? ['--disable-userns'] : []),
    '--tmpfs', '/', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8',
    ...hookOsPaths.flatMap((path) => ['--ro-bind-try', path, path]),
    '--ro-bind', nodeDir, nodeDir,
    '--ro-bind', gatePath, gatePath,
    '--',
  ]
  return 'exec ' + [bwrapPath, ...args, nodePath, gatePath].map(shellQuote).join(' ')
}
