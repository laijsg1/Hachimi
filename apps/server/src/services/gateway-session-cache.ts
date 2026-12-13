import { invalidRouterScopes } from '../db/router-sessions.ts'
import { installRouterAmbientRevision } from '../db/router-ambient.ts'
import { workerMemoryPrivacyRevision } from '../db/memory-items.ts'
import { workerCacheSocket } from '../acp/executor-socket.ts'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareProjectExecution } from '../acp/project-execution.ts'
import { createSessionCache, prepareSessionCacheRoot } from '../acp/session-cache-home.ts'
import { workerGatePath, workerProfilePath } from '../acp/worker-home-profile.ts'
import { readWorkbenchPromptBody } from '../acp/local-profile.ts'
import type { openDatabase } from '../db/database.ts'
import { canRemoveChainWorkdir, finishPurgedBinding, invalidateSessionBindings, retireWorkerBindings, retireWorkerPrivacyBindings } from '../db/session-bindings.ts'
import { invalidateRouterCacheState } from '../db/session-recovery.ts'
import { untilRouterAbort } from './router-lifetime.ts'
import type { GatewayOptions } from './gateway-options.ts'
import { BrokerError } from './broker-http.ts'
import { removeWorkerReportDir } from './worker-attempt-environment.ts'

const removableChainReasons = new Set([
  'idle_timeout',
  'worker_idle_timeout',
  'memory_forgotten',
  'worker_privacy_changed',
  'worker_self_forget',
  'worker_account_changed',
  'worker_permissions_changed',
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
  const autoIdle = options.workerSessionCache?.autoCompactIdleMs ?? 30 * 60_000
  const maintenanceLimits = { ...limits, autoCompactIdleMs: autoIdle >= limits.idleMs - 5 * 60_000 ? 0 : autoIdle,
    autoCompactThresholdTokens: options.workerSessionCache?.autoCompactThresholdTokens ?? 60_000,
    autoCompactTimeoutMs: options.workerSessionCache?.autoCompactTimeoutMs ?? 30_000 }
  if (!Number.isSafeInteger(autoIdle) || autoIdle < 0 || ![maintenanceLimits.autoCompactTimeoutMs, maintenanceLimits.autoCompactThresholdTokens]
    .every(value => Number.isSafeInteger(value) && value > 0)) throw new Error('worker_auto_compact_limits_invalid')
  let stopMaintenance: (() => Promise<void>) | undefined
  let privacy = workerMemoryPrivacyRevision(db)
  let epoch = new AbortController()
  const users = new Set<Promise<void>>()
  let recheckRouterPrivacy: ((sessionId: string) => void) | undefined
  let remoteRouterDirty = false
  let purgeGeneration = 0
  let purgeFlight: Promise<void> | undefined
  let retryAfter = 0
  let failures = 0
  let remoteRouterPurge: ((scope?: string) => Promise<void>) | undefined
  const routerWatches = new Map<string, Set<() => void>>()
  const routerInvalidators = new Set<(homeScope?: string, reason?: string) => Promise<void>>()
  const restores = new Map<string, () => void>()
  let authGeneration: (() => string | undefined) | undefined
  let pruning: Promise<void> | undefined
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

  function markRouterDirty() {
    if (!remoteRouterPurge) return
    ++purgeGeneration
    remoteRouterDirty = true
  }

  function resetRemoteRouter() {
    if (purgeFlight) return purgeFlight
    if (!remoteRouterPurge || !remoteRouterDirty || Date.now() < retryAfter) return Promise.resolve()
    const generation = purgeGeneration
    const purge = remoteRouterPurge
    purgeFlight = Promise.resolve().then(() => purge()).then(() => {
      if (generation === purgeGeneration) remoteRouterDirty = false
      failures = 0
      retryAfter = 0
    }, () => {
      retryAfter = Date.now() + [5000, 15_000, 60_000][Math.min(failures++, 2)]!
      process.stderr.write('Router 远端库存尚待清理\n')
    }).finally(() => { purgeFlight = undefined })
    return purgeFlight
  }

  const chainLocks = new Map<string, Promise<void>>()
  async function withChainDirLock<T>(chainId: string, fn: () => Promise<T>) {
    const predecessor = chainLocks.get(chainId)
    const gate = Promise.withResolvers<void>()
    chainLocks.set(chainId, gate.promise)
    try {
      await predecessor
      return await fn()
    } finally {
      gate.resolve()
      if (chainLocks.get(chainId) === gate.promise) chainLocks.delete(chainId)
    }
  }

  async function cleanWorkerDirs(row: Record<string, unknown>, removeChainDir: boolean) {
    const chain = typeof row.chain_id === 'string' ? row.chain_id : undefined
    if (!chain) return
    const reports = new Set<string>()
    if (typeof row.report_scope === 'string') reports.add(row.report_scope)
    for (const { scope } of db.prepare(`
      SELECT coalesce(json_extract(target_json,'$.reportScope'), CASE WHEN attempt_no=1 THEN turn_id END) AS scope
      FROM session_deliveries WHERE home_scope=?
    `).all(String(row.home_scope))) if (typeof scope === 'string') reports.add(scope)
    for (const scope of reports) {
      if (scope !== chain) await removeWorkerReportDir(options.launch.cwd, scope)
    }
    if (removeChainDir && row.tool_profile !== 'project' && row.project_identity == null) {
      await removeWorkerReportDir(options.launch.cwd, chain)
    }
  }

  function pendingChainDirs(chainId: string) {
    return db.prepare(`SELECT * FROM session_bindings WHERE chain_id=? AND status='invalid'
      AND purged_at_ms IS NULL AND workdir_purged_at_ms IS NULL AND invalidation_reason IN
      ('memory_forgotten','worker_self_forget','worker_privacy_changed','worker_account_changed','worker_permissions_changed','agy_auth_changed','key_loss','backup_restore')
    `).all(chainId)
  }

  async function prepareChainDir<T>(chainId: string, turnId: string, ensure: () => Promise<void>, claim: () => T | undefined): Promise<T> {
    for (;;) {
      await cleanPendingChain(chainId, turnId)
      await ensure()
      // A privacy notification can invalidate a binding while filesystem operations are pending.
      if (pendingChainDirs(chainId).length) continue
      const result = claim()
      if (result !== undefined) return result
    }
  }

  async function cleanPendingChain(chainId: string, turnId: string) {
    const rows = pendingChainDirs(chainId)
    if (!rows.length) return
    try {
      if (!canRemoveChainWorkdir(db, chainId, turnId)) throw new Error('worker_chain_busy')
      for (const row of rows) {
        await cleanWorkerDirs(row, true)
        db.prepare('UPDATE session_bindings SET workdir_purged_at_ms=? WHERE home_scope=?').run(Date.now(), String(row.home_scope))
      }
    } catch { throw new BrokerError(503, '上一会话的草稿尚未清理') }
  }

  async function sweepWorkerRootDirs() {
    const workspaceRoot = await realpath(options.launch.cwd)
    const workerRoot = join(workspaceRoot, '.hachimi-worker')
    const rootStat = await lstat(workerRoot).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
      throw error
    })
    if (!rootStat) return
    if (!rootStat.isDirectory()) throw new Error('worker_directory_invalid')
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
    for (const { cwd } of db.prepare(`
      SELECT cwd FROM task_threads WHERE cwd IS NOT NULL
      UNION SELECT cwd FROM session_bindings WHERE tool_profile='project' OR project_identity IS NOT NULL
    `).all()) {
      if (typeof cwd === 'string' && cwd.startsWith(workerRoot + sep)) liveScopes.add(cwd.slice(workerRoot.length + 1).split(sep)[0]!)
    }
    let sweepError: unknown
    for (const entry of entries) {
      if (liveScopes.has(entry)) continue
      try {
        await withChainDirLock(entry, () => removeWorkerReportDir(options.launch.cwd, entry))
      } catch (error) {
        sweepError ??= error
      }
    }
    if (sweepError) throw sweepError
  }

  async function clear(reason: string, retirement?: Promise<unknown>) {
    epoch.abort('policy_invalidation')
    await stopMaintenance?.()
    invalidateSessionBindings(db, reason)
    markRouterDirty()
    const retired = await Promise.allSettled([retirement, pruning, invalidateResidents(undefined, reason === 'agy_auth_changed' ? 'router_identity_changed' : reason), ...users])
    for (const result of retired) if (result.status === 'rejected') throw result.reason
    const unpurged = db.prepare("SELECT * FROM session_bindings WHERE status='invalid' AND purged_at_ms IS NULL").all()
    const socketFor = (profile: unknown) => profile === 'project' ? options.projectSocket : options.workerSocket
    const workerSockets = new Set(remote)
    for (const row of unpurged) {
      const path = socketFor(row.tool_profile)
      if (path && row.chain_id && row.storage_backend === 'socket' && row.home_purged_at_ms === null) workerSockets.add(path)
    }
    const confirmedSockets = new Set<string>()
    const [workerHome, routerHome, , ...workerRemote] = await Promise.allSettled([local.purge(), router.purge(), resetRemoteRouter(),
      ...[...workerSockets].map(async (path) => {
        if (!await workerCacheSocket(path, 'purge')) throw new Error('worker_cache_remote_purge_failed')
        confirmedSockets.add(path)
        remote.add(path)
      })])
    const clearNow = Date.now()
    let cleanupError: unknown
    for (const result of [workerHome, routerHome, ...workerRemote]) {
      if (result.status === 'rejected') cleanupError ??= result.reason
    }
    for (const row of unpurged) {
      const homeScope = String(row.home_scope)
      const chainId = typeof row.chain_id === 'string' ? row.chain_id : null
      try {
        await withChainDirLock(chainId ?? homeScope, async () => {
          const localResult = chainId ? workerHome : routerHome
          const confirmed = row.storage_backend === 'socket' ? (chainId ? confirmedSockets.has(socketFor(row.tool_profile) ?? '') : Boolean(remoteRouterPurge) && !remoteRouterDirty) : localResult.status === 'fulfilled'
          if (confirmed && row.home_purged_at_ms === null) {
            db.prepare('UPDATE session_bindings SET home_purged_at_ms=? WHERE home_scope=?').run(clearNow, homeScope)
          }
          if (row.workdir_purged_at_ms === null) {
            await cleanWorkerDirs(row, true)
            db.prepare('UPDATE session_bindings SET workdir_purged_at_ms=? WHERE home_scope=?').run(clearNow, homeScope)
          }
          if (row.home_purged_at_ms !== null || confirmed) finishPurgedBinding(db, homeScope, clearNow)
          else if (chainId) throw new Error('worker_cache_home_purge_failed')
        })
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
  }
  function reset(reason: string, retirement?: Promise<unknown>) {
    resetting ??= clear(reason, retirement).finally(() => { epoch = new AbortController(); resetting = undefined })
    return resetting
  }
  async function resetRouter(reason: string) {
    if (resetting) await resetting
    markRouterDirty()
    await invalidateResidents(undefined, reason)
    invalidateRouterCacheState(db, reason)
    await Promise.all([router.purge(), resetRemoteRouter()])
  }

  async function scopedLaunch(port: number, deniedPorts: readonly number[], protectedPaths: readonly string[]) {
    if (process.platform !== 'darwin' || !(fake || options.localWorker) || options.workerSocket) return
    const localMac = Boolean(options.localMode && !options.isolated && !fake && process.platform === 'darwin')
    const fixture = options.launch.fakeAgy
    const fixtureRoot = fileURLToPath(new URL('../../../../', import.meta.url))
    const prepared = await prepareProjectExecution({
      base: options.launch, verified: true, ordinary: !localMac,
      ...(localMac && { localMode: true, roots: options.projectRoots ?? '/', allowedCwdRoot: join(realpathSync(options.launch.cwd), '.hachimi-worker') }),
      cacheRoot: local.root, credentialHome: sourceHome,
      brokerPort: port, deniedPorts,
      runtime: fixture && [fixtureRoot, dirname(fixture.scenarioPath), dirname(fixture.dumpPath)].map((path) => realpathSync(path)).join(':'),
      writableRuntime: fixture && [fixture.gateDir, dirname(fixture.dumpPath)],
      protectedPaths: localMac ? protectedPaths : [
        options.path, options.path + '-wal', options.path + '-shm', join(directory, 'workbench-home'), router.root, join(sourceHome, '.gemini', 'antigravity-cli'),
        ...(options.vaultKeysPath ? [options.vaultKeysPath] : []),
      ],
    })
    return prepared?.launch
  }

  function prune() {
    if (resetting) return Promise.resolve()
    checkRouterPrivacy()
    pruning ??= pruneOnce().finally(() => { pruning = undefined })
    return pruning
  }

  async function pruneOnce() {
    const now = Date.now()
    const tasks: (() => Promise<void>)[] = [
      ...invalidRouterScopes(db).filter(({ homeScope }) => !removed.has(homeScope) && !routerWatches.has(homeScope))
        .map(({ homeScope, backend }) => async () => {
          await invalidateResidents(homeScope)
          if (backend === 'socket') {
            if (!remoteRouterPurge || remoteRouterDirty) return
            await remoteRouterPurge(homeScope)
          } else await router.purge(homeScope)
          if (finishPurgedBinding(db, homeScope, now)) removed.add(homeScope)
        }),
      ...retireWorkerBindings(db, now - limits.idleMs).filter(({ homeScope }) => !removed.has(homeScope))
        .map(({ homeScope, backend, chainId }) => () => withChainDirLock(chainId ?? homeScope, async () => {
          const row = db.prepare("SELECT * FROM session_bindings WHERE home_scope=? AND status='invalid' AND purged_at_ms IS NULL").get(homeScope)
          if (!row) return
          if (row.home_purged_at_ms === null) {
            try {
              if (backend === 'local') await local.purge(homeScope)
              else {
                const path = row.tool_profile === 'project' ? options.projectSocket : options.workerSocket
                if (!path || !await workerCacheSocket(path, 'purge', homeScope)) throw new Error('worker_cache_remote_purge_failed')
              }
              db.prepare('UPDATE session_bindings SET home_purged_at_ms=? WHERE home_scope=?').run(now, homeScope)
            } catch {
              // Keep the HOME receipt pending. The directory can still be cleaned independently.
            }
          }
          if (row.workdir_purged_at_ms === null) {
            const removeChain = removableChainReasons.has(String(row.invalidation_reason))
            if (removeChain && !canRemoveChainWorkdir(db, chainId)) return
            await cleanWorkerDirs(row, removeChain)
            db.prepare('UPDATE session_bindings SET workdir_purged_at_ms=? WHERE home_scope=?').run(now, homeScope)
          }
          if (finishPurgedBinding(db, homeScope, now)) removed.add(homeScope)
        })),
    ]
    await runBounded(tasks, 4)
  }

  function checkRouterPrivacy() {
    for (const row of db.prepare("SELECT router_id, home_scope FROM session_bindings WHERE router_id IS NOT NULL AND status='ready'").all()) {
      recheckRouterPrivacy?.(String(row.router_id))
      const updated = db.prepare("SELECT status, invalidation_reason FROM session_bindings WHERE home_scope=?").get(String(row.home_scope))
      if (updated?.status !== 'ready') {
        void invalidateResidents(
          String(row.home_scope),
          typeof updated?.invalidation_reason === 'string' ? updated.invalidation_reason : undefined,
        )
      }
    }
    for (const watchers of routerWatches.values()) for (const recheck of [...watchers]) recheck()
  }

  return {
    maintenanceLimits, registerMaintenance(stop: () => Promise<void>) { stopMaintenance = stop },
    router, routerLimits, invalidateResidents, withChainDirLock, prepareChainDir,
    routerAvailable() { return !resetting && !epoch.signal.aborted },
    async registerRouterPurge(purge: (scope?: string) => Promise<void>) {
      remoteRouterPurge = purge
      markRouterDirty()
      await resetRemoteRouter()
    },
    registerRouterInvalidator(invalidate: (homeScope?: string, reason?: string) => Promise<void>) {
      routerInvalidators.add(invalidate)
      return () => routerInvalidators.delete(invalidate)
    },
    async allowRouter(backend: 'socket' | 'local') {
      if (epoch.signal.aborted) return false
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
    contextChanged(origin?: { homeScope?: string; minCreatedRevision?: number }) {
      const current = workerMemoryPrivacyRevision(db)
      if (privacy === current) return
      const affected = retireWorkerPrivacyBindings(db, privacy, origin)
      privacy = current
      const drained = affected.size ? stopMaintenance?.() : undefined
      checkRouterPrivacy()
      for (const scope of affected) restores.get(scope)?.()
      void Promise.resolve(drained).then(prune).catch(() => { process.stderr.write('Worker 会话库存清理失败\n') })
    },
    policyFingerprint() {
      const source = options.launch.executable
      const provider = statSync(source, { throwIfNoEntry: false })
      return [source, provider?.ino, provider?.mtimeMs, provider?.size, options.projectRoots, options.projectRuntime,
        'worker-real-home-gemini-dir-preferred-mode-v1', sourceHome, options.localMode, options.isolated, options.launch.preferredMode,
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
