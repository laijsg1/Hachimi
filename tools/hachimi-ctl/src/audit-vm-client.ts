import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { runIsolatedCommand, startIsolatedProcess } from './isolated-process.ts'

export const DEFAULT_AUDIT_VM_PORTS = {
  gateway: 8787,
  ops: 18789,
  composioBroker: 28791,
  composioControl: 28792,
} as const

export type AuditVmPorts = {
  gateway: number
  ops: number
  composioBroker: number
  composioControl: number
}

export type AuditVmConfig = {
  host: string
  port?: number
  user?: string
  privateKeyPath: string
  knownHostsPath: string
  sshBinary?: string
}

export type AuditVmLease = {
  runId: string
  runAttempt: string
  leaseId: string
}

export type AuditVmStartRequest = AuditVmLease & {
  sha: string
}

export type AuditVmStartResponse = {
  ok: true
  runId: string
  runAttempt: string
  leaseId: string
  sha: string
  ports: AuditVmPorts
  opsToken: string
  composioControlToken: string
  ownerPairingBundle: string
  realRouterVerified: true
}

export type AuditVmStatusResponse = {
  active: boolean
  lease: {
    runId: string
    runAttempt: string
    leaseIdPrefix: string
    sha: string
    startedAt: string
  } | null
}

export type AuditVmStopResponse = {
  ok: true
  stopped?: boolean
  alreadyStopped?: boolean
  leaseId?: string
}

export type AuditTunnelOptions = {
  leaseId: string
  composioControlToken: string
  remotePorts?: Partial<AuditVmPorts>
  localPorts?: Partial<AuditVmPorts>
  readinessTimeoutMs?: number
  probeIntervalMs?: number
  onOutput?: (chunk: string) => void
  onUnexpectedExit?: (exit: { code: number | null; signal: NodeJS.Signals | null }) => void
}

export type AuditTunnelHandle = {
  localPorts: AuditVmPorts
  gatewayUrl: string
  opsUrl: string
  composioBrokerUrl: string
  composioControlUrl: string
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  close: () => Promise<void>
}

export type AuditVmClientDeps = {
  runCommand?: typeof runIsolatedCommand
  startProcess?: typeof startIsolatedProcess
  fetchImpl?: typeof fetch
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

const SHA_RE = /^[0-9a-f]{40}$/u
const RUN_ID_RE = /^[0-9]{1,20}$/u
const RUN_ATTEMPT_RE = /^[0-9]{1,6}$/u
const LEASE_ID_RE = /^[a-f0-9]{16,64}$/u
const LEASE_PREFIX_RE = /^[a-f0-9]{8,16}$/u
const PAIRING_BUNDLE_RE = /^hachimi-pair-v1:[A-Za-z0-9_-]+$/u
const SAFE_SSH_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.:_-]*$/u
const SAFE_SSH_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/u

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertPort(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`invalid_audit_port_${label}`)
  }
  return value
}

function assertSafePath(value: string, label: string): string {
  if (!value || /[\r\n\0]/u.test(value)) {
    throw new Error(`invalid_audit_path_${label}`)
  }
  return value
}

export function sanitizeSshError(stderr: string): string {
  const collapsed = stderr
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/giu, 'Bearer [REDACTED]')
    .replace(/hachimi-pair-v1:[A-Za-z0-9_-]+/gu, 'hachimi-pair-v1:[REDACTED]')
    .replace(/\b[A-Fa-f0-9]{32,}\b/gu, '[REDACTED_HEX]')
    .replace(/\s+/gu, ' ')
    .trim()
  if (collapsed.length <= 256) return collapsed
  return collapsed.slice(0, 253) + '...'
}

export function createAuditLeaseId(): string {
  return randomBytes(16).toString('hex')
}

