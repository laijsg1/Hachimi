import { existsSync, realpathSync } from 'node:fs'
import { access, chmod, mkdir, mkdtemp, readFile, rm, rmdir } from 'node:fs/promises'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { z } from 'zod'
import { basename, delimiter, dirname, join } from 'node:path'
import { containsPath, projectDirectories, projectRoots } from './project-directories.ts'
import { toolHomeEnvironment } from './tool-home.ts'
import { canonicalRuntime } from './project-seatbelt.ts'
import { agyCliDir, routerTokenName } from './router-credentials.ts'
import {
  assertLinuxProcessHardening, bwrapExecutable, resolveLinuxIsolationBackend,
} from './linux-isolation.ts'
import { agyAcpArgs, launchAcpProcess } from './process-launcher.ts'
import type { LaunchOptions } from './process-launcher.ts'
import { seatbeltWorkerArgs } from './scoped-executor.ts'
import { prepareWorkerHome, workerGatePath } from './worker-home-profile.ts'
import { isAllowedWorkbenchSystemPrompt } from './local-profile.ts'
import { readWorkerScope } from './worker-cache-preface.ts'
import type { WorkerActivation } from './worker-cache-scope.ts'
import type { createSessionCache } from './session-cache-home.ts'

const bwrap = bwrapExecutable
const osFiles = [
  '/usr/bin', '/usr/lib', '/usr/lib64', '/usr/libexec', '/usr/share', '/usr/sbin', '/lib', '/lib64', '/bin', '/sbin',
  // Debian-family /usr/bin/{awk,cc,google-chrome,...} symlinks transit /etc/alternatives.
  '/etc/alternatives', '/usr/include', '/etc/ld.so.cache', '/etc/ssl/certs', '/etc/pki', '/etc/crypto-policies', '/etc/hosts', '/etc/resolv.conf', '/etc/fonts',
  '/etc/nsswitch.conf', '/etc/passwd', '/etc/group', '/etc/localtime', '/etc/os-release',
]
const toolchainDirs = ['/opt', '/usr/local']
const protectedPaths = ['/etc/hachimi', '/var/lib/hachimi/gateway', '/var/lib/hachimi/agent', '/var/lib/hachimi/workbench-home',
  '/var/lib/hachimi/router-credentials', '/var/lib/hachimi/router-state', '/run/hachimi-acp', '/run/hachimi-router', '/run/hachimi-worker-cache', '/proc', '/sys', '/dev', '/tmp']

const defaultAgentHome = '/var/lib/hachimi/agent'
const defaultEmptyDir = '/var/lib/hachimi/router-empty'

function agentHomeMasks(agentHome: string) {
  return [
    ...['.gemini/config', '.gemini/antigravity-cli/conversations'].map((dir) => join(agentHome, dir))
      .filter(existsSync).flatMap((dir) => ['--tmpfs', dir]),
    ...[routerTokenName, 'settings.json'].map((file) => join(agyCliDir(agentHome), file))
      .filter(existsSync).flatMap((file) => ['--ro-bind', '/dev/null', file]),
  ]
}

function readOnlyAgentsMasks(dirs: readonly string[], emptyDir?: string) {
  const resolvedEmpty = emptyDir ?? (existsSync(defaultEmptyDir) ? defaultEmptyDir : undefined)
  const result: string[] = []
  for (const dir of [...new Set(dirs)]) {
    const agentsDir = join(dir, '.agents')
    if (!existsSync(agentsDir)) continue
    const hooksFile = join(agentsDir, 'hooks.json')
    if (existsSync(hooksFile)) result.push('--ro-bind', '/dev/null', hooksFile)
    if (resolvedEmpty) result.push('--ro-bind', resolvedEmpty, agentsDir)
    else result.push('--tmpfs', agentsDir)
  }
  return result
}

function workerHomeBindArgs(home: string, workerHome: string) {
  return [
    '--bind', home, workerHome,
    '--ro-bind', join(home, '.gemini/config'), join(workerHome, '.gemini/config'),
    '--ro-bind-try', join(agyCliDir(home), routerTokenName), join(agyCliDir(workerHome), routerTokenName),
  ]
}

