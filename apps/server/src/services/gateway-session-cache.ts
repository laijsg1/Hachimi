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
  const limits = { idleMs: options.workerSessionCache?.idleMs ?? 60 * 60_000, contextTokens: options.workerSessionCache?.contextTokens ?? 200_000 }
  if (!Object.values(limits).every((value) => Number.isSafeInteger(value) && value > 0)) throw new Error('worker_session_cache_limits_invalid')
  let privacy = workerMemoryPrivacyRevision(db)
  let epoch = new AbortController()
  const users = new Set<Promise<void>>()
  const restores = new Map<string, () => void>()
  let authGeneration: (() => string | undefined) | undefined
  let resetting: Promise<void> | undefined

  async function clear(reason: string) {
    epoch.abort()
    await Promise.all(users)
    invalidateSessionBindings(db, reason)
    await Promise.all([local.purge(), router.purge(), ...[...remote].map(async (path) => {
      if (!await workerCacheSocket(path, 'purge')) throw new Error('worker_cache_remote_purge_failed')
    })])
    removed.clear()
    epoch = new AbortController()
  }
  function reset(reason: string) {
    resetting ??= clear(reason).finally(() => { resetting = undefined })
    return resetting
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
        options.path, options.path + '-wal', options.path + '-shm', join(directory, 'workbench-home'), join(sourceHome, '.gemini', 'antigravity-cli'),
        ...(options.vaultKeysPath ? [options.vaultKeysPath] : []),
      ],
    })
    return prepared?.launch
  }

  async function prune() {
    if (resetting) return
    await Promise.all(retireWorkerBindings(db, Date.now() - limits.idleMs).filter(({ homeScope }) => !removed.has(homeScope))
      .map(async ({ homeScope, backend }) => {
        if (backend === 'local') await local.purge(homeScope)
        else {
          const socket = remote.values().next().value
          if (!socket || !await workerCacheSocket(socket, 'purge', homeScope)) throw new Error('worker_cache_remote_purge_failed')
        }
        removed.add(homeScope)
      }))
  }

  return {
    watchResume(homeScope: string, revoke: () => void) {
      restores.set(homeScope, revoke)
      return () => restores.delete(homeScope)
    },
    contextChanged() {
      const current = workerMemoryPrivacyRevision(db)
      if (privacy === current) return
      privacy = current
      retireWorkerPrivacyBindings(db)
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
    local, root: local.root, limits, scopedLaunch, reset,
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
