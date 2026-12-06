import { randomUUID } from 'node:crypto'
import { agyAuthModeSchema } from '@hachimi/protocol'
import type { AgyAuthAttempt, AgyAuthMode, SessionConfig } from '@hachimi/protocol'
import { AuthExecutorError, createAuthExecutor } from '../acp/auth-executor.ts'
import type { AuthExecutorStatus } from '../acp/auth-executor.ts'
import { connectAuthSocket } from '../acp/auth-socket.ts'
import type { LaunchOptions } from '../acp/process-launcher.ts'
import type { AuthPrincipal } from './auth.ts'
import type { MemoryBudget } from './memory-budget.ts'
import { WorkbenchError } from './workbench-error.ts'

export type AgyAuthOptions = { socket?: string; direct?: boolean; modes?: AgyAuthMode[] }
const usageIntervalMs = 5 * 60_000
const idleRetryMs = 5000

export function agyAuthOptions(env: NodeJS.ProcessEnv): AgyAuthOptions {
  const socket = env.HACHIMI_AUTH_EXECUTOR_SOCKET
  const direct = Boolean(env.HACHIMI_AGY)
  const modes = env.HACHIMI_AGY_AUTH_MODES === undefined
    ? undefined
    : [...new Set(env.HACHIMI_AGY_AUTH_MODES.split(',').map((mode) => mode.trim()).filter(Boolean).map((mode) => agyAuthModeSchema.parse(mode)))]
  return { socket, direct, modes }
}

function requireOwner(principal: AuthPrincipal) {
  if (principal.role !== 'owner') throw new WorkbenchError(403, 'forbidden')
}

function startResponse({ id, mode, phase, expiresAtMs, authorizationUrl }: AgyAuthAttempt) {
  return { attemptId: id, mode, phase, expiresAtMs, authorizationUrl }
}

