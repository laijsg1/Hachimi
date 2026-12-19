import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { validateLocalApnsUrl } from '../../../apps/server/src/push/apns.ts'

export { validateLocalApnsUrl }

const fakeEntry = new URL('../../fake-agy/src/main.ts', import.meta.url)
const serverEntry = fileURLToPath(new URL('../../../apps/server/src/http/main.ts', import.meta.url))

export async function createIsolation() {
  const root = await mkdtemp(join(tmpdir(), 'hachimi-'))
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const workspace = join(root, 'workspace')
  const gateDir = join(root, 'gates')
  const executable = join(bin, 'fake-agy')
  const database = join(root, 'hachimi.sqlite')
  const cleanup = () => rm(root, { recursive: true, force: true })
  try {
    await Promise.all([home, bin, workspace, gateDir].map((directory) => mkdir(directory)))
    await writeFile(executable, '#!' + process.execPath + '\nimport(' + JSON.stringify(fakeEntry.href) + ')\n', {
      mode: 0o700,
    })
    return { root, executable, workspace, gateDir, database, environment: { HOME: home, PATH: bin, LANG: 'C' }, cleanup }
  } catch (error) {
    await cleanup()
    throw error
  }
}

export type IsolatedServerOptions = {
  authToken?: string
  project?: { roots: string; runtime: string; io: string; data: string }
  clockFile?: string
  brokerPort?: number
  vncPort?: number
  desktopMcpUrl?: string
  port?: number
  gateDir?: string
  fakeAgy?: { scenarioPath: string; dumpPath: string; gateDir?: string }
  permissionLifetimeMs?: number
  routinePermissionLifetimeMs?: number
  workerSlots?: number
  workerMemoryBytes?: number
  workerAutoCompactIdleMs?: number
  routerEnabled?: boolean
  routerCacheIdleMs?: number
  routerCompactTimeoutMs?: number
  routerResidentReserveMiB?: number
  routerCompactThresholdTokens?: number
  vaultKeysPath?: string
  uploadQuotaBytes?: number
  heartbeat?: false | { intervalMs: number; activeHours?: string; dailyLimit?: number }
  onOutput?: (chunk: string) => void
  serverEntry?: URL
  serverArgs?: string[]
  composioBrokerUrl?: string
  sttBrokerUrl?: string
  sttBrokerRegistrationToken?: string
  fakeToolBudget?: number
  fakeLazyMcp?: boolean
  fakeWireLog?: string
  localMode?: boolean
  localDesktop?: boolean
  isolated?: boolean
  localAgyHome?: string
  requireAgyProfile?: boolean
  allowLan?: boolean
  ops?: { port: number; token: string; publicOrigin: string }
  auth?: { directory: string; state?: 'signed_in' | 'signed_out'; socket?: string; modes?: string; workerSocket?: string; delayMs?: number }
}

