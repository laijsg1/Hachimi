import type { RouterCoordConnection } from '../services/router-coord-server.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { RequestError } from '@agentclientprotocol/sdk'
import { randomUUID } from 'node:crypto'
import { runRouterPrompt } from './router-prompt.ts'
import type { RouterFallback } from './router-tier-negotiation.ts'
import { formatWorkbenchSystemPrompt } from './local-profile.ts'
import { readRouterPromptBody } from './router-profile.ts'
import { isAutoRoutableGeminiModel } from '../model-catalog.ts'
import { resolveModelTier } from '../observability-types.ts'
import { classifyRouterAcpError } from './failure-diagnostics.ts'
import { negotiateRouterModel, routerTierPreferences } from './router-tier-negotiation.ts'
import { zeroToolPrompt } from './scoped-router.ts'
import { observePrompt } from './prompt-observer.ts'
import { startRouterTransport } from './router-transport.ts'
import type { RouterProcess, RouterReservation } from './router-transport.ts'
import { createRouterResident } from './router-resident.ts'

export type { ActiveRound, RouterBoundary, RouterContinuation, RouterExecutorOptions, RouterResolvedModel, RouterRound, RouterSetup, RouterTransport, RouterTurnLease } from './router-round-types.ts'
import type { ActiveRound, RouterBoundary, RouterExecutorOptions, RouterRound } from './router-round-types.ts'

const defaultRouterCancelMs = 5_000

export class RouterAcpExecutor {
  private generation = 0
  private hot?: RouterProcess
  private round?: ActiveRound
  private execution?: Promise<'router_vps_purging' | 'completed' | 'cancelled' | 'failed' | 'interrupted_unknown'>
  private reset?: Promise<void>
  private closed = false
  private opened = new Set<string>()
  private readonly resident: ReturnType<typeof createRouterResident>

  private readonly boundary: RouterBoundary
  private readonly reserve: (evict: () => void, options?: { role?: 'coord' | 'micro' }) => RouterReservation | undefined
  private readonly options: RouterExecutorOptions
  private readonly systemPromptAppend: string

  constructor(boundary: RouterBoundary, reserve: (evict: () => void, options?: { role?: 'coord' | 'micro' }) => RouterReservation | undefined, options: RouterExecutorOptions = {}) {
    this.boundary = boundary
    this.reserve = reserve
    this.options = options
    this.systemPromptAppend = options.systemPromptAppend ?? readRouterPromptBody()
    this.resident = createRouterResident({
      options: this.options,
      getHot: () => this.hot,
      getStopping: () => this.retiring ?? this.reset,
      hasExecution: () => Boolean(this.execution),
      setRound: (round) => { this.round = round },
      stop: (proc) => this.stop(proc),
    })
  }

  available() {
    if (this.boundary.available()) return !this.closed && !this.retiring
    if (this.hot || this.execution) void this.invalidate().catch(() => undefined)
    return false
  }

  private stop(proc: RouterProcess) {
    proc.reservation?.update?.('retiring')
    if (this.hot === proc) {
      this.resident.clearIdle()
    }
    const round = this.hot === proc ? this.round : undefined
    proc.stop ??= Promise.resolve().then(async () => {
      if (proc.permissionSettled) {
        await Promise.race([proc.permissionSettled, delay(this.options.cancelMs ?? defaultRouterCancelMs, undefined, { ref: false })])
      }
      proc.death.abort()
      try {
        await proc.transport.stop(Boolean(proc.retain || proc.retryResume))
        await proc.transport.closed
        await proc.finalize
        proc.stopped = proc.transport.drained?.() !== false
        if (round && !proc.stopped) round.unconfirmed = true
      } finally {
        proc.client.close()
      }
    })
    return proc.stop
  }

  private failRound(reason?: string, error?: Error) {
    const round = this.round
    if (!round || round.failed) return
    round.failed = true
    if (reason) {
      round.wireFailureReason = reason
      round.wireFailureError = error ?? new Error(reason)
      round.onDiagnostic?.(classifyRouterAcpError(round.wireFailureError, {
        phase: 'wire',
        tier: round.tier ?? 'neon',
        resolvedModel: round.resolvedModel,
        resolvedTier: round.resolvedTier,
        resolvedThoughtLevel: round.resolvedThoughtLevel,
      }))
    }
    round.onDisconnected?.()
    if (reason) round.onPolicyViolation?.(reason)
  }

