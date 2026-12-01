import type { ModelUsageSink } from '../model-usage-types.ts'
import { randomBytes } from 'node:crypto'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { routerFingerprint, checkSeatbelt, macRouterProfile, prepareRouterCwd, readRouterAgentProfile, routerGatePath, routerHooksConfig } from '../acp/router-profile.ts'
import { RouterAcpExecutor } from '../acp/router-acp-executor.ts'
import type { RouterBoundary } from '../acp/router-acp-executor.ts'
import { ModelTierChannel } from '../acp/model-tier-channel.ts'
import type { LaunchOptions } from '../acp/process-launcher.ts'
import { launchManagedAcpProcess } from '../acp/process-launcher.ts'
import { defaultRouterCoordPort, vpsRouterSocket } from '../acp/scoped-router.ts'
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
  workerMode?: 'local' | 'vps'
  localMode?: boolean
  socket?: string
  port?: number
  brokerPort?: number
  reservedPorts?: readonly number[]
  model?: string
  thought?: string
  observe?: RouterCoordObserver
  observePrompt?: NonNullable<ConstructorParameters<typeof RouterAcpExecutor>[2]>['observePrompt']
  usageSink?: ModelUsageSink
  onTiming?: NonNullable<ConstructorParameters<typeof RouterAcpExecutor>[2]>['onTiming']
  onNegotiated?: NonNullable<ConstructorParameters<typeof RouterAcpExecutor>[2]>['onNegotiated']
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
      boundary = { ...profile, port: coord.port, async launch(signal) {
        const launch = await profile.prepare()
        try {
          signal.throwIfAborted()
          return await launchManagedAcpProcess(launch, options.registerProcess ?? (() => {}), options.unregisterProcess ?? (() => {}))
        } catch (error) {
          await profile.cleanup()
          throw error
        }
      } }
    } else {
      boundary = await vpsRouterBoundary({ ...settings, path: vpsRouterSocket })
    }
    const fingerprint = routerFingerprint([boundary.fingerprint, options.model ?? '', options.thought ?? 'medium'])
    if (verified?.trim() && verified.trim() !== fingerprint) throw new Error('router_signature_mismatch')
    return { boundary, coord, fingerprint }
  } catch (error) {
    await coord.close()
    throw error
  }
}

export async function verifiedGatewayRouter(options: RouterPlatform, verified: string | undefined, budget: MemoryBudget) {
  try {
    const { boundary, coord } = await prepareRouterChannel(options, verified)
    const reported = new Map<string, string>()
    const timed = new Set<string>()
    return modelRouter(boundary, coord, budget, {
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
    })
  } catch {
    process.stderr.write('Router ACP 隔离签收不可用\n')
    return undefined
  }
}

function modelRouter(boundary: RouterBoundary, coord: Awaited<ReturnType<typeof createRouterCoordServer>>,
  budget: MemoryBudget, options?: ConstructorParameters<typeof RouterAcpExecutor>[2]) {
  const channel = new ModelTierChannel(new RouterAcpExecutor(boundary, budget.reserveRouterResident, options), budget.backgroundRouterAllowed)
  const model: RouterModel = ({ usage, userText, context, coordination, signal, onDisconnected, text }) => {
    if (!coordination) return Promise.resolve('failed')
    return channel.execute({
      mode: 'coord', usage, blocks: context ? [...context.blocks] : [{ type: 'text', text: userText }],
      coordination, signal, onDisconnected, text,
    })
  }
  const guardedCoord: typeof coord = {
    ...coord,
    issue(task, signal, live, tool, disconnected) {
      return coord.issue(task, signal, () => channel.coordinating && live(), tool, disconnected)
    },
  }
  return { channel, coord: guardedCoord, model, verifier: modelIntentVerifier(channel) }
}

export async function fixtureGatewayRouter(directory: string, launch: LaunchOptions, budget: MemoryBudget,
  register: (path: string) => void, unregister: (path: string) => void, usageSink?: ModelUsageSink) {
  const cwd = await prepareRouterCwd(await realpath(directory))
  const home = join(directory, 'router-fixture-home')
  const agents = join(home, '.gemini/config/agents')
  await mkdir(agents, { recursive: true, mode: 0o700 })
  await Promise.all([
    writeFile(join(agents, 'hachimi-router.md'), readRouterAgentProfile(), { mode: 0o600 }),
    writeFile(join(agents, '../hooks.json'), routerHooksConfig(process.execPath, routerGatePath()), { mode: 0o600 }),
  ])
  const coord = await createRouterCoordServer()
  return modelRouter({
    cwd, port: coord.port, available: () => true,
    launch: () => launchManagedAcpProcess({
      ...launch, cwd, home, args: [...launch.args, '--include-default-customizations=false'],
      executorSocket: undefined, localScope: undefined,
    }, register, unregister),
    async cleanup() {},
  }, coord, budget, { usageSink })
}
