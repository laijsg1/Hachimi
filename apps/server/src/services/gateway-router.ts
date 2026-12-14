import type { ModelUsageSink } from '../model-usage-types.ts'
import type { FailureDiagnosticObserver } from '../observability-types.ts'
import { randomBytes } from 'node:crypto'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { routerAgentDefinition, routerFingerprint, checkSeatbelt, macRouterProfile, prepareRouterCwd, routerGatePath, routerHooksConfig, zeroToolAgentProfile } from '../acp/router-profile.ts'
import { RouterAcpExecutor } from '../acp/router-acp-executor.ts'
import type { RouterBoundary } from '../acp/router-acp-executor.ts'
import { ModelTierChannel } from '../acp/model-tier-channel.ts'
import type { LaunchOptions } from '../acp/process-launcher.ts'
import { localRouterTransport } from '../acp/router-local-transport.ts'
import { createSessionCache, prepareSessionCacheRoot } from '../acp/session-cache-home.ts'
import { defaultRouterCoordPort, routerAgentArgs, routerAgentName, vpsRouterSocket, zeroToolAgentArgs, zeroToolAgentName } from '../acp/scoped-router.ts'
import { validRouterCoordPort, vpsRouterBoundary } from '../acp/router-vps.ts'
import type { MemoryBudget } from './memory-budget.ts'
import { createRouterCoordServer } from './router-coord-server.ts'
import type { RouterCoordObserver } from './router-coord-server.ts'
import { modelIntentVerifier } from './router-intent-guard.ts'
import type { RouterModel } from './router-channel.ts'

export type RouterPlatform = {
  executable: string
  directory: string
  sourceHome?: string
  cache?: ReturnType<typeof createSessionCache>
  allowRouter?: () => Promise<boolean>
  cacheAvailable?: () => boolean
  workerMode?: 'local' | 'vps'
  localMode?: boolean
  socket?: string
  port?: number
  brokerPort?: number
  reservedPorts?: readonly number[]
  model?: string
  thought?: string
  compactTimeoutMs?: number
  idleMs?: number
  compactThresholdTokens?: number
  compactInstructions?: string
  observe?: RouterCoordObserver
  observePrompt?: NonNullable<ConstructorParameters<typeof RouterAcpExecutor>[2]>['observePrompt']
  onError?: NonNullable<ConstructorParameters<typeof RouterAcpExecutor>[2]>['onError']
  failureObserver?: FailureDiagnosticObserver
  usageSink?: ModelUsageSink
  onTiming?: NonNullable<ConstructorParameters<typeof RouterAcpExecutor>[2]>['onTiming']
  onNegotiated?: NonNullable<ConstructorParameters<typeof RouterAcpExecutor>[2]>['onNegotiated']
  trackRouterPid?: (pid: number) => () => void
  registerProcess?: (path: string) => void
  unregisterProcess?: (path: string) => void
}