export function createAgyAuth(options: AgyAuthOptions, launch: LaunchOptions, localMode: boolean, dependencies: {
  preemptMaintenance?: () => Promise<void>
  revokeRouter?: () => Promise<void>
  budget: MemoryBudget; active: (id: string) => boolean; reset: () => Promise<void>; wake: () => void; onConfig: (config: SessionConfig, observedAtMs?: number) => void
}) {
  const executor = options.socket ? connectAuthSocket(options.socket) : options.direct ? createAuthExecutor(launch) : undefined
  const modes: AgyAuthMode[] = executor ? options.modes ?? (localMode || !options.socket ? ['browser', 'code'] : ['code']) : []
  const unavailable: AuthExecutorStatus = { state: 'unavailable', canLogout: false }
  const starts = new Map<string, Set<Promise<AgyAuthAttempt>>>()
  let revision: string | undefined
  let signedInId: string | undefined
  let refresh = Promise.resolve()
  let configProbe: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let usageTimer: ReturnType<typeof setTimeout> | undefined
  let watching = false
  let closed = false
  let watchUntil = 0

  function requireActive(id: string) {
    if (!dependencies.active(id)) throw new WorkbenchError(401, 'unauthorized')
  }

  function backend() {
    if (!executor) throw new WorkbenchError(503, 'executor_unavailable')
    return executor
  }

  async function handle<Result>(run: () => Promise<Result>) {
    try {
      return await run()
    } catch (error) {
      if (error instanceof WorkbenchError) throw error
      if (error instanceof AuthExecutorError && [400, 404, 409, 502, 503, 504].includes(error.code)) {
        throw new WorkbenchError(error.code, error.message)
      }
      throw new WorkbenchError(502, 'auth_executor_failed')
    }
  }

  function stopUsageRefresh() {
    clearTimeout(usageTimer)
    usageTimer = undefined
  }

  function scheduleUsageRefresh(delay: number) {
    if (!executor || closed || usageTimer) return
    const scheduled = setTimeout(async () => {
      let next = idleRetryMs
      if (dependencies.budget.isIdle() && !starts.size) {
        next = usageIntervalMs
        try {
          await executor.usage(true)
          const observedAtMs = Date.now()
          const status = await executor.status(undefined, false).catch(() => undefined)
          if (status?.config) await observe(status, observedAtMs)
        }
        catch (error) {
          if (error instanceof AuthExecutorError && error.message === 'agy_signed_out') next = 0
          else if (error instanceof AuthExecutorError && error.message === 'auth_busy') next = idleRetryMs
        }
      }
      if (usageTimer !== scheduled) return
      usageTimer = undefined
      if (next) scheduleUsageRefresh(next)
    }, delay).unref()
    usageTimer = scheduled
  }

  async function observe(status: AuthExecutorStatus, observedAtMs = Date.now()) {
    if (closed) return
    if (status.busy || status.state !== 'signed_in' || (status.revision && status.revision !== revision)) {
      signedInId = undefined
      stopUsageRefresh()
    }
    if (status.revision && status.revision !== revision) {
      revision = status.revision
      refresh = dependencies.reset().catch((error: unknown) => {
        if (revision === status.revision) revision = undefined
        throw error
      })
    }
    await refresh
    if (!closed && status.state === 'signed_in' && !status.busy) {
      signedInId ??= randomUUID()
      if (status.config) dependencies.onConfig(status.config, observedAtMs)
      scheduleUsageRefresh(0)
    }
  }

  function probeConfig() {
    if (!executor || closed) return Promise.resolve()
    const observedAtMs = Date.now()
    configProbe ??= executor.status().then((status) => observe(status, observedAtMs)).catch(() => undefined).finally(() => { configProbe = undefined })
    return configProbe
  }

  function watch(expiresAtMs = 0) {
    watchUntil = Math.max(watchUntil, expiresAtMs + 5000)
    if (closed || watching || Date.now() > watchUntil) return
    watching = true
    timer = setTimeout(async () => {
      let retry = true
      try {
        const status = await backend().status(undefined, false)
        await observe(status)
        if (!status.busy && status.state === 'signed_in' && !status.config) await probeConfig()
        retry = Boolean(status.busy || starts.size)
      } catch {
        retry = !closed
      } finally {
        watching = false
        if (retry) watch()
      }
    }, 250).unref()
  }

  async function cancelIfPresent(id: string) {
    const status = await backend().status(id, false)
    if (status.attempt && status.busy) await backend().cancel(status.attempt.id, id)
  }

  return {
    probeConfig,
    signedInGeneration: () => closed ? undefined : signedInId,
    ambientUsage: () => executor && !closed ? executor.usage(false) : Promise.resolve(undefined),
    async status(principal: AuthPrincipal) {
      const observedAtMs = Date.now()
      const current = executor ? await executor.status(principal.id).catch(() => unavailable) : unavailable
      await observe(current, observedAtMs)
      requireActive(principal.id)
      const { state, canLogout, version, busy, attempt } = current
      const canManage = principal.role === 'owner' && state !== 'unavailable'
      return { state, modes, canManage, canLogout: canManage && canLogout, version, busy, attempt }
    },
    async usage(principal: AuthPrincipal, forceRefresh: boolean) {
      if (principal.kind !== 'device' && !localMode) throw new WorkbenchError(403, 'forbidden')
      requireActive(principal.id)
      const transport = backend()
      const result = await handle(() => transport.usage(forceRefresh))
      if (forceRefresh && !closed) {
        const observedAtMs = Date.now()
        const status = await transport.status(undefined, false).catch(() => undefined)
        if (status?.config) await observe(status, observedAtMs).catch(() => undefined)
      }
      requireActive(principal.id)
      return result
    },
    async start(mode: AgyAuthMode, principal: AuthPrincipal) {
      requireOwner(principal)
      requireActive(principal.id)
      const transport = backend()
      if (!modes.includes(mode)) throw new WorkbenchError(400, 'auth_mode_unavailable')
      stopUsageRefresh()
      const pending = handle(() => transport.start(mode, principal.id))
      const owned = starts.get(principal.id) ?? new Set()
      owned.add(pending)
      starts.set(principal.id, owned)
      try {
        const attempt = await pending
        if (!dependencies.active(principal.id)) {
          await transport.cancel(attempt.id, principal.id).catch(() => undefined)
          requireActive(principal.id)
        }
        watch(attempt.expiresAtMs)
        return startResponse(attempt)
      } catch (error) {
        void probeConfig()
        throw error
      } finally {
        owned.delete(pending)
        if (!owned.size) starts.delete(principal.id)
      }
    },
    async complete(id: string, code: string, principal: AuthPrincipal) {
      requireOwner(principal)
      requireActive(principal.id)
      const attempt = await handle(() => backend().complete(id, code, principal.id))
      watch(attempt.expiresAtMs)
      requireActive(principal.id)
      return startResponse(attempt)
    },
    async cancel(id: string, principal: AuthPrincipal) {
      requireOwner(principal)
      requireActive(principal.id)
      await handle(() => backend().cancel(id, principal.id))
    },
    async logout(principal: AuthPrincipal) {
      requireOwner(principal)
      requireActive(principal.id)
      const transport = backend()
      await dependencies.preemptMaintenance?.()
      const release = dependencies.budget.reserveExclusive(Boolean(dependencies.revokeRouter))
      if (!release) throw new WorkbenchError(409, 'worker_busy')
      signedInId = undefined
      stopUsageRefresh()
      try {
        await dependencies.revokeRouter?.()
        await handle(() => transport.logout())
        const status = await transport.status(undefined, false).catch(() => unavailable)
        if (!status.revision) await dependencies.reset()
        else await observe(status)
      } catch (error) {
        void probeConfig()
        throw error
      } finally {
        release()
        dependencies.wake()
      }
    },
    async revoked(id: string) {
      if (!executor) return
      await cancelIfPresent(id).catch(() => undefined)
      const pending = starts.get(id)
      if (pending?.size) {
        await Promise.allSettled([...pending])
        await cancelIfPresent(id).catch(() => undefined)
      }
    },
    async close() {
      closed = true
      clearTimeout(timer)
      stopUsageRefresh()
      await executor?.close()
      await Promise.all([configProbe, refresh.catch(() => undefined)])
    },
  }
}
