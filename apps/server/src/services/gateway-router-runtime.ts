import type { ModelUsageSink } from '../model-usage-types.ts'
import type { GatewayOptions } from './gateway-options.ts'
import type { GatewaySessionCache } from './gateway-session-cache.ts'
import type { MemoryBudget } from './memory-budget.ts'
import { createRouterCoordServer } from './router-coord-server.ts'
import { fixtureGatewayRouter, verifiedGatewayRouter } from './gateway-router.ts'
import { socketRouterModel } from './router-model-socket.ts'

export async function gatewayRouterRuntime(config: {
  options: GatewayOptions; directory: string; localAgyHome?: string; isolated: boolean
  sessionCache: GatewaySessionCache; brokerPort: number; budget: MemoryBudget; usageSink: ModelUsageSink
  trackRouterPid(pid: number): () => void
  register(path: string): void; unregister(path: string): void
}) {
  const { options, directory, localAgyHome, isolated, sessionCache, budget, usageSink, register, unregister } = config
  const routerDisabled = process.env.HACHIMI_ROUTER_MODEL_COORDINATION === 'false' || options.routerCoordinationDisabled
  const executorSockets = [options.launch.executorSocket, options.workerSocket, options.desktopWorkerSocket, options.routerAcpSocket]
    .filter((path): path is string => Boolean(path))
  const externalRouter = routerDisabled ? undefined : options.routerModel
    ?? (options.routerSocket ? socketRouterModel(options.routerSocket, executorSockets) : undefined)
  const realRouter = !routerDisabled && !isolated && !externalRouter && options.routerVerified && options.routerEnabled !== false
    ? await verifiedGatewayRouter({
      executable: options.routerAcpSocket && options.launch.executable === 'agy' ? '/usr/local/bin/agy' : options.launch.executable,
      directory, trackRouterPid: config.trackRouterPid, sourceHome: localAgyHome ?? options.launch.home, registerProcess: register, unregisterProcess: unregister,
      workerMode: options.localWorker && options.localMode ? 'local' : options.workerSocket ? 'vps' : undefined,
      localMode: options.localMode && !isolated,
      socket: options.routerAcpSocket, port: options.routerCoordPort, brokerPort: config.brokerPort,
      reservedPorts: options.routerReservedPorts,
      model: options.routerModelPreference, thought: options.routerThoughtPreference,
      compactTimeoutMs: options.routerSessionCache?.compactTimeoutMs,
      idleMs: options.routerSessionCache?.idleMs,
      compactThresholdTokens: options.routerSessionCache?.compactThresholdTokens,
      compactInstructions: options.routerSessionCache?.compactInstructions,
      ...options.routerDiagnostics, failureObserver: options.failureObserver, allowRouter: () => sessionCache.allowRouter(options.routerAcpSocket ? 'socket' : 'local'), usageSink, cache: sessionCache.router, cacheAvailable: sessionCache.routerAvailable,
    }, options.routerFingerprint, budget) : undefined
  if (realRouter?.boundary.purge) await sessionCache.registerRouterPurge(realRouter.boundary.purge)
  const useFixtureRouter = !routerDisabled && options.routerEnabled && !externalRouter
  const fixtureRouter = options.launch.fakeAgy
    ? await fixtureGatewayRouter(directory, options.launch, budget, register, unregister, usageSink, sessionCache.router, sessionCache.routerAvailable, {
      ...options.routerSessionCache,
      ...options.routerDiagnostics,
      failureObserver: options.failureObserver,
    }) : undefined
  const inference = realRouter ?? fixtureRouter
  const foreground = realRouter ?? (useFixtureRouter ? fixtureRouter : undefined)
  if (foreground?.invalidate) sessionCache.registerRouterInvalidator(foreground.invalidate)
  const routerModel = externalRouter ?? foreground?.model
  const routerCoord = foreground?.coord ?? (externalRouter ? options.routerCoord ?? await createRouterCoordServer().catch(async (error: unknown) => {
    await Promise.allSettled([inference?.close(), inference?.coord.close()])
    throw error
  }) : undefined)
  async function closeRouter() {
    try { await inference?.close() }
    finally { await Promise.all([routerCoord?.close(), inference?.coord !== routerCoord && inference?.coord.close()]) }
  }
  const routerCachePlatform = foreground && { ...foreground.platform, holdResident: foreground.holdResident, hasResident: foreground.hasResident }
  return { executorSockets, inference, foreground, routerCachePlatform, routerModel, routerCoord, closeRouter }
}
