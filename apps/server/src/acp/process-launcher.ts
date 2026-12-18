import { localPromptUsage } from './prompt-usage.ts'
import type { PromptUsageSource } from './prompt-usage.ts'
import { execFileSync, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { appendFile, mkdtemp, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { launchSocketExecutor } from './executor-socket.ts'
import type { WorkerSocketScope } from './worker-cache-preface.ts'
import type { WorkerActivation } from './worker-cache-scope.ts'
import type { ScopedProject } from './scoped-executor.ts'
import { scopedWorkerWire } from './scoped-executor.ts'
import { loopbackNoProxy, proxyEnvironment, proxyKeys, registerMacProxyReader } from '../security/outbound-proxy.ts'
import { openWorkerLifetime } from './worker-lifetime.ts'

if (process.platform === 'darwin') {
  registerMacProxyReader(() => {
    try {
      return execFileSync('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8', timeout: 1000 })
    } catch {
      return undefined
    }
  })
}

const baseEnvKeys = ['PATH', 'HOME', 'LANG', 'FAKE_AGY_AUTH_DIR', 'FAKE_AGY_AUTH_STATE', 'FAKE_AGY_AUTH_DELAY_MS',
  'FAKE_AGY_LOGIN_FRAGMENTED', 'FAKE_AGY_REQUIRE_PROFILE'] as const
export const agyAcpArgs = ['acp', '--sandbox'] as const

export type LaunchOptions = {
  executable: string
  args: readonly string[]
  cwd: string
  preferredMode?: 'accept-edits' | 'auto'
  defaultModel?: string
  environment?: Partial<Record<typeof baseEnvKeys[number] | 'TMPDIR', string>>
  projectEnvironment?: NodeJS.ProcessEnv
  home?: string
  envHome?: string
  fakeAgy?: { scenarioPath: string; dumpPath: string; gateDir: string; toolBudget?: string; lazyMcp?: string; wireLog?: string }
  stderrLogPath?: string
  executorSocket?: string
  brokerPort?: number
  localScope?: { brokerPort?: number; workspace?: string; project?: ScopedProject }
  workerActivation?: WorkerActivation
  projectWorker?: boolean
  projectSocketScope?: WorkerSocketScope
  sandboxCommand?: { executable: string; args: readonly string[] }
  seatbeltProfile?: string
  routerProxy?: string
  trackWorkerPid?: (pid: number) => () => void
}

export function childEnvironment(options: LaunchOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  const source: NodeJS.ProcessEnv = options.environment ?? process.env
  for (const key of baseEnvKeys) {
    if (source[key] !== undefined) env[key] = source[key]
  }
  if (options.envHome !== undefined) env.HOME = options.envHome
  else if (options.home !== undefined) env.HOME = options.home
  if (options.seatbeltProfile || options.routerProxy) {
    env.PATH = options.projectWorker ? env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin' : '/usr/bin:/bin'
    env.TMPDIR = options.envHome === undefined ? options.home : source.TMPDIR ?? tmpdir()
    if (options.projectWorker && !options.projectEnvironment) env.GIT_CONFIG_NOSYSTEM = '1'
    if (!options.fakeAgy) {
      delete env.FAKE_AGY_AUTH_DIR
      delete env.FAKE_AGY_AUTH_STATE
      delete env.FAKE_AGY_AUTH_DELAY_MS
      delete env.FAKE_AGY_LOGIN_FRAGMENTED
      delete env.FAKE_AGY_REQUIRE_PROFILE
    }
  }

  Object.assign(env, options.projectEnvironment)
  const isolated = process.env.HACHIMI_ISOLATED === '1' || options.fakeAgy !== undefined
  for (const key of proxyKeys) delete env[key]
  if (!isolated && options.routerProxy) {
    env.HTTPS_PROXY = env.https_proxy = options.routerProxy
    env.HTTP_PROXY = env.http_proxy = options.routerProxy
    env.NO_PROXY = env.no_proxy = loopbackNoProxy()
  } else if (!isolated) {
    Object.assign(env, proxyEnvironment(process.env))
  }

  if (options.fakeAgy) {
    env.FAKE_AGY_SCENARIO = options.fakeAgy.scenarioPath
    env.FAKE_AGY_DUMP = options.fakeAgy.dumpPath
    env.FAKE_AGY_GATE_DIR = options.fakeAgy.gateDir
    if (options.fakeAgy.wireLog) env.FAKE_AGY_WIRE_LOG = options.fakeAgy.wireLog
    if (options.fakeAgy.toolBudget !== undefined) env.FAKE_AGY_TOOL_BUDGET = options.fakeAgy.toolBudget
    if (options.fakeAgy.lazyMcp !== undefined) env.FAKE_AGY_LAZY_MCP = options.fakeAgy.lazyMcp
  }
  return env
}

function isErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

function stopProcessGroup(pid: number | undefined) {
  if (!pid) return
  try {
    process.kill(-pid, 'SIGKILL')
  } catch (error) {
    if (isErrorCode(error, 'ESRCH') || (process.platform === 'darwin' && isErrorCode(error, 'EPERM'))) {
      try { process.kill(pid, 'SIGKILL') } catch { /* already exited */ }
      return
    }
    throw error
  }
}

export function stopLiveProcessGroup(child: Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode' | 'kill'>) {
  const pid = child.pid
  if (!pid) return
  try {
    process.kill(-pid, 'SIGKILL')
  } catch (error) {
    if (isErrorCode(error, 'ESRCH')) return
    if (!isErrorCode(error, 'EPERM')) throw error
    if (child.exitCode !== null || child.signalCode !== null) return
    try {
      const sent = child.kill('SIGKILL')
      if (!sent && child.exitCode === null && child.signalCode === null) throw error
    } catch (killError) {
      if (isErrorCode(killError, 'ESRCH') || child.exitCode !== null || child.signalCode !== null) return
      throw killError
    }
  }
}

export function stopSupervisorGroup(child: Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode' | 'kill'>) {
  const pid = child.pid
  if (!pid) return
  try {
    process.kill(-pid, 'SIGKILL')
  } catch (error) {
    if (isErrorCode(error, 'ESRCH')) return
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch { /* best-effort supervisor cleanup */ }
    }
  }
}