export function validateAuditVmConfig(config: AuditVmConfig): {
  host: string
  port: number
  user: string
  privateKeyPath: string
  knownHostsPath: string
  sshBinary: string
} {
  const host = config.host.trim()
  if (!SAFE_SSH_HOST_RE.test(host)) throw new Error('invalid_audit_ssh_host')
  const user = (config.user ?? 'hachimi-ci-audit').trim()
  if (!SAFE_SSH_USER_RE.test(user)) throw new Error('invalid_audit_ssh_user')
  const port = assertPort(config.port ?? 22, 'ssh')
  const privateKeyPath = assertSafePath(config.privateKeyPath, 'privateKeyPath')
  const knownHostsPath = assertSafePath(config.knownHostsPath, 'knownHostsPath')
  const sshBinary = assertSafePath(config.sshBinary ?? 'ssh', 'sshBinary')
  return { host, port, user, privateKeyPath, knownHostsPath, sshBinary }
}

export function validateAuditLease(lease: AuditVmLease): void {
  if (!RUN_ID_RE.test(lease.runId)) throw new Error('invalid_audit_run_id')
  if (!RUN_ATTEMPT_RE.test(lease.runAttempt)) throw new Error('invalid_audit_run_attempt')
  if (!LEASE_ID_RE.test(lease.leaseId)) throw new Error('invalid_audit_lease_id')
}

export function validateAuditSha(sha: string): void {
  if (!SHA_RE.test(sha)) throw new Error('invalid_audit_sha')
}

export function buildAuditSshBaseArgs(config: AuditVmConfig): string[] {
  const validated = validateAuditVmConfig(config)
  return [
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `UserKnownHostsFile=${validated.knownHostsPath}`,
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'IdentitiesOnly=yes',
    '-i', validated.privateKeyPath,
    '-p', String(validated.port),
    `${validated.user}@${validated.host}`,
  ]
}

function parseLastJsonLine(output: string, context: string): Record<string, unknown> {
  const lines = output.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean)
  const last = lines.at(-1)
  if (!last) throw new Error(`${context}_empty_output`)
  let parsed: unknown
  try {
    parsed = JSON.parse(last)
  } catch {
    throw new Error(`${context}_invalid_json`)
  }
  if (!isRecord(parsed)) throw new Error(`${context}_unexpected_payload`)
  return parsed
}

function parsePorts(raw: unknown): AuditVmPorts {
  if (!isRecord(raw)) throw new Error('audit_vm_invalid_ports')
  return {
    gateway: assertPort(raw.gateway, 'gateway'),
    ops: assertPort(raw.ops, 'ops'),
    composioBroker: assertPort(raw.composioBroker, 'composioBroker'),
    composioControl: assertPort(raw.composioControl, 'composioControl'),
  }
}

export function parseAuditVmStartResponse(rawOutput: string, expected: AuditVmStartRequest): AuditVmStartResponse {
  const parsed = parseLastJsonLine(rawOutput, 'audit_vm_start')
  if (parsed.ok !== true) throw new Error('audit_vm_start_not_ok')
  if (parsed.realRouterVerified !== true) throw new Error('audit_vm_real_router_unverified')
  if (parsed.runId !== expected.runId || parsed.runAttempt !== expected.runAttempt
    || parsed.leaseId !== expected.leaseId || parsed.sha !== expected.sha) {
    throw new Error('audit_vm_start_lease_mismatch')
  }
  const ports = parsePorts(parsed.ports)
  if (typeof parsed.opsToken !== 'string' || parsed.opsToken.length < 16) {
    throw new Error('audit_vm_invalid_ops_token')
  }
  if (typeof parsed.composioControlToken !== 'string' || parsed.composioControlToken.length < 16) {
    throw new Error('audit_vm_invalid_composio_control_token')
  }
  if (typeof parsed.ownerPairingBundle !== 'string' || !PAIRING_BUNDLE_RE.test(parsed.ownerPairingBundle)
    || parsed.ownerPairingBundle.length > 2048) {
    throw new Error('audit_vm_invalid_owner_pairing_bundle')
  }
  return {
    ok: true,
    runId: expected.runId,
    runAttempt: expected.runAttempt,
    leaseId: expected.leaseId,
    sha: expected.sha,
    ports,
    opsToken: parsed.opsToken,
    composioControlToken: parsed.composioControlToken,
    ownerPairingBundle: parsed.ownerPairingBundle,
    realRouterVerified: true,
  }
}