function workerEnvironmentArgs(agentHome: string, persistentHome: boolean, workerHome: string, cwd: string) {
  return [
    '--setenv', 'HOME', persistentHome ? agentHome : workerHome,
    ...Object.entries(persistentHome ? toolHomeEnvironment(agentHome) : { PATH: '/usr/local/bin:/usr/bin:/bin' })
      .flatMap(([key, value]) => ['--setenv', key, value]),
    '--setenv', 'TMPDIR', '/tmp', '--setenv', 'GIT_CONFIG_NOSYSTEM', '1', '--chdir', cwd, '--',
  ]
}

export function linuxProjectBwrapArgs(options: {
  roots: readonly string[]
  runtime: readonly string[]
  reports: string
  report: string
  home: string
  workerHome: string
  cwd: string; scoped?: boolean; agentHome?: string; emptyDir?: string; environment?: 'tools' | 'clean'
}) {
  const { runtime, reports, report, home, workerHome, cwd } = options
  const workspace = dirname(reports)
  const roots = options.scoped ? [workspace] : options.roots
  const workerRoot = join(workspace, '.hachimi-worker')
  const agentHome = options.agentHome ?? defaultAgentHome
  const persistentHome = options.environment !== 'clean' && existsSync(agentHome)
  const maskedRootAgents = readOnlyAgentsMasks(
    [workspace, ...roots].filter((dir) => roots.some((root) => containsPath(root, join(dir, '.agents')))),
    options.emptyDir,
  )
  const masks = options.environment === 'tools'
    ? ['--ro-bind', options.emptyDir ?? defaultEmptyDir, join(agentHome, '.gemini')]
    : persistentHome ? agentHomeMasks(agentHome) : []
  // Outer Worker bwrap intentionally omits --disable-userns (matching linuxRouterBwrapArgs):
  // exhausting the nested user-namespace allowance causes real agy run_command (under
  // proceed-in-sandbox / commandExecutionPolicy: "sandbox") to fail with ENOSPC.
  return [
    '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--die-with-parent', '--new-session',
    '--tmpfs', '/', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    ...[...osFiles, ...toolchainDirs].flatMap((path) => ['--ro-bind-try', path, path]),
    ...roots.flatMap((path) => ['--bind', path, path]),
    ...maskedRootAgents,
    ...runtime.flatMap((path) => ['--ro-bind', path, path]),
    ...(persistentHome ? ['--bind', agentHome, agentHome, ...masks] : []),
    ...(roots.some((root) => containsPath(root, workerRoot)) ? ['--tmpfs', workerRoot] : []),
    ...(options.scoped ? ['--bind', cwd, cwd, ...readOnlyAgentsMasks([cwd], options.emptyDir)] : []),
    '--tmpfs', reports, '--bind', report, report,
    ...workerHomeBindArgs(home, workerHome),
    ...workerEnvironmentArgs(agentHome, persistentHome, workerHome, cwd),
  ]
}

export function linuxWorkspaceBwrapArgs(options: {
  workspace: string
  runtime: readonly string[]
  home: string
  workerHome: string
  agentHome?: string
  emptyDir?: string
}) {
  const { workspace, runtime, home, workerHome } = options
  const agentHome = options.agentHome ?? defaultAgentHome
  const persistentHome = existsSync(agentHome)
  const masks = persistentHome ? agentHomeMasks(agentHome) : []
  // Outer Worker bwrap intentionally omits --disable-userns so real agy run_command does not hit ENOSPC.
  return [
    '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--die-with-parent', '--new-session',
    '--tmpfs', '/', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    ...[...osFiles, ...toolchainDirs].flatMap((path) => ['--ro-bind-try', path, path]),
    '--bind', workspace, workspace,
    ...readOnlyAgentsMasks([workspace], options.emptyDir),
    ...runtime.flatMap((path) => ['--ro-bind', path, path]),
    ...(persistentHome ? ['--bind', agentHome, agentHome, ...masks] : []),
    ...workerHomeBindArgs(home, workerHome),
    ...workerEnvironmentArgs(agentHome, persistentHome, workerHome, workspace),
  ]
}

export function linuxWorkspaceSandbox(args: readonly string[], agy: string, workerHome: string) {
  return {
    executable: bwrap,
    args: [...args, agy, ...agyAcpArgs.filter((arg) => arg !== '--sandbox'), '--gemini-dir', join(workerHome, '.gemini')],
  }
}

export function linuxWorkerSandbox(args: readonly string[], agy: string, workerHome: string) {
  return { executable: bwrap, args: [...args, agy, ...seatbeltWorkerArgs, '--gemini-dir', join(workerHome, '.gemini')] }
}

