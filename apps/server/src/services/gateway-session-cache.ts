import { expireRouterBindings, invalidRouterScopes } from '../db/router-sessions.ts'
import { installRouterAmbientRevision } from '../db/router-ambient.ts'
import { workerMemoryPrivacyRevision } from '../db/memory-items.ts'
import { workerCacheSocket } from '../acp/executor-socket.ts'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareProjectExecution } from '../acp/project-execution.ts'
import { createSessionCache, prepareSessionCacheRoot } from '../acp/session-cache-home.ts'
import { workerGatePath, workerProfilePath } from '../acp/worker-home-profile.ts'
import { readWorkbenchPromptBody } from '../acp/local-profile.ts'
import type { openDatabase } from '../db/database.ts'
import { invalidateSessionBindings, retireWorkerBindings, retireWorkerPrivacyBindings } from '../db/session-bindings.ts'
import { invalidateRouterCacheState } from '../db/session-recovery.ts'
import type { GatewayOptions } from './gateway-options.ts'

export async function gatewaySessionCache(db: ReturnType<typeof openDatabase>, directory: string, options: GatewayOptions) {
  const local = createSessionCache(await prepareSessionCacheRoot(directory, 'worker'))
  const router = createSessionCache(await prepareSessionCacheRoot(directory, 'router'))
  const sockets = [...new Set([options.workerSocket, options.projectSocket].filter((path): path is string => Boolean(path)))]
  const checked = await Promise.all(sockets.map(async (path) => {
    const supported = await workerCacheSocket(path, 'probe').catch(() => false)
    return supported ? [path] : []
  }))
  const remote = new Set(checked.flat())
  const removed = new Set<string>()
  const sourceHome = options.localAgyHome ?? options.launch.home ?? homedir()
  const fake = Boolean(options.launch.fakeAgy)
  installRouterAmbientRevision(db)
  const routerLimits = { idleMs: options.routerSessionCache?.idleMs ?? 60 * 60_000, contextTokens: options.routerSessionCache?.contextTokens ?? 100_000 }
  if (!Object.values(routerLimits).every((value) => Number.isSafeInteger(value) && value > 0)) throw new Error('router_session_cache_limits_invalid')
  const limits = { idleMs: options.workerSessionCache?.idleMs ?? 60 * 60_000, contextTokens: options.workerSessionCache?.contextTokens ?? 200_000 }
  if (!Object.values(limits).every((value) => Number.isSafeInteger(value) && value > 0)) throw new Error('worker_session_cache_limits_invalid')
  let privacy = workerMemoryPrivacyRevision(db)
  let epoch = new AbortController()
  const users = new Set<Promise<void>>()
  let recheckRouterPrivacy: ((sessionId: string) => void) | undefined
  let remoteRouterDirty = false
  let remoteRouterPurge: ((scope?: string) => Promise<void>) | undefined
  const routerWatches = new Map<string, () => void>()
  const restores = new Map<string, () => void>()
  let authGeneration: (() => string | undefined) | undefined
  let resetting: Promise<void> | undefined

  async function resetRemoteRouter() {
    if (!remoteRouterPurge || !remoteRouterDirty) return
    try {
      await remoteRouterPurge()
      remoteRouterDirty = false
    } catch {
      process.stderr.write('Router 远端库存尚待清理\n')
    }
  }

  async function clear(reason: string, retirement?: Promise<unknown>) {
    epoch.abort()
    await Promise.all([retirement, ...users])
    invalidateSessionBindings(db, reason)
    remoteRouterDirty = Boolean(remoteRouterPurge)
    await Promise.all([local.purge(), router.purge(), resetRemoteRouter(), ...[...remote].map(async (path) => {
      if (!await workerCacheSocket(path, 'purge')) throw new Error('worker_cache_remote_purge_failed')
    })])
    removed.clear()
    epoch = new AbortController()
  }
  function reset(reason: string, retirement?: Promise<unknown>) {
    resetting ??= clear(reason, retirement).finally(() => { resetting = undefined })
    return resetting
  }
  async function resetRouter(reason: string) {
    if (resetting) await resetting
    invalidateRouterCacheState(db, reason)
    remoteRouterDirty = Boolean(remoteRouterPurge)
    await Promise.all([router.purge(), resetRemoteRouter()])
  }

  async function scopedLaunch(port: number, deniedPorts: readonly number[]) {
    if (process.platform !== 'darwin' || !(fake || options.localWorker) || options.workerSocket) return
    const fixture = options.launch.fakeAgy
    const fixtureRoot = fileURLToPath(new URL('../../../../', import.meta.url))
    const prepared = await prepareProjectExecution({
      base: options.launch, verified: true, ordinary: true, cacheRoot: local.root, credentialHome: sourceHome,
      brokerPort: port, deniedPorts,
      runtime: fixture && [fixtureRoot, dirname(fixture.scenarioPath), dirname(fixture.dumpPath)].map((path) => realpathSync(path)).join(':'),
      writableRuntime: fixture && [fixture.gateDir, dirname(fixture.dumpPath)],
      protectedPaths: [
        options.path, options.path + '-wal', options.path + '-shm', join(directory, 'workbench-home'), router.root, join(sourceHome, '.gemini', 'antigravity-cli'),
        ...(options.vaultKeysPath ? [options.vaultKeysPath] : []),
      ],
    })
    return prepared?.launch
  }

  async function prune() {
    if (resetting) return
    const now = Date.now()
    checkRouterPrivacy()
    expireRouterBindings(db, now - routerLimits.idleMs, routerLimits.contextTokens)
    await Promise.all([
      ...invalidRouterScopes(db).filter(({ homeScope }) => !removed.has(homeScope) && !routerWatches.has(homeScope))
        .map(async ({ homeScope, backend }) => {
          if (backend === 'socket') {
            if (!remoteRouterPurge || remoteRouterDirty) return
            await remoteRouterPurge(homeScope)
          } else await router.purge(homeScope)
          removed.add(homeScope)
        }),
      ...retireWorkerBindings(db, now - limits.idleMs).filter(({ homeScope }) => !removed.has(homeScope))
        .map(async ({ homeScope, backend }) => {
          if (backend === 'local') await local.purge(homeScope)
          else {
            const socket = remote.values().next().value
            if (!socket || !await workerCacheSocket(socket, 'purge', homeScope)) throw new Error('worker_cache_remote_purge_failed')
          }
          removed.add(homeScope)
        }),
    ])
  }

  function checkRouterPrivacy() {
    if (!recheckRouterPrivacy) return
    for (const row of db.prepare("SELECT router_id FROM session_bindings WHERE router_id IS NOT NULL AND status='ready'").all()) {
      recheckRouterPrivacy(String(row.router_id))
    }
    for (const recheck of routerWatches.values()) recheck()
  }

  return {
    router, routerLimits,
    routerAvailable() { return !resetting && !epoch.signal.aborted },
    async registerRouterPurge(purge: (scope?: string) => Promise<void>) {
      remoteRouterPurge = purge
      remoteRouterDirty = true
      await resetRemoteRouter()
    },
    idleRouter(now: number) {
      if (resetting) return
      if (expireRouterBindings(db, now - routerLimits.idleMs, routerLimits.contextTokens)) {
        void prune().catch(() => { process.stderr.write('Router 会话库存清理失败\n') })
      }
    },
    async allowRouter(backend: 'socket' | 'local') {
      if (backend !== 'socket' || !remoteRouterDirty) return true
      await resetRemoteRouter()
      return !remoteRouterDirty
    },
    watchRouter(homeScope: string, recheck: () => void) {
      routerWatches.set(homeScope, recheck)
      return () => routerWatches.delete(homeScope)
    },
    registerRouterPrivacy(recheck: (sessionId: string) => void) { recheckRouterPrivacy = recheck },
    ambientChanged() {
      checkRouterPrivacy()
      void prune().catch(() => { process.stderr.write('Router 会话库存清理失败\n') })
    },
    watchResume(homeScope: string, revoke: () => void) {
      restores.set(homeScope, revoke)
      return () => restores.delete(homeScope)
    },
    contextChanged() {
      const current = workerMemoryPrivacyRevision(db)
      if (privacy === current) return
      privacy = current
      retireWorkerPrivacyBindings(db)
      checkRouterPrivacy()
      for (const revoke of restores.values()) revoke()
      void prune().catch(() => { process.stderr.write('Worker 会话库存清理失败\n') })
    },
    policyFingerprint() {
      const source = options.launch.executable
      const provider = statSync(source, { throwIfNoEntry: false })
      return [source, provider?.ino, provider?.mtimeMs, provider?.size, options.projectRoots, options.projectRuntime,
        options.launch.args, readFileSync(workerGatePath, 'utf8'), readFileSync(workerProfilePath, 'utf8')]
    },
    supportsRemote(path?: string) { return Boolean(path && remote.has(path)) },
    local, root: local.root, limits, scopedLaunch, reset, resetRouter,
    async begin() {
      if (resetting) await resetting
      const user = Promise.withResolvers<void>()
      users.add(user.promise)
      return {
        signal: epoch.signal,
        release() { users.delete(user.promise); user.resolve() },
      }
    },
    setAuthGeneration(reader: () => string | undefined) { authGeneration = reader },
    async identity(backend: 'local' | 'socket') {
      const identity = await local.credential(backend === 'local' ? sourceHome : undefined, fake, authGeneration?.())
      return backend === 'socket' ? { ...identity, credential: 'remote-managed', reusable: true } : identity
    },
    systemPromptAppend: options.localWorker || options.workerSocket || options.projectVerified ? await readWorkbenchPromptBody() : undefined,
    prune,
  }
}

export type GatewaySessionCache = Awaited<ReturnType<typeof gatewaySessionCache>>
