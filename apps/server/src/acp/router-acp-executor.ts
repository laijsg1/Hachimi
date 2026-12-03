import type { TurnV2 } from '@hachimi/protocol'
import type { ModelUsageSink, UsageContext } from '../model-usage-types.ts'
import type { RouterCoordConnection, RouterCoordServer } from '../services/router-coord-server.ts'
import type { RouterTool } from '../services/router-tools.ts'
import type { PromptUsageSource } from './prompt-usage.ts'
import { addAbortListener } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { RequestError } from '@agentclientprotocol/sdk'
import type { ContentBlock, McpServer } from '@agentclientprotocol/sdk'
import { readRouterPromptBody } from './router-profile.ts'
import type { SessionOffer } from './session-config.ts'
import { negotiateRouterModel, routerTierPreferences } from './router-tier-negotiation.ts'
import type { ModelTier, RouterFallback } from './router-tier-negotiation.ts'
import { zeroToolPrompt } from './scoped-router.ts'
import { observePrompt } from './prompt-observer.ts'
import type { PromptObserver } from './prompt-observer.ts'
import { startRouterTransport } from './router-transport.ts'
import type { RouterProcess, RouterReservation } from './router-transport.ts'
import { createRouterResident } from './router-resident.ts'
import type { RouterActivation, RouterCacheScope } from './router-cache-scope.ts'
import type { UsageCapture } from '../model-usage-types.ts'