function launchCommand(options: LaunchOptions) {
  if (options.sandboxCommand) return options.sandboxCommand
  const executable = options.seatbeltProfile ? '/usr/bin/sandbox-exec' : options.executable
  const args = options.seatbeltProfile ? ['-f', options.seatbeltProfile, options.executable, ...options.args] : options.args
  return { executable, args }
}

export function launchAcpProcess(options: LaunchOptions, processGroup = false) {
  const { executable, args } = launchCommand(options)
  const child = spawn(executable, args, {
    cwd: options.cwd,
    env: childEnvironment(options),
    shell: false,
    detached: processGroup,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  if (processGroup) child.once('exit', () => {
    // Surface post-exit cleanup failures through closed.error, like spawn failures.
    try { stopProcessGroup(child.pid) } catch (error) { child.emit('error', error) }
  })
  const captured = captureProcess(child, options.stderrLogPath, () => {
    if (processGroup) stopLiveProcessGroup(child)
    else child.kill('SIGKILL')
  })
  return { ...captured, terminate() { child.kill('SIGTERM') } }
}

function captureProcess(
  child: ChildProcess, stderrLogPath: string | undefined, terminate: () => void,
) {
  const { stdin, stdout, stderr } = child
  if (!stdin || !stdout || !stderr) throw new Error('执行器 stdio 不可用')
  let stderrBytes = 0
  let stderrPrefix = ''
  let spawnError: Error | undefined

  stderr.on('data', (chunk: Buffer) => {
    stderrBytes += chunk.length
    if (stderrPrefix.length < 4096) stderrPrefix += chunk.toString('utf8', 0, 4096 - stderrPrefix.length)
  })
  child.on('error', (error) => { spawnError = error })

  type Exit = { code: number | null; signal: NodeJS.Signals | null }
  const closed = Promise.withResolvers<Exit & { error?: Error; invalidModeFlag: boolean }>()
  let exit: Exit | undefined
  let stopping = false
  let reported = false

  async function reportExit({ code, signal }: Exit) {
    if (reported) return
    reported = true
    try {
      if (stderrLogPath && stderrBytes) {
        await appendFile(stderrLogPath, JSON.stringify({ stderrBytes }) + '\n', { mode: 0o600 })
      }
      const invalidModeFlag = /flags? provided but not defined: -mode\b/u.test(stderrPrefix)
      closed.resolve({ code, signal, error: spawnError, invalidModeFlag })
    } catch (error) {
      closed.reject(error)
    }
  }

  const finishStop = (exit: Exit) => {
    stdin.destroy()
    stdout.destroy()
    void reportExit(exit)
  }

  child.once('exit', (code, signal) => {
    exit = { code, signal }
    if (stopping) finishStop(exit)
  })
  child.once('close', (code, signal) => { void reportExit({ code, signal }) })

  return {
    stdin,
    stdout,
    stderr,
    closed: closed.promise,
    async stop(_retain?: boolean) {
      if (!stopping && !reported) {
        stopping = true
        if (exit) finishStop(exit)
        else {
          try {
            terminate()
          } catch (error) {
            stopping = false
            throw error
          }
        }
      }
      await closed.promise
    },
  }
}

export type ManagedAcpProcess = {
  stdin: Writable
  stdout: Readable
  stderr?: Readable
  usageSource?: PromptUsageSource
  closed: Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error; invalidModeFlag?: boolean }>
  disconnected?: Promise<void>
  stored: () => Promise<boolean>
  drained?: () => boolean
  stop(retain?: boolean): Promise<void>
}

export async function launchManagedAcpProcess(
  options: LaunchOptions, register: (path: string) => void, unregister: (path: string) => void,
): Promise<ManagedAcpProcess> {
  if (options.executorSocket) return launchSocketExecutor(options.executorSocket, options.projectSocketScope)
  const directory = await mkdtemp(join(tmpdir(), 'hachimi-worker-'))
  const path = join(directory, 'worker.sock')
  const environment = childEnvironment(options)
  const usageSource = localPromptUsage(options.home ?? environment.HOME)
  const supervisor = spawn(process.execPath, [fileURLToPath(import.meta.url), path], {
    cwd: options.cwd,
    env: environment,
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  })
  const launched = captureProcess(supervisor, options.stderrLogPath, () => { if (supervisor.connected) supervisor.disconnect() })
  let registered = false
  let untrackPid: (() => void) | undefined
  const onSupervisorMessage = (message: unknown) => {
    if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'worker_pid'
      && 'pid' in message && typeof message.pid === 'number') {
      untrackPid?.()
      untrackPid = options.trackWorkerPid?.(message.pid)
    }
  }
  supervisor.on('message', onSupervisorMessage)
  void launched.closed.finally(async () => {
    supervisor.off('message', onSupervisorMessage)
    untrackPid?.()
    untrackPid = undefined
    if (registered) unregister(path)
    await rmdir(directory).catch((error: unknown) => {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
    })
  }).catch(() => undefined)

  try {
    const ready = once(supervisor, 'message')
    await Promise.race([
      ready,
      launched.closed.then(() => { throw new Error('执行器监督进程启动失败') }),
    ])
    register(path)
    registered = true
    await new Promise<void>((resolve, reject) => {
      supervisor.send(launchCommand(options), (error) => {
        if (error) reject(error)
        else resolve()
      })
    })
    const { input, output } = scopedWorkerWire(
      options.localScope && (options.localScope.workspace ?? options.cwd),
      options.localScope?.brokerPort ?? options.brokerPort,
      options.localScope?.project,
      options.workerActivation,
    )
    input.on('error', () => { void launched.stop().catch(() => undefined) })
    launched.stdin.on('error', () => input.destroy())
    input.pipe(launched.stdin)
    if (output) {
      output.on('error', () => { void launched.stop().catch(() => undefined) })
      launched.stdout.pipe(output)
    }
    void launched.closed.then(() => input.destroy(), () => input.destroy())
    return { ...launched, stdin: input, stdout: output ?? launched.stdout, usageSource, drained: () => true, stored: () => Promise.resolve(false) }
  } catch (error) {
    await launched.stop()
    throw error
  }
}