async function assertExecutorConfinementReady() {
  const backend = resolveLinuxIsolationBackend()
  if (backend === 'apparmor') {
    const profileState = await readFile('/proc/self/attr/current', 'utf8')
    if (!profileState.includes('hachimi-executor') || !profileState.includes('(enforce)')) throw new Error('project_apparmor_unavailable')
  } else {
    assertLinuxProcessHardening(['/var/lib/hachimi/gateway', '/etc/hachimi/gateway'])
  }
  await access(bwrap)
}

async function resolveOrCreateEmptyDir() {
  if (existsSync(defaultEmptyDir)) return { emptyDir: defaultEmptyDir, owned: false }
  const emptyDir = await mkdtemp(join(tmpdir(), 'hachimi-empty-'))
  await chmod(emptyDir, 0o555)
  return { emptyDir, owned: true }
}

async function probeBwrapSandbox(options: LaunchOptions, args: readonly string[]) {
  const probe = launchAcpProcess({ ...options, sandboxCommand: { executable: bwrap, args: [...args, '/usr/bin/true'] } }, true)
  const timer = setTimeout(() => { void probe.stop() }, 3000).unref()
  try {
    if ((await probe.closed).code !== 0) throw new Error('project_bubblewrap_unavailable')
  } finally {
    clearTimeout(timer)
  }
}

export function linuxWorkspaceLauncher(base: LaunchOptions) {
  const workspace = realpathSync(base.cwd)
  const agy = realpathSync(base.executable)
  const gate = realpathSync(workerGatePath)
  const node = realpathSync(process.execPath)
  const runtime = canonicalRuntime([agy, gate, node])
  if (runtime.some((source) => protectedPaths.some((path) => containsPath(source, path) || containsPath(path, source)))) {
    throw new Error('invalid_project_runtime')
  }

  return async () => {
    await assertExecutorConfinementReady()
    const home = await mkdtemp(join(tmpdir(), 'hachimi-worker-home-'))
    const { emptyDir, owned: ownedEmpty } = await resolveOrCreateEmptyDir()
    const cleanup = async () => {
      await rm(home, { recursive: true, force: true })
      if (ownedEmpty) await rm(emptyDir, { recursive: true, force: true })
    }
    try {
      const workerHome = '/tmp/worker-home'
      const agentHome = base.home ?? defaultAgentHome
      await prepareWorkerHome(home, existsSync(agentHome) ? agentHome : undefined)
      const args = linuxWorkspaceBwrapArgs({ workspace, runtime, home, workerHome, agentHome, emptyDir })
      const options = { ...base, cwd: workspace, home, sandboxCommand: linuxWorkspaceSandbox(args, agy, workerHome) }
      await probeBwrapSandbox(options, args)
      return { options, cleanup }
    } catch (error) {
      await cleanup()
      throw error
    }
  }
}

export function linuxProjectExecutor(launch: ReturnType<typeof linuxWorkerLauncher>) {
  return async (socket: Socket) => {
    const scope = await readWorkerScope(socket)
    if ('type' in scope || scope.activation) throw new Error('invalid_project_scope')
    return launch(scope)
  }
}