export type RouterTransport = { stdin: Writable; stdout: Readable; closed: Promise<unknown>; stop: (retain?: boolean) => Promise<void>; stored?: () => Promise<boolean>; disconnected?: Promise<void>; seal?: (sessionId?: string, preservePrevious?: boolean) => Promise<boolean>; drained?: () => boolean; usageSource?: PromptUsageSource }
export type RouterBoundary = {
  cwd: string
  port: number
  available: () => boolean
  launch: (signal: AbortSignal, mode: RouterRound['mode'], activation?: RouterActivation, mount?: McpServer) => Promise<RouterTransport>
  cleanup: () => Promise<void>
  purge?: (homeScope?: string) => Promise<void>
}
export type RouterTurnLease = {
  task: TurnV2
  live: () => boolean
  tool: RouterTool
}
export type RouterRound = {
  usage: UsageContext
  signal: AbortSignal
  blocks: ContentBlock[]
  tier?: ModelTier
  text: (delta: string) => void
  onUsage?: (usage: Readonly<Record<string, number>>) => void
  beforePrompt?: () => void
  drain?: () => Promise<boolean | void>
  onDisconnected?: () => void
  onPolicyViolation?: (reason: string) => void
  compact?: boolean
} & ({ mode: 'coord'; coordination?: McpServer; turnLease?: RouterTurnLease; continuation?: RouterContinuation } | { mode: 'zero_tool' })
export type RouterSetup = {
  sessionId: string; providerVersion: string | null; model: string | null; thought: string | null
  processId: string; processGeneration: number
}
export type RouterContinuation = {
  scope: RouterCacheScope
  residentHold?: () => void
  expected?: Pick<RouterSetup, 'providerVersion' | 'model' | 'thought'>
  verifyIdentity(): Promise<boolean>
  beforePrompt(setup: RouterSetup): void
  observeContext(tokens: number): void
  captured(capture: UsageCapture): void
  settled(stored: boolean, drained: boolean): void
  onCompacted?: (info: { contextTokens: number | null; modelCallMs: number }) => void
  cancelled?(live: () => boolean, discard: () => Promise<void>): boolean
  activated?(processId: string, generation: number): void
  onResumeModelUnreported?(): void
  storageConfirmed?: boolean
  storageResult?(stored: boolean): void
  compactInvalidation?(): string | undefined
  verifyCompact?: () => Promise<boolean | string>
  watchCompact?: (invalidate: (reason?: string) => void) => () => void
  invalidateBinding?: (reason: string) => void
}
export type ActiveRound = RouterRound & { session?: string; tools: Set<string>; failed: boolean; sent?: boolean; terminal?: boolean; unconfirmed?: boolean; cancelledReply?: boolean; owned?: RouterProcess; observedContext?: boolean }
export type RouterExecutorOptions = {
  allowRouter?: () => Promise<boolean>
  model?: string; thought?: string; maxSessions?: number; idleMs?: number; cancelMs?: number
  modelRetryDelaysMs?: readonly number[]
  compactThresholdTokens?: number; compactInstructions?: string; compactTimeoutMs?: number
  coord?: Pick<RouterCoordServer, 'openConnection'>
  systemPromptAppend?: string
  observePrompt?: PromptObserver
  usageSink?: ModelUsageSink
  onTiming?: (timing: { tier: ModelTier; mode: RouterRound['mode']; sessionSetupMs: number; promptMs: number }) => void
  onNegotiated?: (offer: SessionOffer & { sessionId: string; modeId: 'default'; mode: RouterRound['mode']; tier: ModelTier; fallback: RouterFallback[] }) => void
}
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
        await Promise.race([proc.permissionSettled, delay(this.options.cancelMs ?? 3000, undefined, { ref: false })])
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

  private failRound(reason?: string) {
    const round = this.round
    if (!round || round.failed) return
    round.failed = true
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
      stop: (proc) => this.stop(proc), failRound: (reason) => this.failRound(reason),
    }, round)
  }

  private async prompt(proc: RouterProcess, round: ActiveRound, setup: RouterSetup) {
    const { signal, blocks } = round
    const session = round.session!
    const started = this.options.observePrompt ? performance.now() : 0
    const continuation = round.mode === 'coord' ? round.continuation : undefined
    const previousTokens = proc.coordContextTokens
    const { run: prompt } = proc.usage.prompt(proc.client, session, blocks, {
      context: round.usage,
      homeScope: continuation?.scope.homeScope,
      onCaptured(capture) {
        if (capture.outcome === 'completed' && proc.coordContextTokens === previousTokens) {
          const physical = capture.calls.at(-1)
          if (physical && physical.rowid !== null && physical.inputTotal !== null && physical.output !== null) {
            proc.coordContextTokens = physical.inputTotal + physical.output
          }
        }
        continuation?.captured(capture)
      },
      beforePrompt() {
        signal.throwIfAborted()
        proc.death.signal.throwIfAborted()
        round.beforePrompt?.()
        continuation?.beforePrompt(setup)
        round.sent = true
      },
      version: proc.version, model: setup.model, signal,
    })
    if (this.options.observePrompt) void prompt.then((result) => {
      if (this.round === round) observePrompt(this.options.observePrompt, { kind: 'prompt', usage: Reflect.get(result, 'usage'), elapsedMs: performance.now() - started })
    }, () => undefined)
    const interrupted = Promise.withResolvers<undefined>()
    const boundary = AbortSignal.any([signal, proc.death.signal])
    const listen = addAbortListener(boundary, () => interrupted.resolve(undefined))
    try {
      if (boundary.aborted) interrupted.resolve(undefined)
      const result = await Promise.race([prompt, interrupted.promise])
      if (result) { round.terminal = true; round.cancelledReply = result.stopReason === 'cancelled' }
      if (result && !round.failed && !boundary.aborted) {
        if (result.stopReason === 'end_turn') return 'completed'
        if (result.stopReason === 'cancelled') return 'cancelled'
        return 'failed'
      }
      if (!proc.death.signal.aborted && !round.failed) {
        void proc.client.cancel(session).catch(() => undefined)
        const grace = Promise.withResolvers<undefined>()
        const timer = setTimeout(() => grace.resolve(undefined), this.options.cancelMs ?? 3000).unref()
        const settled = await Promise.race([prompt.catch(() => undefined), grace.promise]).finally(() => clearTimeout(timer))
        if (settled?.stopReason) { round.terminal = true; round.cancelledReply = settled.stopReason === 'cancelled' }
        else await this.stop(proc)
      } else await this.stop(proc)
      return 'cancelled'
    } finally {
      listen[Symbol.dispose]()
    }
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
        kind: 'session', mode: round.mode, sessionId: proc.coordOffer.sessionId, processGeneration: proc.generation, providerVersion: proc.version, path: 'hot',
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
      const signal = AbortSignal.any([round.signal, proc.death.signal])
      signal.throwIfAborted()
      try {
        const continuation = round.mode === 'coord' ? round.continuation : undefined
        const previous = continuation?.scope.sessionId
        const expected = continuation?.expected
        if (previous && (!expected || expected.providerVersion !== proc.version)) throw new Error('router_resume_provider_changed')
        const mcpServer = round.mode === 'coord' ? (round.turnLease ? proc.coordConnection?.server : round.coordination) : undefined
        if (round.mode === 'coord' && !mcpServer) throw new Error('router_coord_server_missing')
        const config = {
          signal, requireMode: false, mcpServers: mcpServer ? [mcpServer] : [],
          systemPromptAppend: round.mode === 'coord' ? this.systemPromptAppend : zeroToolPrompt, requireSystemPromptAppend: true,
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
              kind: 'session', mode: round.mode, sessionId: id, processGeneration: proc.generation, providerVersion: proc.version, path: previous ? 'resume' : 'new',
            })
          },
        }
        const offer = previous
          ? await proc.client.resumeSession(previous, this.boundary.cwd, config)
          : await proc.client.newSession(this.boundary.cwd, config)
        const retryDelay = modelRetryDelays[retry]
        if ((continuation || round.mode === 'zero_tool') && !offer.model && retry < 3 && retryDelay !== undefined) {
          proc.retain = undefined
          proc.retryResume = Boolean(previous)
          proc.coordContinuation = undefined // No prompt was sent on this cold negotiation attempt.
          round.session = undefined
          fallback.length = 0
          await this.stop(proc)
          await this.reset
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
        if (retry === 2 || round.mode !== 'coord' || round.continuation || round.session || round.failed || signal.aborted
          || !(error instanceof RequestError) || error.code !== -32000) throw error
        await this.stop(proc)
      }
    }
  }

  private async run(round: ActiveRound) {
    let proc: RouterProcess | undefined
    let status: 'completed' | 'cancelled' | 'failed' = 'failed'
    let observedStatus: 'cancelled' | 'failed' | undefined
    let recycle = false
    let turnLease: ReturnType<RouterCoordConnection['attachTurn']> | undefined
    const continuation = round.mode === 'coord' ? round.continuation : undefined
    if (this.options.observePrompt) observePrompt(this.options.observePrompt, { kind: 'start', mode: round.mode })
    try {
      if (this.options.allowRouter && !await this.options.allowRouter()) return 'router_vps_purging' as const
      await this.resident.waitForCompaction(round.signal)
      round.signal.throwIfAborted()
      this.round = round
      const tier = round.tier ?? 'neon'
      const preferences = routerTierPreferences(tier, round.mode === 'coord' ? this.options : undefined)
      const fallback: RouterFallback[] = []
      const setupStarted = performance.now()
      const session = await this.openSession(round, preferences, fallback)
      proc = session.proc
      proc.retain = undefined
      proc.reservation?.update?.('active')
      proc.reservation?.touch?.()
      const { offer, signal } = session
      const sessionSetupMs = performance.now() - setupStarted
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
        kind: 'negotiated', mode: round.mode, sessionId: offer.sessionId, processGeneration: proc.generation, providerVersion: proc.version,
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
      status = await this.prompt(proc, round, {
        sessionId: offer.sessionId, model: offer.model, thought: offer.thoughtLevel, providerVersion: proc.version,
        processId: proc.usage.processId, processGeneration: proc.generation,
      })
      if (status === 'completed') this.options.onTiming?.({
        tier, mode: round.mode, sessionSetupMs, promptMs: performance.now() - promptStarted,
      })
      return status
    } catch (error) {
      if (!round.sent && error instanceof Error && error.message === 'router_vps_purging') return 'router_vps_purging' as const
      if (error instanceof RequestError) round.terminal = true
      observedStatus = round.signal.aborted || round.failed ? 'cancelled' : 'failed'
      return observedStatus
    } finally {
      if (this.options.observePrompt) observePrompt(this.options.observePrompt, { kind: 'end', status: observedStatus ?? status })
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
    if (input.signal.aborted) return Promise.resolve('cancelled' as const)
    if (this.execution || !this.available()) return Promise.resolve('failed' as const)
    this.resident.clearIdle()
    const round: ActiveRound = { ...input, failed: false, tools: new Set<string>() }
    const controller = new AbortController()
    round.signal = AbortSignal.any([input.signal, controller.signal])
    this.abort = () => { controller.abort('shutdown'); round.onDisconnected?.() }
    this.execution = this.run(round).then((status) => round.unconfirmed || (round.mode === 'coord' && round.continuation && round.sent && !round.terminal) ? 'interrupted_unknown' as const : status).finally(() => {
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