function workerCommand(message: unknown): message is Pick<LaunchOptions, 'executable' | 'args'> {
  return typeof message === 'object' && message !== null && 'executable' in message && typeof message.executable === 'string'
    && 'args' in message && Array.isArray(message.args) && message.args.every((arg: unknown) => typeof arg === 'string')
}

async function superviseWorker(path: string) {
  const command = Promise.withResolvers<unknown>()
  let stopWorker = () => command.resolve(undefined)
  process.once('disconnect', () => stopWorker())
  process.once('message', command.resolve)
  const closeLifetime = await openWorkerLifetime(path)
  try {
    if (!process.connected) return
    process.send?.('ready', (error) => { if (error) stopWorker() })
    const config = await command.promise
    if (!process.connected || !workerCommand(config)) return
    const child = spawn(config.executable, config.args, {
      env: process.env,
      detached: true,
      stdio: ['inherit', 'inherit', 'inherit'],
    })
    if (child.pid && process.connected) process.send?.({ type: 'worker_pid', pid: child.pid })
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
    const stopGroup = () => stopSupervisorGroup(child)
    stopWorker = stopGroup
    child.once('error', () => { process.exitCode = 1 })
    child.once('exit', (code) => {
      process.exitCode = code ?? 1
      stopGroup()
    })
    await closed
  } finally {
    if (process.connected) process.disconnect()
    await closeLifetime()
    await rmdir(dirname(path))
  }
}