export async function prepareRouterChannel(options: RouterPlatform, verified?: string) {
  const mac = process.platform === 'darwin' && options.workerMode === 'local'
  const linux = process.platform === 'linux' && options.workerMode === 'vps' && options.socket === vpsRouterSocket
  const port = options.port ?? (linux ? defaultRouterCoordPort : 0)
  if ((!mac && !linux) || ((port !== 0 || linux)
    && (!validRouterCoordPort(port, options.brokerPort) || options.reservedPorts?.includes(port)))) {
    throw new Error('router_platform_unavailable')
  }
  const proxyKey = randomBytes(32).toString('hex')
  const deniedPorts = [...new Set([...(options.reservedPorts ?? []), ...(options.brokerPort ? [options.brokerPort] : [])])]
    .filter((value) => Number.isInteger(value) && value > 0 && value <= 65535)
  const coord = await createRouterCoordServer({ port, proxyKey, localMode: options.localMode ?? mac, observe: options.observe })
  const settings = { port: coord.port, executable: options.executable, proxyKey }
  try {
    let boundary: RouterBoundary & { fingerprint: string; systemPromptAppend?: string }
    if (mac) {
      const profile = await macRouterProfile({
        ...settings, dataDir: options.directory, sourceHome: options.sourceHome ?? homedir(), deniedPorts,
      })
      await checkSeatbelt(profile.cwd, options.directory, coord.port)
      const cache = options.cache ?? createSessionCache(await prepareSessionCacheRoot(options.directory, 'router'))
      boundary = { ...profile, port: coord.port, launch: localRouterTransport({
        cache, fake: false, prepare: async (home, mode) => ({ ...await profile.prepare(home, mode), trackWorkerPid: options.trackRouterPid }), cleanup: profile.cleanup,
        register: options.registerProcess ?? (() => {}), unregister: options.unregisterProcess ?? (() => {}),
      }), cleanup: async () => {} }
    } else {
      boundary = await vpsRouterBoundary({ ...settings, path: vpsRouterSocket })
    }
    const fingerprint = routerFingerprint([boundary.fingerprint, options.model ?? '', options.thought ?? 'medium'])
    if (verified?.trim() && verified.trim() !== fingerprint) throw new Error('router_signature_mismatch')
    const available = boundary.available
    boundary.available = () => (options.cacheAvailable?.() ?? true) && available()
    return { boundary, coord, fingerprint, backend: mac ? 'local' as const : 'socket' as const }
  } catch (error) {
    await coord.close()
    throw error
  }
}

export async function verifiedGatewayRouter(options: RouterPlatform, verified: string | undefined, budget: MemoryBudget) {
  try {
    const { boundary, coord, fingerprint, backend } = await prepareRouterChannel(options, verified)
    const reported = new Map<string, string>()
    const timed = new Set<string>()
    return { ...modelRouter(boundary, coord, budget, {
      ...options, systemPromptAppend: boundary.systemPromptAppend,
      onTiming(timing) {
        options.onTiming?.(timing)
        const { tier, mode, sessionSetupMs, promptMs } = timing
        const role = tier + '/' + mode
        if (timed.has(role)) return
        timed.add(role)
        process.stderr.write('Router ' + role + ' sessionSetupMs=' + Math.round(sessionSetupMs) + ' promptMs=' + Math.round(promptMs) + '\n')
      },
      onNegotiated(offer) {
        options.onNegotiated?.(offer)
        const { fallback, tier, model, thoughtLevel } = offer
        const safeLabel = (label: string | null) => label && /^[a-z0-9._-]{1,80}$/iu.test(label) ? label : 'unreported'
        const actual = safeLabel(model) + '/' + safeLabel(thoughtLevel) + (fallback.length ? ' (' + fallback.join(', ') + ')' : '')
        if (reported.get(tier) === actual) return
        reported.set(tier, actual)
        process.stderr.write('Router ' + tier + ': ' + actual + '\n')
      },
    }), platform: { ...boundary, fingerprint, backend } }
  } catch (error) {
    const code = error instanceof Error && /^[a-z0-9_]+$/iu.test(error.message)
      ? error.message
      : error instanceof Error && error.name === 'TimeoutError'
        ? 'router_handshake_timeout'
        : 'router_unavailable'
    process.stderr.write(`Router ACP 隔离签收不可用 (${code})\n`)
    return undefined
  }
}