  private start(round: ActiveRound) {
    return startRouterTransport({
      boundary: this.boundary, options: this.options, systemPromptAppend: this.systemPromptAppend, reserve: this.reserve,
      openConnection: this.options.coord ? (sessionId, disconnected) => this.options.coord!.openConnection(sessionId, disconnected) : undefined,
      generation: ++this.generation, current: () => this.round, process: () => this.hot,
      attached: (proc) => {
        this.hot = proc
        round.owned = proc
        if (round.mode === 'coord' && round.continuation) {
          proc.coordScope = round.continuation.scope
          proc.coordContinuation = round.continuation
        }
        this.resident.attached(proc, round.mode === 'coord' ? round.continuation?.residentHold : undefined)
      },
      evict: (proc) => { void this.resident.retire(proc, 'evicted').catch(() => undefined) },
      exited: (proc) => {
        for (const id of proc.sessions) this.opened.delete(id)
        if (this.hot !== proc) return
        this.resident.clearIdle()
        this.hot = undefined
        this.reset = proc.finalize?.catch(() => undefined).finally(() => { this.reset = undefined })
      },
      stop: (proc) => this.stop(proc), failRound: (reason, error) => this.failRound(reason, error),
    }, round)
  }

  private canReuseResidentCoord(proc: RouterProcess | undefined, round: ActiveRound): proc is RouterProcess & {
    coordOffer: NonNullable<RouterProcess['coordOffer']>
  } {
    if (!proc || proc.death.signal.aborted || proc.stop || proc.mode !== 'coord') return false
    if (round.mode !== 'coord' || !round.continuation) return false
    if (proc.coordConnection && !proc.coordConnection.live) return false
    if (!proc.coordConnection && round.coordination) return false
    const { scope, expected } = round.continuation
    if (!scope.sessionId || !proc.coordScope || !proc.coordOffer) return false
    if (!proc.sessions.has(scope.sessionId)) return false
    if (proc.coordScope.homeScope !== scope.homeScope
      || proc.coordScope.routerId !== scope.routerId
      || proc.coordScope.account !== scope.account
      || proc.coordScope.credential !== scope.credential
      || proc.coordScope.cwd !== scope.cwd) return false
    if (!expected || expected.providerVersion !== proc.version
      || expected.model !== proc.coordOffer.model
      || expected.thought !== proc.coordOffer.thoughtLevel) return false
    return true
  }