export async function startIsolatedServer(
  isolation: Awaited<ReturnType<typeof createIsolation>>, apnsUrl: string, options: IsolatedServerOptions = {},
) {
  const localApnsUrl = validateLocalApnsUrl(apnsUrl)
  const authToken = options.authToken ?? randomBytes(32).toString('base64url')
  const heartbeat = options.heartbeat || undefined
  const authScenario = options.auth && !options.fakeAgy ? join(isolation.root, 'auth-scenario.json') : undefined
  if (authScenario) await writeFile(authScenario, JSON.stringify({ steps: [] }))
  const fakeAgy = options.fakeAgy ?? (authScenario ? { scenarioPath: authScenario, dumpPath: join(isolation.root, 'auth-dump.json'), gateDir: isolation.gateDir } : undefined)
  const env: NodeJS.ProcessEnv = {
    ...isolation.environment,
    HACHIMI_ISOLATED: options.isolated === false ? undefined : '1',
    HACHIMI_WORKSPACE: isolation.workspace,
    HACHIMI_DATA_DIR: options.project?.data,
    HACHIMI_PROJECT_ROOTS: options.project?.roots,
    HACHIMI_PROJECT_EXECUTION_VERIFIED: options.project ? 'true' : undefined,
    HACHIMI_PROJECT_RUNTIME: options.project?.runtime,
    HACHIMI_TEST_PROJECT_IO: options.project?.io,
    HACHIMI_TEST_TASK_THREAD_CLOCK: options.clockFile,
    HACHIMI_DESKTOP_ENABLED: options.vncPort !== undefined || options.localDesktop === true ? 'true' : undefined,
    HACHIMI_WORKBENCH_DESKTOP_VERIFIED: options.desktopMcpUrl ? 'true' : undefined,
    HACHIMI_DESKTOP_MCP_URL: options.desktopMcpUrl,
    HACHIMI_VNC_TARGET: options.vncPort === undefined ? undefined : '127.0.0.1:' + options.vncPort,
    HACHIMI_PORT: String(options.port ?? 0),
    HACHIMI_BROKER_PORT: options.brokerPort?.toString(),
    HACHIMI_DATABASE: isolation.database,
    HACHIMI_AGY: isolation.executable,
    HACHIMI_LOCAL_MODE: options.localMode || (options.localDesktop === true && options.vncPort === undefined) ? '1' : undefined,
    HACHIMI_AGY_HOME: options.localAgyHome,
    FAKE_AGY_REQUIRE_PROFILE: options.requireAgyProfile ? '1' : undefined,
    HACHIMI_BIND_HOST: options.localMode && options.allowLan ? '0.0.0.0' : undefined,
    HACHIMI_ALLOW_LAN: options.localMode && options.allowLan ? '1' : undefined,
    HACHIMI_OPS_PORT: options.ops?.port.toString(),
    HACHIMI_VAULT_OPS_TOKEN: options.ops?.token,
    HACHIMI_PUBLIC_ORIGIN: options.ops?.publicOrigin,
    HACHIMI_AUTH_EXECUTOR_SOCKET: options.auth?.socket,
    HACHIMI_AGY_AUTH_MODES: options.auth?.modes,
    HACHIMI_WORKBENCH_EXECUTOR_SOCKET: options.auth?.workerSocket,
    HACHIMI_WORKBENCH_WORKER_VERIFIED: options.auth?.workerSocket ? 'true' : undefined,
    FAKE_AGY_AUTH_DIR: options.auth?.directory,
    FAKE_AGY_AUTH_STATE: options.auth ? options.auth.state ?? 'signed_out' : undefined,
    FAKE_AGY_AUTH_DELAY_MS: options.auth?.delayMs?.toString(),
    FAKE_AGY_LOGIN_FRAGMENTED: options.auth ? '1' : undefined,
    HACHIMI_AUTH_TOKEN: authToken,
    HACHIMI_MAX_WORKER_SLOTS: options.workerSlots?.toString(),
    HACHIMI_TEST_WORKER_MEMORY_BYTES: options.workerMemoryBytes?.toString(),
    HACHIMI_WORKER_AUTO_COMPACT_IDLE_MS: options.workerAutoCompactIdleMs?.toString(),
    HACHIMI_TEST_UPLOAD_QUOTA_BYTES: options.uploadQuotaBytes?.toString(),
    HACHIMI_VAULT_KEYS_PATH: options.vaultKeysPath,
    HACHIMI_ROUTER_MODEL_COORDINATION: options.routerEnabled?.toString(),
    HACHIMI_ROUTER_CACHE_IDLE_MS: options.routerCacheIdleMs?.toString(),
    HACHIMI_ROUTER_COMPACT_TIMEOUT_MS: options.routerCompactTimeoutMs?.toString(),
    HACHIMI_ROUTER_RESIDENT_RESERVE_MIB: options.routerResidentReserveMiB?.toString(),
    HACHIMI_ROUTER_COMPACT_THRESHOLD_TOKENS: options.routerCompactThresholdTokens?.toString(),
    HACHIMI_TEST_GATE_DIR: options.gateDir,
    HACHIMI_TEST_PERMISSION_TTL_MS: options.permissionLifetimeMs?.toString(),
    HACHIMI_TEST_ROUTINE_PERMISSION_TTL_MS: options.routinePermissionLifetimeMs?.toString(),
    FAKE_AGY_TOOL_BUDGET: options.fakeToolBudget?.toString(),
    FAKE_AGY_LAZY_MCP: options.fakeLazyMcp ? '1' : undefined,
    FAKE_AGY_WIRE_LOG: options.fakeWireLog,
    FAKE_AGY_SCENARIO: fakeAgy?.scenarioPath,
    FAKE_AGY_DUMP: fakeAgy?.dumpPath,
    FAKE_AGY_GATE_DIR: fakeAgy?.gateDir ?? isolation.gateDir,
    HACHIMI_COMPOSIO_BROKER_URL: options.composioBrokerUrl,
    HACHIMI_STT_BROKER_URL: options.sttBrokerUrl,
    HACHIMI_STT_BROKER_REGISTRATION_TOKEN: options.sttBrokerRegistrationToken,
    HACHIMI_APNS_URL: options.isolated === false ? undefined : localApnsUrl,
    HACHIMI_HEARTBEAT_ENABLED: options.heartbeat === false ? 'false' : heartbeat ? 'true' : undefined,
    HACHIMI_HEARTBEAT_ACTIVE_HOURS: heartbeat?.activeHours ?? '00:00-00:00',
    HACHIMI_HEARTBEAT_DAILY_LIMIT: heartbeat?.dailyLimit?.toString(),
    HACHIMI_TEST_HEARTBEAT_INTERVAL_MS: heartbeat?.intervalMs.toString(),
  }
  return startGatewayProcess(options.serverEntry ? fileURLToPath(options.serverEntry) : serverEntry, isolation.workspace,
    env, options.serverArgs, options.onOutput)
}