export function parseAuditVmStatusResponse(rawOutput: string): AuditVmStatusResponse {
  const parsed = parseLastJsonLine(rawOutput, 'audit_vm_status')
  if (typeof parsed.active !== 'boolean') throw new Error('audit_vm_status_invalid_active')
  if (parsed.lease === null) {
    return { active: parsed.active, lease: null }
  }
  if (!isRecord(parsed.lease)) throw new Error('audit_vm_status_invalid_lease')
  const { runId, runAttempt, leaseIdPrefix, sha, startedAt } = parsed.lease
  if (typeof runId !== 'string' || typeof runAttempt !== 'string'
    || typeof leaseIdPrefix !== 'string' || !LEASE_PREFIX_RE.test(leaseIdPrefix)
    || typeof sha !== 'string' || typeof startedAt !== 'string') {
    throw new Error('audit_vm_status_invalid_lease_fields')
  }
  return {
    active: parsed.active,
    lease: { runId, runAttempt, leaseIdPrefix, sha, startedAt },
  }
}

export function parseAuditVmStopResponse(rawOutput: string): AuditVmStopResponse {
  const parsed = parseLastJsonLine(rawOutput, 'audit_vm_stop')
  if (parsed.ok !== true) throw new Error('audit_vm_stop_not_ok')
  return {
    ok: true,
    ...(typeof parsed.stopped === 'boolean' ? { stopped: parsed.stopped } : {}),
    ...(typeof parsed.alreadyStopped === 'boolean' ? { alreadyStopped: parsed.alreadyStopped } : {}),
    ...(typeof parsed.leaseId === 'string' ? { leaseId: parsed.leaseId } : {}),
  }
}

export async function startAuditVm(
  config: AuditVmConfig,
  request: AuditVmStartRequest,
  deps: AuditVmClientDeps = {},
): Promise<AuditVmStartResponse> {
  const validated = validateAuditVmConfig(config)
  validateAuditSha(request.sha)
  validateAuditLease(request)

  const runCommand = deps.runCommand ?? runIsolatedCommand
  const args = [
    ...buildAuditSshBaseArgs(config),
    `start ${request.sha} ${request.runId} ${request.runAttempt} ${request.leaseId}`,
  ]
  const result = await runCommand(validated.sshBinary, args)
  if (result.exitCode !== 0) {
    const safeErr = sanitizeSshError(result.errors)
    throw new Error(`audit_vm_start_failed (exit=${String(result.exitCode)})${safeErr ? `: ${safeErr}` : ''}`)
  }
  return parseAuditVmStartResponse(result.output, request)
}

export async function getAuditVmStatus(
  config: AuditVmConfig,
  deps: AuditVmClientDeps = {},
): Promise<AuditVmStatusResponse> {
  const validated = validateAuditVmConfig(config)
  const runCommand = deps.runCommand ?? runIsolatedCommand
  const args = [...buildAuditSshBaseArgs(config), 'status']
  const result = await runCommand(validated.sshBinary, args)
  if (result.exitCode !== 0) {
    const safeErr = sanitizeSshError(result.errors)
    throw new Error(`audit_vm_status_failed (exit=${String(result.exitCode)})${safeErr ? `: ${safeErr}` : ''}`)
  }
  return parseAuditVmStatusResponse(result.output)
}

export async function stopAuditVm(
  config: AuditVmConfig,
  lease: AuditVmLease,
  deps: AuditVmClientDeps = {},
): Promise<AuditVmStopResponse> {
  const validated = validateAuditVmConfig(config)
  validateAuditLease(lease)

  const runCommand = deps.runCommand ?? runIsolatedCommand
  const args = [
    ...buildAuditSshBaseArgs(config),
    `stop ${lease.runId} ${lease.runAttempt} ${lease.leaseId}`,
  ]
  const result = await runCommand(validated.sshBinary, args)
  if (result.exitCode !== 0) {
    const safeErr = sanitizeSshError(result.errors)
    throw new Error(`audit_vm_stop_failed (exit=${String(result.exitCode)})${safeErr ? `: ${safeErr}` : ''}`)
  }
  return parseAuditVmStopResponse(result.output)
}

function abortPromise(signal: AbortSignal): Promise<never> {
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
  }
  return new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
    }, { once: true })
  })
}