  private async openSession(round: ActiveRound, preferences: ReturnType<typeof routerTierPreferences>, fallback: RouterFallback[]) {
    if (this.canReuseResidentCoord(this.hot, round)) {
      const proc = this.hot
      round.owned = proc
      proc.retain = undefined
      if (round.mode === 'coord' && round.continuation) {
        proc.coordContinuation = round.continuation
        round.continuation.activated?.(proc.usage.processId, proc.generation)
      }
      const signal = AbortSignal.any([round.signal, proc.death.signal])
      signal.throwIfAborted()
      round.session = proc.coordOffer.sessionId
      if (this.options.observePrompt) observePrompt(this.options.observePrompt, {
        kind: 'session', invocationId: round.invocationId, mode: round.mode, sessionId: proc.coordOffer.sessionId, processGeneration: proc.generation, providerVersion: proc.version, path: 'hot',
      })
      return { proc, offer: proc.coordOffer, signal }
    }
    const modelRetryDelays = this.options.modelRetryDelaysMs ?? [250, 600, 1200]
    for (let retry = 0; ; retry++) {
      await this.reset
      round.signal.throwIfAborted()
      if (this.hot && (this.hot.death.signal.aborted || this.hot.stop || this.hot.mode !== round.mode
        || (round.mode === 'coord' && (round.continuation || Boolean(this.hot.coordConnection) !== Boolean(round.turnLease))))) {
        if (this.hot.mode === 'coord' && this.hot.coordScope && round.mode === 'coord' && (!round.continuation || !round.continuation.scope.sessionId)) {
          this.hot.retain = undefined
        }
        await this.stop(this.hot)
        await this.reset
        round.signal.throwIfAborted()
      }
      if (round.mode === 'coord' && round.continuation?.scope.sessionId && round.continuation.storageConfirmed === false) {
        throw new Error('router_storage_unconfirmed')
      }
      const proc = this.hot ?? await this.start(round)
      round.owned = proc
      round.failurePhase = 'session_setup'
      const signal = AbortSignal.any([round.signal, proc.death.signal])
      signal.throwIfAborted()
      const continuation = round.mode === 'coord' ? round.continuation : undefined
      const previous = continuation?.scope.sessionId
      try {
        const expected = continuation?.expected
        if (previous && (!expected || expected.providerVersion !== proc.version
          || (expected.model && !isAutoRoutableGeminiModel(expected.model)))) throw new Error('router_resume_provider_changed')
        const mcpServer = round.mode === 'coord' ? (round.turnLease ? proc.coordConnection?.server : round.coordination) : undefined
        if (round.mode === 'coord' && !mcpServer) throw new Error('router_coord_server_missing')
        const config = {
          signal, requireMode: false, mcpServers: mcpServer ? [mcpServer] : [],
          systemPromptAppend: round.mode === 'coord'
            ? formatWorkbenchSystemPrompt(this.systemPromptAppend, round.locale)
            : zeroToolPrompt,
          requireSystemPromptAppend: true,
          routeModel: previous ? undefined : negotiateRouterModel(preferences, fallback),
          allowUnreportedModel: Boolean(previous),
          model: previous ? expected?.model ?? undefined : undefined,
          thoughtLevel: previous ? expected?.thought ?? undefined : undefined,
          onSession: (id: string) => {
            if (!id || (!previous && this.opened.has(id))) throw new Error('router_session_reused')
            round.session = id
            proc.sessions.add(id)
            this.opened.add(id)
            if (this.options.observePrompt) observePrompt(this.options.observePrompt, {
              kind: 'session', invocationId: round.invocationId, mode: round.mode, sessionId: id, processGeneration: proc.generation, providerVersion: proc.version, path: previous ? 'resume' : 'new',
            })
          },
        }
        const offer = previous
          ? await proc.client.resumeSession(previous, this.boundary.cwd, config)
          : await proc.client.newSession(this.boundary.cwd, config)
        const retryDelay = modelRetryDelays[retry]
        // RouterResident.tla models coord setup only; zero_tool micro-inference retries here without altering stateless coord bounds.
        if ((continuation || round.mode === 'zero_tool') && !offer.model && !round.failed && !round.unconfirmed && !round.sent
          && retry < 3 && retryDelay !== undefined) {
          proc.retain = undefined
          proc.retryResume = Boolean(previous)
          proc.coordContinuation = undefined // No prompt was sent on this negotiation attempt.
          round.session = undefined
          fallback.length = 0
          await this.stop(proc)
          await this.reset
          if (!proc.stopped) round.unconfirmed = true
          if (round.failed || round.unconfirmed) throw new Error('router_model_unreported')
          if (previous && !proc.stored) throw new Error('router_storage_unconfirmed')
          await delay(retryDelay, undefined, { signal: round.signal })
          continue
        }
        if (previous && !offer.model) {
          continuation.onResumeModelUnreported?.()
          throw new Error('router_model_unreported')
        }
        if (previous && (offer.model !== expected?.model || offer.thoughtLevel !== expected.thought)) {
          throw new Error('router_resume_model_changed')
        }
        return { proc, offer, signal }
      } catch (error) {
        if (round.mode !== 'coord' || round.sent || round.session || round.failed || round.unconfirmed || signal.aborted
          || !(error instanceof RequestError) || error.code !== -32000) throw error
        if (continuation) {
          const retryDelay = modelRetryDelays[retry]
          if (retry >= 2 || retryDelay === undefined) throw error
          proc.retain = undefined
          proc.retryResume = Boolean(previous)
          proc.coordContinuation = undefined // No prompt was sent on this cold setup attempt.
          round.session = undefined
          fallback.length = 0
          await this.stop(proc)
          await this.reset
          if (!proc.stopped) round.unconfirmed = true
          if (round.failed || round.unconfirmed) throw error
          if (previous && !proc.stored) throw new Error('router_storage_unconfirmed')
          await delay(retryDelay, undefined, { signal: round.signal })
          continue
        }
        if (retry === 2) throw error
        await this.stop(proc)
      }
    }
  }

