import { invalidRouterScopes } from '../db/router-sessions.ts'
import { installRouterAmbientRevision } from '../db/router-ambient.ts'
import { workerMemoryPrivacyRevision } from '../db/memory-items.ts'
import { workerCacheSocket } from '../acp/executor-socket.ts'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareProjectExecution } from '../acp/project-execution.ts'
import { createSessionCache, prepareSessionCacheRoot } from '../acp/session-cache-home.ts'
import { workerGatePath, workerProfilePath } from '../acp/worker-home-profile.ts'
import { readWorkbenchPromptBody } from '../acp/local-profile.ts'
import type { openDatabase } from '../db/database.ts'
import { sessionCacheV4Version } from '../db/migration-session-cache-v4.ts'
import { canRemoveChainWorkdir, finishPurgedBinding, invalidateSessionBindings, retireWorkerBindings, retireWorkerPrivacyBindings } from '../db/session-bindings.ts'
import { invalidateRouterCacheState } from '../db/session-recovery.ts'
import { untilRouterAbort } from './router-lifetime.ts'
import type { GatewayOptions } from './gateway-options.ts'
import { removeWorkerReportDir } from './worker-attempt-environment.ts'

const removableChainReasons = new Set([
  'idle_timeout',
  'worker_idle_timeout',
  'memory_forgotten',
  'worker_privacy_changed',
  'agy_auth_changed',
  'key_loss',
  'worker_reset',
  'backup_restore',
  'anchor_corrupted',
])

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
  const routerLimits = {
    idleMs: options.routerSessionCache?.idleMs ?? 30 * 60_000,
    compactTimeoutMs: options.routerSessionCache?.compactTimeoutMs ?? 30_000,
    compactThresholdTokens: options.routerSessionCache?.compactThresholdTokens ?? 30_000,
    compactInstructions: options.routerSessionCache?.compactInstructions,
  }
  if (![routerLimits.idleMs, routerLimits.compactTimeoutMs, routerLimits.compactThresholdTokens].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new Error('router_session_cache_limits_invalid')
  }
  const limits = { idleMs: options.workerSessionCache?.idleMs ?? 60 * 60_000, contextTokens: options.workerSessionCache?.contextTokens ?? 200_000 }
  if (!Object.values(limits).every((value) => Number.isSafeInteger(value) && value > 0)) throw new Error('worker_session_cache_limits_invalid')
  let privacy = workerMemoryPrivacyRevision(db)
  let epoch = new AbortController()
  const users = new Set<Promise<void>>()
  let recheckRouterPrivacy: ((sessionId: string) => void) | undefined
  let remoteRouterDirty = false
  let remoteRouterPurge: ((scope?: string) => Promise<void>) | undefined
  const routerWatches = new Map<string, Set<() => void>>()
  const routerInvalidators = new Set<(homeScope?: string, reason?: string) => Promise<void>>()
  const restores = new Map<string, () => void>()
  let authGeneration: (() => string | undefined) | undefined
  let resetting: Promise<void> | undefined

  async function invalidateResidents(homeScope?: string, reason?: string) {
    await Promise.allSettled([...routerInvalidators].map((invalidate) => invalidate(homeScope, reason)))
  }

  async function runBounded(tasks: readonly (() => Promise<void>)[], concurrency = 4) {
    if (tasks.length === 0) return
    let index = 0
    await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
      while (index < tasks.length) {
        const task = tasks[index++]!
        await task().catch(() => undefined)
      }
    }))
  }

  async function resetRemoteRouter() {
    if (!remoteRouterPurge || !remoteRouterDirty) return
    try {
      await remoteRouterPurge()
      remoteRouterDirty = false
    } catch {
      process.stderr.write('Router 远端库存尚待清理\n')
    }
  }

  async function cleanWorkerDirs(
    reportScope: string | null,
    cwd: string,
    chainId: string | null,
    removeChainDir: boolean,
  ) {
    if (reportScope && reportScope !== chainId) {
      await removeWorkerReportDir(options.launch.cwd, reportScope)
    }
    if (!removeChainDir) return
    let workspaceRoot: string | undefined
    try { workspaceRoot = realpathSync(options.launch.cwd) }
    catch { return }
    if (dirname(cwd) === join(workspaceRoot, '.hachimi-worker')) {
      await removeWorkerReportDir(options.launch.cwd, basename(cwd))
    }
  }

  async function sweepWorkerRootDirs() {
    const workspaceRoot = await realpath(options.launch.cwd).catch(() => undefined)
    if (!workspaceRoot) return
    const workerRoot = join(workspaceRoot, '.hachimi-worker')
    const rootStat = await lstat(workerRoot).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
      throw error
    })
    if (!rootStat?.isDirectory()) return
    const entries = await readdir(workerRoot).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [] as string[]
      throw error
    })
    const liveScopes = new Set<string>()
    for (const row of db.prepare("SELECT chain_id FROM session_bindings WHERE chain_id IS NOT NULL AND status<>'invalid'").all()) {
      liveScopes.add(String(row.chain_id))
    }
    for (const row of db.prepare("SELECT id FROM turns WHERE execution_status IN ('running','cancelling')").all()) {
      liveScopes.add(String(row.id))
    }
    for (const row of db.prepare(`
      SELECT c.chain_id FROM task_chain_turns c JOIN turns t ON t.id=c.turn_id
      WHERE t.execution_status IN ('running','cancelling')
    `).all()) {
      liveScopes.add(String(row.chain_id))
    }
    let sweepError: unknown
    for (const entry of entries) {
      if (liveScopes.has(entry)) continue
      try {
        await removeWorkerReportDir(options.launch.cwd, entry)
      } catch (error) {
        sweepError ??= error
      }
    }
    if (sweepError) throw sweepError
  }

  async function clear(reason: string, retirement?: Promise<unknown>) {
    epoch.abort('policy_invalidation')
    await Promise.all([retirement, invalidateResidents(undefined, reason === 'agy_auth_changed' ? 'router_identity_changed' : reason), ...users])
    invalidateSessionBindings(db, reason)
    remoteRouterDirty = Boolean(remoteRouterPurge)
    await Promise.all([local.purge(), router.purge(), resetRemoteRouter(), ...[...remote].map(async (path) => {
      if (!await workerCacheSocket(path, 'purge')) throw new Error('worker_cache_remote_purge_failed')
    })])
    const clearNow = Date.now()
    const hasPurgedAtMs = Number(db.prepare('PRAGMA user_version').get()?.user_version) >= sessionCacheV4Version
    const unpurged = db.prepare(
      `SELECT home_scope, chain_id, report_scope, cwd FROM session_bindings WHERE status='invalid'${hasPurgedAtMs ? ' AND purged_at_ms IS NULL' : ''}`,
    ).all()
    let cleanupError: unknown
    for (const row of unpurged) {
      const homeScope = String(row.home_scope)
      const chainId = typeof row.chain_id === 'string' ? row.chain_id : null
      const reportScope = typeof row.report_scope === 'string' ? row.report_scope : null
      const cwd = String(row.cwd)
      try {
        await cleanWorkerDirs(reportScope, cwd, chainId, true)
        finishPurgedBinding(db, homeScope, clearNow)
      } catch (error) {
        cleanupError ??= error
      }
    }
    try {
      await sweepWorkerRootDirs()
    } catch (error) {
      cleanupError ??= error
    }
    if (cleanupError) throw cleanupError
    removed.clear()
    epoch = new AbortController()
  }
  function reset(reason: string, retirement?: Promise<unknown>) {
    resetting ??= clear(reason, retirement).finally(() => { resetting = undefined })
    return resetting
  }
  async function resetRouter(reason: string) {
    if (resetting) await resetting
    await invalidateResidents(undefined, reason)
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
    const tasks: (() => Promise<void>)[] = [
      ...invalidRouterScopes(db).filter(({ homeScope }) => !removed.has(homeScope) && !routerWatches.has(homeScope))
        .map(({ homeScope, backend }) => async () => {
          await invalidateResidents(homeScope)
          if (backend === 'socket') {
            if (!remoteRouterPurge || remoteRouterDirty) return
            await remoteRouterPurge(homeScope)
          } else await router.purge(homeScope)
          finishPurgedBinding(db, homeScope, now)
          removed.add(homeScope)
        }),
      ...retireWorkerBindings(db, now - limits.idleMs).filter(({ homeScope }) => !removed.has(homeScope))
        .map(({ homeScope, backend, reportScope, cwd, chainId, invalidationReason }) => async () => {
          if (backend === 'local') await local.purge(homeScope)
          else {
            const socket = remote.values().next().value
            if (!socket || !await workerCacheSocket(socket, 'purge', homeScope)) throw new Error('worker_cache_remote_purge_failed')
          }
          const removeChainDir = Boolean(invalidationReason && removableChainReasons.has(invalidationReason) && canRemoveChainWorkdir(db, chainId))
          await cleanWorkerDirs(reportScope, cwd, chainId, removeChainDir)
          finishPurgedBinding(db, homeScope, now)
          removed.add(homeScope)
        }),
    ]
    await runBounded(tasks, 4)
  }

  function checkRouterPrivacy() {
    for (const row of db.prepare("SELECT router_id, home_scope FROM session_bindings WHERE router_id IS NOT NULL AND status='ready'").all()) {
      recheckRouterPrivacy?.(String(row.router_id))
      const stillReady = db.prepare("SELECT 1 FROM session_bindings WHERE home_scope=? AND status='ready'").get(String(row.home_scope))
      if (!stillReady) void invalidateResidents(String(row.home_scope))
    }
    for (const watchers of routerWatches.values()) for (const recheck of [...watchers]) recheck()
  }

  return {
    router, routerLimits,
    routerAvailable() { return !resetting && !epoch.signal.aborted },
    async registerRouterPurge(purge: (scope?: string) => Promise<void>) {
      remoteRouterPurge = purge
      remoteRouterDirty = true
      await resetRemoteRouter()
    },
    registerRouterInvalidator(invalidate: (homeScope?: string, reason?: string) => Promise<void>) {
      routerInvalidators.add(invalidate)
      return () => routerInvalidators.delete(invalidate)
    },
    async allowRouter(backend: 'socket' | 'local') {
      if (backend !== 'socket' || !remoteRouterDirty) return true
      await resetRemoteRouter()
      return !remoteRouterDirty
    },
    watchRouter(homeScope: string, recheck: () => void) {
      const watchers = routerWatches.get(homeScope) ?? new Set<() => void>()
      watchers.add(recheck)
      routerWatches.set(homeScope, watchers)
      return () => {
        watchers.delete(recheck)
        if (!watchers.size && routerWatches.get(homeScope) === watchers) routerWatches.delete(homeScope)
      }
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
    async begin(signal?: AbortSignal) {
      if (resetting) await (signal ? untilRouterAbort(resetting, signal) : resetting)
      signal?.throwIfAborted()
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