async function readJsonWithSignal(response: Response, signal: AbortSignal): Promise<unknown> {
  const aborted = abortPromise(signal)
  aborted.catch(() => undefined)
  return await Promise.race([response.json(), aborted])
}

async function probeTunnelReadiness(
  gatewayUrl: string,
  composioControlUrl: string,
  composioControlToken: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<{ ready: true } | { ready: false; reason: string }> {
  try {
    const gwRes = await fetchImpl(`${gatewayUrl}/health`, { signal })
    if (!gwRes.ok) return { ready: false, reason: `gateway_health_http_${gwRes.status}` }
    const gwJson = await readJsonWithSignal(gwRes, signal)
    if (!isRecord(gwJson) || gwJson.status !== 'ok') {
      return { ready: false, reason: 'gateway_health_payload_invalid' }
    }
  } catch (error) {
    return { ready: false, reason: `gateway_health_error:${error instanceof Error ? error.message : String(error)}` }
  }

  try {
    const mockRes = await fetchImpl(`${composioControlUrl}/__mock/health`, {
      headers: { authorization: `Bearer ${composioControlToken}` },
      signal,
    })
    if (!mockRes.ok) return { ready: false, reason: `composio_mock_health_http_${mockRes.status}` }
    const mockJson = await readJsonWithSignal(mockRes, signal)
    if (!isRecord(mockJson) || mockJson.ok !== true) {
      return { ready: false, reason: 'composio_mock_health_payload_invalid' }
    }
  } catch (error) {
    return { ready: false, reason: `composio_mock_health_error:${error instanceof Error ? error.message : String(error)}` }
  }

  return { ready: true }
}

function isTunnelReadyAck(line: string, expectedLeaseId: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.startsWith('{')) return false
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isRecord(parsed)
      && parsed.ok === true
      && parsed.tunnelReady === true
      && parsed.leaseId === expectedLeaseId
  } catch {
    return false
  }
}