  private async run(round: ActiveRound) {
    let proc: RouterProcess | undefined
    let status: 'completed' | 'cancelled' | 'failed' = 'failed'
    let recycle = false
    let turnLease: ReturnType<RouterCoordConnection['attachTurn']> | undefined
    const continuation = round.mode === 'coord' ? round.continuation : undefined
    if (this.options.observePrompt) observePrompt(this.options.observePrompt, { kind: 'start', invocationId: round.invocationId, mode: round.mode })
    try {
      if (this.options.allowRouter && !await this.options.allowRouter()) {
        round.onDiagnostic?.({
          code: 'model_unavailable',
          detail: 'router_vps_purging',
          tier: round.tier ?? 'neon',
          executorStatus: 'router_vps_purging',
        })
        return 'router_vps_purging' as const
      }
      await this.resident.waitForCompaction(round.signal)
      round.signal.throwIfAborted()
      this.round = round
      const tier = round.tier ?? 'neon'
      const preferences = routerTierPreferences(tier, round.mode === 'coord' ? this.options : undefined)
      const fallback: RouterFallback[] = []
      const setupStarted = performance.now()
      round.failurePhase = 'session_setup'
      const session = await this.openSession(round, preferences, fallback)
      proc = session.proc
      proc.retain = undefined
      proc.reservation?.update?.('active')
      proc.reservation?.touch?.()
      const { offer, signal } = session
      const sessionSetupMs = performance.now() - setupStarted
      const resolvedTier = resolveModelTier(offer.model, tier)
      round.resolvedModel = offer.model
      round.resolvedTier = resolvedTier
      round.resolvedThoughtLevel = offer.thoughtLevel
      round.onResolved?.({ model: offer.model, tier, resolvedTier, thoughtLevel: offer.thoughtLevel })
      if (offer.modeId !== 'default') {
        this.failRound('router_mode_forbidden')
        throw new Error('router_mode_forbidden')
      }
      if (continuation && proc.coordConnection) {
        proc.coordScope = continuation.scope
        proc.coordContinuation = continuation
        proc.coordOffer = { ...offer, modeId: 'default' }
      }
      if (this.options.observePrompt) observePrompt(this.options.observePrompt, {
        kind: 'negotiated', invocationId: round.invocationId, mode: round.mode, sessionId: offer.sessionId, processGeneration: proc.generation, providerVersion: proc.version,
        offer: { ...offer }, setupMs: sessionSetupMs,
      })
      this.options.onNegotiated?.({ ...offer, modeId: offer.modeId, mode: round.mode, tier, fallback })
      if (!offer.model) recycle = true
      if ((round.mode === 'zero_tool' || continuation) && !offer.model) throw new Error('router_model_unreported')
      signal.throwIfAborted()
      if (continuation && !await continuation.verifyIdentity()) throw new Error('router_credential_changed')
      if (round.mode === 'coord' && !round.compact && proc.coordConnection && round.turnLease) {
        turnLease = proc.coordConnection.attachTurn(
          round.turnLease.task,
          signal,
          round.turnLease.live,
          round.turnLease.tool,
        )
      }
      const promptStarted = performance.now()
      round.failurePhase = 'prompt'
      status = await runRouterPrompt(proc, round, {
        sessionId: offer.sessionId, model: offer.model, thought: offer.thoughtLevel, providerVersion: proc.version,
        processId: proc.usage.processId, processGeneration: proc.generation,
      }, this.options.observePrompt, this.options.cancelMs ?? defaultRouterCancelMs, (owned) => this.stop(owned))
      if (status === 'completed') this.options.onTiming?.({
        tier, mode: round.mode, sessionSetupMs, promptMs: performance.now() - promptStarted,
      })
      return status
    } catch (error) {
      const outcomeStatus = !round.sent && error instanceof Error && error.message === 'router_vps_purging'
        ? 'router_vps_purging' as const
        : round.signal.aborted || round.failed ? 'cancelled' as const : 'failed' as const
      const diag = round.wireFailureReason
        ? classifyRouterAcpError(round.wireFailureError ?? new Error(round.wireFailureReason), {
            phase: 'wire',
            tier: round.tier ?? 'neon',
            resolvedModel: round.resolvedModel,
            resolvedTier: round.resolvedTier,
            resolvedThoughtLevel: round.resolvedThoughtLevel,
          })
        : classifyRouterAcpError(error, {
            phase: round.failurePhase,
            tier: round.tier ?? 'neon',
            resolvedModel: round.resolvedModel,
            resolvedTier: round.resolvedTier,
            resolvedThoughtLevel: round.resolvedThoughtLevel,
            signal: round.signal,
          })
      round.onDiagnostic?.({ ...diag, executorStatus: outcomeStatus })
      if (outcomeStatus === 'router_vps_purging') return 'router_vps_purging' as const
      if (error instanceof RequestError) round.terminal = true
      try { this.options.onError?.(error, { invocationId: round.invocationId, mode: round.mode }) } catch { /* observer is best-effort */ }
      return outcomeStatus
    } finally {
      const leaseDrained = turnLease ? await turnLease.drain() : true
      if (!leaseDrained) round.unconfirmed = true
      await round.drain?.()
      proc ??= round.owned
      if (!proc) await this.reset
      if (proc && continuation) {
        const acquired = proc
        const live = () => this.hot === acquired && acquired.coordConnection?.live === true && !acquired.stop && !acquired.death.signal.aborted
        const cancelled = status === 'cancelled' && round.signal.reason === 'user_cancel' && round.sent && round.cancelledReply
          && turnLease && leaseDrained && !round.failed && !recycle && live()
          && continuation.cancelled?.(live, async () => {
            acquired.retain = undefined
            await this.stop(acquired)
          })
        const healthyResident = cancelled || Boolean(
          proc.coordConnection?.live
          && status === 'completed'
          && !round.signal.aborted
          && !round.failed
          && !proc.death.signal.aborted
          && !proc.stop
          && leaseDrained
          && !recycle
          && round.session,
        )
        if (healthyResident) {
          proc.retain = round.session
          proc.coordContinuation = continuation
          proc.coordProductSessionId = round.usage.productSessionId ?? continuation.scope.routerId
          this.resident.scheduleIdle(proc)
          continuation.settled(true, true)
        } else {
          proc.retain = status === 'completed' && !round.signal.aborted && !round.failed && leaseDrained && !proc.coordConnection ? round.session : undefined
          let stored = false
          try {
            await this.stop(proc)
            stored = leaseDrained && proc.stopped === true && (proc.stored ?? await proc.transport.stored?.() ?? false)
          } finally { continuation.settled(stored && Boolean(proc.retain), proc.stopped === true && leaseDrained) }
        }
      } else if (proc && (recycle || round.failed || status === 'failed' || proc.death.signal.aborted || proc.sessions.size >= (this.options.maxSessions ?? 32))) {
        await this.stop(proc)
      } else if (proc?.sessions.size) {
        this.resident.scheduleIdle(proc)
      }
    }
  }

