import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { routerFingerprint, checkSeatbelt, macRouterProfile } from '../acp/router-profile.ts'
import { RouterAcpExecutor } from '../acp/router-acp-executor.ts'
import type { RouterBoundary } from '../acp/router-acp-executor.ts'
import { launchManagedAcpProcess } from '../acp/process-launcher.ts'
import { defaultRouterCoordPort, vpsRouterSocket } from '../acp/scoped-router.ts'
import { validRouterCoordPort, vpsRouterBoundary } from '../acp/router-vps.ts'
import type { MemoryBudget } from './memory-budget.ts'
import { createRouterCoordServer } from './router-coord-server.ts'
import type { RouterCoordObserver } from './router-coord-server.ts'
import type { RouterModel } from './router-channel.ts'

export type RouterPlatform = {
  executable: string
  directory: string
  sourceHome?: string
  workerMode?: 'local' | 'vps'
  socket?: string
  port?: number
  brokerPort?: number
  reservedPorts?: readonly number[]
  model?: string
  thought?: string
  observe?: RouterCoordObserver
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
  const coord = await createRouterCoordServer({ port, proxyKey, observe: options.observe })
  const settings = { port: coord.port, executable: options.executable, proxyKey }
  try {
    let boundary: RouterBoundary & { fingerprint: string; systemPromptAppend?: string }
    if (mac) {
      const profile = await macRouterProfile({
        ...settings, dataDir: options.directory, sourceHome: options.sourceHome ?? homedir(),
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
    if (verified !== undefined && verified !== fingerprint) throw new Error('router_signature_mismatch')
    return { boundary, coord, fingerprint }
  } catch (error) {
    await coord.close()
    throw error
  }
}

export async function verifiedGatewayRouter(options: RouterPlatform, verified: string | undefined, budget: MemoryBudget) {
  if (!verified || !/^[a-f0-9]{64}$/u.test(verified)) return
  try {
    const { boundary, coord } = await prepareRouterChannel(options, verified)
    const executor = new RouterAcpExecutor(boundary, budget.reserveRouterResident, { ...options, systemPromptAppend: boundary.systemPromptAppend })
    const model: RouterModel = ({ userText, context, coordination, signal, onDisconnected, text }) => {
      if (!coordination) return Promise.resolve('failed')
      return executor.execute({
        blocks: context ? [...context.blocks] : [{ type: 'text', text: userText }],
        coordination, signal, onDisconnected, text,
      })
    }
    return { executor, coord, model }
  } catch {
    process.stderr.write('Router ACP 隔离签收不可用\n')
    return undefined
  }
}