export async function openAuditTunnel(
  config: AuditVmConfig,
  options: AuditTunnelOptions,
  deps: AuditVmClientDeps = {},
): Promise<AuditTunnelHandle> {
  const validated = validateAuditVmConfig(config)
  if (!LEASE_ID_RE.test(options.leaseId)) throw new Error('invalid_audit_lease_id')
  if (!options.composioControlToken || options.composioControlToken.length < 16) {
    throw new Error('invalid_audit_composio_control_token')
  }

  const remotePorts: AuditVmPorts = {
    gateway: assertPort(options.remotePorts?.gateway ?? DEFAULT_AUDIT_VM_PORTS.gateway, 'remote.gateway'),
    ops: assertPort(options.remotePorts?.ops ?? DEFAULT_AUDIT_VM_PORTS.ops, 'remote.ops'),
    composioBroker: assertPort(options.remotePorts?.composioBroker ?? DEFAULT_AUDIT_VM_PORTS.composioBroker, 'remote.composioBroker'),
    composioControl: assertPort(options.remotePorts?.composioControl ?? DEFAULT_AUDIT_VM_PORTS.composioControl, 'remote.composioControl'),
  }
  const localPorts: AuditVmPorts = {
    gateway: assertPort(options.localPorts?.gateway ?? remotePorts.gateway, 'local.gateway'),
    ops: assertPort(options.localPorts?.ops ?? remotePorts.ops, 'local.ops'),
    composioBroker: assertPort(options.localPorts?.composioBroker ?? remotePorts.composioBroker, 'local.composioBroker'),
    composioControl: assertPort(options.localPorts?.composioControl ?? remotePorts.composioControl, 'local.composioControl'),
  }

  const args = [
    '-T',
    '-L', `127.0.0.1:${localPorts.gateway}:127.0.0.1:${remotePorts.gateway}`,
    '-L', `127.0.0.1:${localPorts.ops}:127.0.0.1:${remotePorts.ops}`,
    '-L', `127.0.0.1:${localPorts.composioBroker}:127.0.0.1:${remotePorts.composioBroker}`,
    '-L', `127.0.0.1:${localPorts.composioControl}:127.0.0.1:${remotePorts.composioControl}`,
    ...buildAuditSshBaseArgs(config),
    `tunnel ${options.leaseId}`,
  ]

  const startProcess = deps.startProcess ?? startIsolatedProcess
  const fetchImpl = deps.fetchImpl ?? fetch
  const sleepFn = deps.sleep ?? (async (ms: number, signal?: AbortSignal) => {
    await delay(ms, undefined, { signal })
  })

  let stderrTail = ''
  let stdoutLineBuf = ''
  const tunnelReadyDeferred = Promise.withResolvers<void>()
  const spawnErrorDeferred = Promise.withResolvers<Error>()

  const feedStdoutChunk = (chunk: string) => {
    stdoutLineBuf += chunk
    const lines = stdoutLineBuf.split(/\r?\n/u)
    stdoutLineBuf = lines.pop() ?? ''
    for (const line of lines) {
      if (isTunnelReadyAck(line, options.leaseId)) {
        tunnelReadyDeferred.resolve()
      }
    }
  }

  let hasSeparateStdout = false
  const proc = startProcess(validated.sshBinary, args, {
    onOutput(chunk) {
      if (!hasSeparateStdout) {
        feedStdoutChunk(chunk)
      }
      stderrTail = (stderrTail + chunk).slice(-1024)
      options.onOutput?.(chunk)
    },
  })

  // Handle spawn errors (e.g., ENOENT) immediately so Node never emits an uncaught 'error' event.
  const childEmitter = proc.child as {
    on?: (event: string, listener: (...args: unknown[]) => void) => unknown
    stdout?: { on?: (event: string, listener: (chunk: Buffer | string) => void) => unknown } | null
    stderr?: { on?: (event: string, listener: (chunk: Buffer | string) => void) => unknown } | null
  } | undefined

  if (typeof childEmitter?.on === 'function') {
    childEmitter.on('error', (err: unknown) => {
      const errorObj = err instanceof Error ? err : new Error(String(err))
      spawnErrorDeferred.resolve(errorObj)
    })
  }
  if (typeof childEmitter?.stdout?.on === 'function') {
    hasSeparateStdout = true
    childEmitter.stdout.on('data', (chunk: Buffer | string) => {
      feedStdoutChunk(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
    })
  }
  if (typeof childEmitter?.stderr?.on === 'function') {
    childEmitter.stderr.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      stderrTail = (stderrTail + text).slice(-1024)
    })
  }

  const gatewayUrl = `http://127.0.0.1:${localPorts.gateway}`
  const opsUrl = `http://127.0.0.1:${localPorts.ops}`
  const composioBrokerUrl = `http://127.0.0.1:${localPorts.composioBroker}`
  const composioControlUrl = `http://127.0.0.1:${localPorts.composioControl}`

  let closing = false
  let ready = false
  const readinessTimeoutMs = options.readinessTimeoutMs ?? 20_000
  const probeIntervalMs = options.probeIntervalMs ?? 250

  // Single deadline-driven AbortController governs tunnelReady ack, fetch(), body reads, and backoff sleeps.
  const deadlineController = new AbortController()
  const deadlineTimer = setTimeout(() => {
    deadlineController.abort(new Error('audit_tunnel_readiness_timeout'))
  }, readinessTimeoutMs).unref()

  const state: {
    tunnelExited?: { code: number | null; signal: NodeJS.Signals | null }
    spawnErr?: Error
  } = {}

  const earlyExitPromise = proc.exited.then((exit) => {
    state.tunnelExited = exit
    if (!ready) {
      deadlineController.abort(new Error('audit_tunnel_exited_early'))
    } else if (!closing) {
      options.onUnexpectedExit?.(exit)
    }
    return exit
  })
  const spawnErrorPromise = spawnErrorDeferred.promise.then((err) => {
    state.spawnErr = err
    if (!ready) {
      deadlineController.abort(err)
    }
    return err
  })

  const deadlineAborted = abortPromise(deadlineController.signal)
  deadlineAborted.catch(() => undefined)

  const throwIfTunnelFailed = () => {
    if (state.spawnErr !== undefined) {
      throw new Error(`audit_tunnel_spawn_error: ${state.spawnErr.message}`)
    }
    if (state.tunnelExited !== undefined) {
      const safeErr = sanitizeSshError(stderrTail)
      throw new Error(
        `audit_tunnel_exited_early (code=${String(state.tunnelExited.code)}, signal=${String(state.tunnelExited.signal)})${safeErr ? `: ${safeErr}` : ''}`,
      )
    }
  }

  let lastReason = 'waiting_for_tunnel_ready_ack'

  try {
    // Step 1: Wait for remote tunnelReady acknowledgement matching leaseId BEFORE sending any HTTP probes or secrets.
    const ackOutcome = await Promise.race([
      tunnelReadyDeferred.promise.then(() => ({ kind: 'ack' as const })),
      spawnErrorPromise.then((err) => ({ kind: 'spawn_error' as const, err })),
      earlyExitPromise.then((exit) => ({ kind: 'exit' as const, exit })),
      deadlineAborted.catch(() => ({ kind: 'aborted' as const })),
    ])
    if (ackOutcome.kind === 'spawn_error') {
      throw new Error(`audit_tunnel_spawn_error: ${ackOutcome.err.message}`)
    }
    if (ackOutcome.kind === 'exit') {
      const safeErr = sanitizeSshError(stderrTail)
      throw new Error(
        `audit_tunnel_exited_early (code=${String(ackOutcome.exit.code)}, signal=${String(ackOutcome.exit.signal)})${safeErr ? `: ${safeErr}` : ''}`,
      )
    }
    throwIfTunnelFailed()
    if (ackOutcome.kind === 'aborted') {
      throw new Error(`audit_tunnel_readiness_timeout (${lastReason})`)
    }

    // Step 2: Run active HTTP readiness probes over forwarded loopback ports under the shared deadline signal.
    lastReason = 'not_probed'
    while (!deadlineController.signal.aborted) {
      throwIfTunnelFailed()
      const probeResult = await Promise.race([
        probeTunnelReadiness(gatewayUrl, composioControlUrl, options.composioControlToken, fetchImpl, deadlineController.signal)
          .then((res) => ({ kind: 'probe' as const, res })),
        spawnErrorPromise.then((err) => ({ kind: 'spawn_error' as const, err })),
        earlyExitPromise.then((exit) => ({ kind: 'exit' as const, exit })),
      ])
      if (probeResult.kind === 'spawn_error') {
        throw new Error(`audit_tunnel_spawn_error: ${probeResult.err.message}`)
      }
      if (probeResult.kind === 'exit') {
        const safeErr = sanitizeSshError(stderrTail)
        throw new Error(
          `audit_tunnel_exited_early (code=${String(probeResult.exit.code)}, signal=${String(probeResult.exit.signal)})${safeErr ? `: ${safeErr}` : ''}`,
        )
      }
      if (probeResult.res.ready) {
        ready = true
        break
      }
      lastReason = probeResult.res.reason
      if (deadlineController.signal.aborted) break
      const waitOutcome = await Promise.race([
        sleepFn(probeIntervalMs, deadlineController.signal)
          .then(() => ({ kind: 'slept' as const }))
          .catch(() => ({ kind: 'aborted' as const })),
        spawnErrorPromise.then((err) => ({ kind: 'spawn_error' as const, err })),
        earlyExitPromise.then((exit) => ({ kind: 'exit' as const, exit })),
      ])
      if (waitOutcome.kind === 'spawn_error') {
        throw new Error(`audit_tunnel_spawn_error: ${waitOutcome.err.message}`)
      }
      if (waitOutcome.kind === 'exit') {
        const safeErr = sanitizeSshError(stderrTail)
        throw new Error(
          `audit_tunnel_exited_early (code=${String(waitOutcome.exit.code)}, signal=${String(waitOutcome.exit.signal)})${safeErr ? `: ${safeErr}` : ''}`,
        )
      }
    }

    if (!ready) {
      throwIfTunnelFailed()
      throw new Error(`audit_tunnel_readiness_timeout (${lastReason})`)
    }
  } catch (error) {
    closing = true
    await proc.stop().catch(() => undefined)
    throw error
  } finally {
    clearTimeout(deadlineTimer)
  }

  return {
    localPorts,
    gatewayUrl,
    opsUrl,
    composioBrokerUrl,
    composioControlUrl,
    exited: proc.exited,
    async close() {
      closing = true
      await proc.stop()
    },
  }
}