  execute(input: RouterRound) {
    if (input.signal.aborted) {
      input.onDiagnostic?.({
        code: input.signal.reason === 'watchdog' ? 'timeout' : 'preempted',
        detail: input.signal.reason === 'watchdog' ? 'watchdog_aborted' : 'caller_aborted',
        tier: input.tier ?? 'neon',
        executorStatus: 'cancelled',
      })
      return Promise.resolve('cancelled' as const)
    }
    if (this.execution || !this.available()) {
      input.onDiagnostic?.({
        code: this.execution ? 'unknown' : 'model_unavailable',
        detail: this.execution
          ? 'executor_busy'
          : this.closed ? 'executor_closed' : this.retiring ? 'executor_retiring' : 'boundary_unavailable',
        tier: input.tier ?? 'neon',
        executorStatus: 'failed',
      })
      return Promise.resolve('failed' as const)
    }
    this.resident.clearIdle()
    const round: ActiveRound = { ...input, invocationId: randomUUID(), failed: false, tools: new Set<string>() }
    const controller = new AbortController()
    round.signal = AbortSignal.any([input.signal, controller.signal])
    this.abort = () => { controller.abort('shutdown'); round.onDisconnected?.() }
    let observedStatus = 'failed'
    this.execution = this.run(round).then((status) => {
      const result = round.unconfirmed || (round.mode === 'coord' && round.continuation && round.sent && !round.terminal)
        ? 'interrupted_unknown' as const : status
      observedStatus = result
      return result
    }).finally(() => {
      observePrompt(this.options.observePrompt, { kind: 'end', invocationId: round.invocationId, status: observedStatus })
      this.execution = undefined
      if (round.owned && this.hot === round.owned && !round.owned.stop) round.owned.reservation?.update?.('idle')
      if (this.round === round) this.round = undefined
      this.abort = undefined
    })
    return this.execution
  }

  private abort?: () => void

  private retiring?: Promise<void>

  holdResident(routerId: string, signal: AbortSignal) {
    return this.resident.holdResident(routerId, signal)
  }

  hasResident(homeScope: string, processId: string | undefined) {
    const proc = this.hot
    return Boolean(proc && !proc.stop && !proc.death.signal.aborted && proc.coordConnection?.live
      && proc.coordScope?.homeScope === homeScope && proc.usage.processId === processId)
  }

  invalidate(homeScope?: string, reason?: string) {
    return this.resident.invalidate(homeScope, reason)
  }

  retire(reason: 'evicted' | 'shutdown' = 'shutdown') {
    if (reason === 'evicted') return this.hot ? this.resident.retire(this.hot, reason) : this.reset ?? Promise.resolve()
    this.abort?.()
    this.retiring ??= Promise.resolve().then(async () => {
      try {
        await this.execution?.catch(() => undefined)
        await this.resident.shutdown()
      } finally {
        await this.reset
      }
    }).finally(() => { this.retiring = undefined })
    return this.retiring
  }

  async close() {
    this.closed = true
    await this.retire()
  }
}