function modelRouter(boundary: RouterBoundary, coord: Awaited<ReturnType<typeof createRouterCoordServer>>,
  budget: MemoryBudget, options?: ConstructorParameters<typeof RouterAcpExecutor>[2] & { failureObserver?: FailureDiagnosticObserver }) {
  let coordChannel!: ModelTierChannel
  const guardedCoord: typeof coord = {
    ...coord,
    issue(task, signal, live, tool, disconnected) {
      return coord.issue(task, signal, () => coordChannel.coordinating && live(), tool, disconnected)
    },
    openConnection(sessionId, disconnected) {
      const conn = coord.openConnection(sessionId, disconnected)
      return {
        server: conn.server,
        get live() { return conn.live },
        get lateCalls() { return conn.lateCalls },
        revoke: conn.revoke,
        attachTurn(task, signal, live, tool) {
          return conn.attachTurn(task, signal, () => coordChannel.coordinating && live(), tool)
        },
      }
    },
  }
  const coordExecutor = new RouterAcpExecutor(boundary, budget.reserveRouterResident, {
    ...options,
    coord: guardedCoord,
    idleMs: options?.idleMs ?? 30 * 60_000,
  })
  const microExecutor = new RouterAcpExecutor(boundary, budget.reserveRouterResident, {
    ...options,
    coord: undefined,
    idleMs: 15 * 60_000,
  })
  coordChannel = new ModelTierChannel(coordExecutor, budget.backgroundRouterAllowed, options?.failureObserver)
  const microChannel = new ModelTierChannel(microExecutor, budget.backgroundRouterAllowed, options?.failureObserver)
  const model: RouterModel = ({ usage, userText, context, coordination, turnLease, signal, onDisconnected, onResolved, onDiagnostic, continuation, locale, drain, beforePrompt, text }) => {
    if (!coordination && !turnLease) {
      onDiagnostic?.({ code: 'acp_protocol_error', detail: 'router_coord_server_missing', tier: 'neon', executorStatus: 'failed' })
      return Promise.resolve('failed')
    }
    return coordChannel.execute({
      mode: 'coord', usage, blocks: context ? [...context.blocks] : [{ type: 'text', text: userText }],
      coordination, turnLease, signal, onDisconnected, onResolved, onDiagnostic, continuation, locale, drain, beforePrompt, text,
    })
  }
  return {
    holdResident: coordExecutor.holdResident.bind(coordExecutor),
    hasResident: coordExecutor.hasResident.bind(coordExecutor),
    channel: coordChannel,
    microChannel,
    coord: guardedCoord,
    model,
    boundary,
    verifier: modelIntentVerifier(microChannel),
    invalidate: (homeScope?: string, reason?: string) => coordExecutor.invalidate(homeScope, reason),
    retire: async () => { await Promise.all([coordChannel.retire(), microChannel.retire()]) },
    close: async () => { await Promise.all([coordChannel.close(), microChannel.close()]) },
  }
}

export async function fixtureGatewayRouter(directory: string, launch: LaunchOptions, budget: MemoryBudget,
  register: (path: string) => void, unregister: (path: string) => void, usageSink?: ModelUsageSink,
  cache?: ReturnType<typeof createSessionCache>, available = () => true,
  cacheOptions?: Pick<RouterPlatform, 'idleMs' | 'compactTimeoutMs' | 'compactThresholdTokens' | 'compactInstructions' | 'failureObserver' | 'observePrompt' | 'onNegotiated' | 'onTiming' | 'observe'>) {
  directory = await realpath(directory)
  const cwd = await prepareRouterCwd(directory)
  const coord = await createRouterCoordServer()
  const boundary: RouterBoundary = {
    cwd, port: coord.port, available,
    launch: localRouterTransport({
      cache: cache ?? createSessionCache(await prepareSessionCacheRoot(directory, 'router')), fake: true, register, unregister,
      async prepare(home, mode) {
        const agents = join(home, '.gemini/config/agents')
        await mkdir(agents, { recursive: true, mode: 0o700 })
        await Promise.all([
          writeFile(join(agents, routerAgentName + '.md'), routerAgentDefinition(), { mode: 0o600 }),
          writeFile(join(agents, zeroToolAgentName + '.md'), zeroToolAgentProfile(), { mode: 0o600 }),
          writeFile(join(agents, '../hooks.json'), routerHooksConfig(process.execPath, routerGatePath()), { mode: 0o600 }),
        ])
        return { ...launch, cwd, home, args: [...launch.args, '--include-default-customizations=false', ...(mode === 'zero_tool' ? zeroToolAgentArgs : routerAgentArgs)],
          executorSocket: undefined, localScope: undefined }
      },
    }),
    async cleanup() {},
  }
  return { ...modelRouter(boundary, coord, budget, { usageSink, ...cacheOptions }),
    platform: { ...boundary, fingerprint: routerFingerprint([launch.executable, ...launch.args]), backend: 'local' as const } }
}