if (process.send && process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2]) {
  await superviseWorker(process.argv[2])
}

export type DesktopDaemonLaunchOptions = {
  socketPath: string
  stateDir: string
  lazy?: boolean
  executablePath?: string
  isolated?: boolean
}

const daemonBaseEnvKeys = ['PATH', 'HOME', 'LANG', 'TMPDIR'] as const

/** Builds a strictly minimal environment for the local desktop-daemon child process. */
export function desktopDaemonEnvironment(
  options: { isolated?: boolean } = {},
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of daemonBaseEnvKeys) {
    if (source[key] !== undefined) env[key] = source[key]
  }
  env.PATH ??= '/usr/bin:/bin:/usr/sbin:/sbin'
  env.TMPDIR ??= tmpdir()
  const isolated = options.isolated || source.HACHIMI_ISOLATED === '1'
  if (!isolated) {
    Object.assign(env, proxyEnvironment(source))
  }
  delete env.NODE_OPTIONS
  delete env.HACHIMI_AUTH_TOKEN
  delete env.HACHIMI_VAULT_OPS_TOKEN
  delete env.HACHIMI_VAULT_KEYS_PATH
  return env
}

export function resolveDesktopDaemonEntry(metaUrl = import.meta.url): string {
  const candidates = metaUrl.endsWith('.mjs')
    ? ['../desktop-daemon/cli.mjs', '../desktop-daemon/cli.ts']
    : ['../desktop-daemon/cli.ts', '../desktop-daemon/cli.mjs']
  for (const rel of candidates) {
    const resolved = fileURLToPath(new URL(rel, metaUrl))
    if (existsSync(resolved)) return resolved
  }
  return fileURLToPath(new URL(candidates[0]!, metaUrl))
}

/** Spawns the local desktop-daemon process over UDS with minimal environment isolation. */
export function launchDesktopDaemonProcess(options: DesktopDaemonLaunchOptions) {
  const entry = resolveDesktopDaemonEntry()
  const args = [
    entry,
    '--listen',
    `unix:${options.socketPath}`,
    '--state-dir',
    options.stateDir,
    options.lazy ? '--lazy' : '--launch',
    ...(options.executablePath ? ['--executable-path', options.executablePath] : []),
  ]
  const child = spawn(process.execPath, args, {
    env: desktopDaemonEnvironment({ isolated: options.isolated }),
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const captured = captureProcess(child, undefined, () => {
    child.kill('SIGKILL')
  })
  captured.stdin.end()
  return {
    pid: child.pid,
    stderr: captured.stderr,
    closed: captured.closed,
    terminate() {
      child.kill('SIGTERM')
    },
    async stop(graceTimeoutMs = 3_000) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM')
        const timer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL')
          }
        }, graceTimeoutMs)
        timer.unref()
        try {
          await captured.closed
        } finally {
          clearTimeout(timer)
        }
        return
      }
      await captured.closed
    },
  }
}

export function launchProvisionProcess(program: string, args: readonly string[], signal: AbortSignal) {
  return spawn(program, args, { signal, shell: false, stdio: ['pipe', 'pipe', 'ignore'] })
}

let cachedBwrapDisableUserns: boolean | undefined

export function bwrapSupportsDisableUserns(bwrapPath = '/usr/bin/bwrap'): boolean {
  if (cachedBwrapDisableUserns !== undefined && bwrapPath === '/usr/bin/bwrap') return cachedBwrapDisableUserns
  let help: string
  try {
    help = execFileSync(bwrapPath, ['--help'], { encoding: 'utf8', timeout: 2000 })
  } catch (error) {
    if (process.platform !== 'linux' && bwrapPath === '/usr/bin/bwrap'
      && error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return false
    }
    throw new Error('linux_bwrap_probe_failed')
  }
  const supported = help.includes('--disable-userns')
  if (bwrapPath === '/usr/bin/bwrap') cachedBwrapDisableUserns = supported
  return supported
}

export function sampleDarwinProcessRssBytes(pids: readonly number[]): number {
  const valid = pids.filter((pid) => Number.isSafeInteger(pid) && pid > 0)
  if (valid.length === 0) return 0
  try {
    const out = execFileSync('/bin/ps', ['-o', 'rss=', '-p', valid.join(',')], { encoding: 'utf8', timeout: 500 })
    let total = 0
    for (const line of out.split('\n')) {
      const kb = Number(line.trim())
      if (Number.isFinite(kb) && kb > 0) total += kb * 1024
    }
    return total
  } catch {
    return 0
  }
}
