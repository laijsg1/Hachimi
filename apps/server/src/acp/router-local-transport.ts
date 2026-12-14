import { rm } from 'node:fs/promises'
import { launchManagedAcpProcess } from './process-launcher.ts'
import type { LaunchOptions } from './process-launcher.ts'
import type { RouterBoundary, RouterRound } from './router-acp-executor.ts'
import type { createSessionCache } from './session-cache-home.ts'
import { routerActivationSchema } from './router-cache-scope.ts'

export function localRouterTransport(options: {
  cache: ReturnType<typeof createSessionCache>
  fake: boolean
  prepare(home: string, mode: RouterRound['mode']): Promise<LaunchOptions>
  cleanup?(home?: string): Promise<void>
  register(path: string): void
  unregister(path: string): void
}): RouterBoundary['launch'] {
  return async (signal, mode, activation) => {
    const { cache, fake } = options
    const session = activation && mode === 'coord' ? await cache.activate(routerActivationSchema.parse(activation), fake) : undefined
    const home = session?.home ?? await cache.temporary()
    const seal = async (id?: string, preservePrevious?: boolean) => {
      await options.cleanup?.(home).catch(() => undefined)
      return session ? session.finish(id, preservePrevious) : rm(home, { recursive: true, force: true }).then(() => false)
    }
    try {
      const launch = await options.prepare(home, mode)
      signal.throwIfAborted()
      const transport = await launchManagedAcpProcess(launch, options.register, options.unregister)
      return { ...transport, seal, routerHome: launch.home ?? home }
    } catch (error) {
      try { await seal() }
      finally { await options.cleanup?.(home) }
      throw error
    }
  }
}