export async function startGatewayProcess(entry: string, cwd: string, env: NodeJS.ProcessEnv, args: string[] = [], onOutput?: (chunk: string) => void) {
  const authToken = env.HACHIMI_AUTH_TOKEN ?? ''
  const child = spawn(process.execPath, [entry, ...args], { cwd, env, stdio: ['ignore', 'pipe', onOutput ? 'pipe' : 'inherit'] })

  if (!child.stdout) throw new Error('隔离服务 stdout 不可用')
  if (onOutput) {
    child.stdout.on('data', (chunk: Buffer) => onOutput(chunk.toString('utf8')))
    child.stderr?.on('data', (chunk: Buffer) => onOutput(chunk.toString('utf8')))
  }

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  const stop = async (signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM', graceMs = 5000) => {
    if (child.exitCode !== null || child.signalCode !== null) return exited
    child.kill(signal)
    const deadline = setTimeout(() => child.kill('SIGKILL'), graceMs).unref()
    try { return await exited }
    finally { clearTimeout(deadline) }
  }

  const lines = createInterface({ input: child.stdout })
  const deadline = AbortSignal.timeout(15000)
  try {
    const ready = await new Promise<{ host: string; port: number }>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', () => reject(new Error('隔离服务未能启动')))
      lines.once('close', () => reject(new Error('隔离服务未输出就绪状态')))
      deadline.addEventListener('abort', () => reject(new Error('等待隔离服务启动超时')), { once: true })
      lines.once('line', (line) => {
        try {
          const address: unknown = JSON.parse(line)
          if (typeof address !== 'object' || address === null || !('host' in address) || typeof address.host !== 'string'
            || !('port' in address)
            || typeof address.port !== 'number' || !Number.isInteger(address.port)
            || address.port < 1 || address.port > 65535) throw new Error('隔离服务未提供端口')
          resolve({ host: address.host, port: address.port })
        } catch (error) {
          reject(error)
        }
      })
    })
    return { url: 'http://127.0.0.1:' + ready.port, port: ready.port, ready, authToken, exited, stop }
  } catch (error) {
    await stop()
    throw error
  } finally {
    lines.close()
  }
}

export async function runIsolatedCommand(command: string, args: string[], options: { env?: NodeJS.ProcessEnv; cwd?: string; input?: string; signal?: AbortSignal } = {}) {
  const child = spawn(command, args, {
    env: options.env ?? { PATH: process.env.PATH, LANG: 'C' },
    cwd: options.cwd,
    signal: options.signal,
    stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  })
  child.stdin?.on('error', () => undefined)
  child.stdin?.end(options.input)
  if (!child.stdout || !child.stderr) throw new Error('命令输出不可用')
  let output = ''
  let errors = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { errors += chunk })
  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  return { exitCode, output: output.trim(), errors: errors.trim() }
}

export function startIsolatedProcess(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string; onOutput?: (chunk: string) => void; pipeInput?: boolean } = {},
) {
  const child = spawn(command, args, {
    env: options.env ?? { PATH: process.env.PATH, LANG: 'C' },
    cwd: options.cwd,
    stdio: [options.pipeInput ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  })
  if (options.onOutput) {
    child.stdout?.on('data', (chunk: Buffer) => options.onOutput?.(chunk.toString('utf8')))
    child.stderr?.on('data', (chunk: Buffer) => options.onOutput?.(chunk.toString('utf8')))
  }
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  const stop = async (signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM', graceMs = 5000) => {
    if (child.exitCode !== null || child.signalCode !== null) return exited
    child.kill(signal)
    const deadline = setTimeout(() => child.kill('SIGKILL'), graceMs).unref()
    try { return await exited }
    finally { clearTimeout(deadline) }
  }
  return { child, exited, stop }
}