export function linuxWorkerLauncher(base: LaunchOptions, roots?: string, extraRuntime?: string) {
  const workspace = realpathSync(base.cwd)
  const reports = join(workspace, 'reports')
  const directories = projectDirectories(projectRoots(workspace, roots), [...protectedPaths, reports, join(workspace, '.hachimi-worker')])
  if (directories.roots.some((root) => toolchainDirs.some((dir) => containsPath(root, dir))
    || [...protectedPaths, ...osFiles].some((path) => containsPath(root, path) || containsPath(path, root)))) {
    throw new Error('invalid_project_roots')
  }
  const agy = realpathSync(base.executable)
  const gate = realpathSync(workerGatePath)
  const node = realpathSync(process.execPath)
  const runtime = canonicalRuntime([agy, gate, node, ...(extraRuntime?.split(delimiter).filter(Boolean) ?? [])])
  if (runtime.some((source) => protectedPaths.some((path) => containsPath(source, path) || containsPath(path, source)))) {
    throw new Error('invalid_project_runtime')
  }

  return async ({ cwd, reportScope, activation, home: ownedHome, ordinary, observation, environment }: {
    cwd: string; reportScope: string; activation?: WorkerActivation; home?: string; ordinary?: boolean; observation?: boolean; environment?: 'tools' | 'clean'
  }) => {
    const scoped = ordinary || activation?.mode === 'scoped'
    const stableWorkerDirectory = join(workspace, '.hachimi-worker')
    if (scoped && observation && !z.uuid().safeParse(basename(cwd)).success) throw new Error('invalid_worker_directory')
    if (scoped && (dirname(cwd) !== stableWorkerDirectory || cwd !== join(stableWorkerDirectory, observation ? basename(cwd) : (activation?.chainId ?? reportScope)))) {
      throw new Error('invalid_worker_directory')
    }
    const validate = scoped ? (requested: string) => {
      if (requested !== cwd || realpathSync(requested) !== cwd) throw new Error('invalid_worker_directory')
      return { cwd }
    } : directories.directory
    if (validate(cwd).cwd !== cwd) throw new Error('invalid_project_directory')
    await assertExecutorConfinementReady()
    if (realpathSync(reports) !== reports) throw new Error('invalid_project_report_root')
    const report = join(reports, reportScope)
    await mkdir(report, { mode: 0o750 })
    const home = ownedHome ?? await mkdtemp(join(tmpdir(), 'hachimi-project-worker-'))
    const { emptyDir, owned: ownedEmpty } = await resolveOrCreateEmptyDir()
    const cleanup = async () => {
      await rmdir(report).catch(() => undefined)
      if (!ownedHome) await rm(home, { recursive: true, force: true })
      if (ownedEmpty) await rm(emptyDir, { recursive: true, force: true })
    }
    try {
      if (realpathSync(cwd) !== cwd || realpathSync(report) !== report) throw new Error('invalid_project_worker_scope')
      const workerHome = '/tmp/worker-home'
      const agentHome = base.home ?? defaultAgentHome
      if (environment === 'tools' && !existsSync(agentHome)) throw new Error('tool_home_unavailable')
      await prepareWorkerHome(home, !observation && existsSync(agentHome) ? agentHome : undefined)
      const args = linuxProjectBwrapArgs({
        roots: directories.roots, runtime, reports, report, home, workerHome, cwd, scoped, agentHome, emptyDir, environment,
      })
      const options = { ...base, cwd: workspace, home, workerActivation: activation,
        sandboxCommand: linuxWorkerSandbox(args, agy, workerHome) }
      await probeBwrapSandbox(options, args)
      return { options, cleanup, scope: { cwd, reportScope, preparedReport: true, validate } }
    } catch (error) {
      await cleanup()
      throw error
    }
  }
}

export function linuxWorkerCache(launch: ReturnType<typeof linuxWorkerLauncher>, cache: ReturnType<typeof createSessionCache>,
  credentialHome: string, systemPromptAppend: string, mode: WorkerActivation['mode']) {
  return {
    purge: cache.purge,
    prepareWait({ cwd, reportScope, environment }: { cwd: string; reportScope: string; environment?: 'tools' | 'clean' }) {
      return launch({ cwd, reportScope, environment, ordinary: mode === 'scoped', observation: true })
    },
    ...(mode === 'scoped' && {
      prepareTemporary(scope: { cwd: string; reportScope: string }) { return launch({ ...scope, ordinary: true }) },
    }),
    async prepare(input: WorkerActivation) {
      if (input.role !== 'worker' || input.mode !== mode || input.credential !== 'remote-managed'
        || !isAllowedWorkbenchSystemPrompt(input.systemPromptAppend, systemPromptAppend)) throw new Error('worker_activation_mismatch')
      const { credential, reusable } = await cache.credential(credentialHome, false)
      if (input.sessionId && !reusable) throw new Error('worker_credentials_unconfirmed')
      const active = await cache.activate({ ...input, credential }, false)
      let release: Promise<boolean> | undefined
      try {
        const prepared = await launch({ ...input, activation: input, home: active.home })
        const snapshot = await cache.credential(active.home, false)
        if (snapshot.credential !== credential) {
          await prepared.cleanup()
          throw new Error('worker_credential_snapshot_changed')
        }
        return {
          ...prepared,
          store(sessionId?: string, preservePrevious = false) {
            return release ??= cache.credential(credentialHome, false)
              .then((current) => active.finish(current.credential === credential && reusable ? sessionId : undefined, preservePrevious && current.credential === credential && reusable),
                () => active.finish())
          },
          async cleanup() {
            await (release ??= active.finish(undefined, input.preserveSnapshot))
            await prepared.cleanup()
          },
        }
      } catch (error) {
        await active.finish(undefined, input.preserveSnapshot)
        throw error
      }
    },
  }
}
