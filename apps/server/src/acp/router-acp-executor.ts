import type { ModelUsageSink, UsageContext } from '../model-usage-types.ts'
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
import type { RouterProcess } from './router-transport.ts'
import type { RouterActivation, RouterCacheScope } from './router-cache-scope.ts'
import type { UsageCapture } from '../model-usage-types.ts'

export type RouterTransport = { stdin: Writable; stdout: Readable; closed: Promise<unknown>; stop: (retain?: boolean) => Promise<void>; stored?: () => Promise<boolean>; disconnected?: Promise<void>; seal?: (sessionId?: string) => Promise<boolean>; drained?: () => boolean; usageSource?: PromptUsageSource }
export type RouterBoundary = {
  cwd: string
  port: number
  available: () => boolean
  launch: (signal: AbortSignal, mode: RouterRound['mode'], activation?: RouterActivation, mount?: McpServer) => Promise<RouterTransport>
  cleanup: () => Promise<void>
  purge?: (homeScope?: string) => Promise<void>
}
export type RouterRound = {
  usage: UsageContext
  signal: AbortSignal
  blocks: ContentBlock[]
  tier?: ModelTier
  text: (delta: string) => void
  onUsage?: (usage: Readonly<Record<string, number>>) => void
  beforePrompt?: () => void
  drain?: () => Promise<void>
  onDisconnected?: () => void
  onPolicyViolation?: (reason: string) => void
} & ({ mode: 'coord'; coordination: McpServer; continuation?: RouterContinuation } | { mode: 'zero_tool' })
export type RouterSetup = {
  sessionId: string; providerVersion: string | null; model: string | null; thought: string | null
  processId: string; processGeneration: number
}
export type RouterContinuation = {
  scope: RouterCacheScope
  expected?: Pick<RouterSetup, 'providerVersion' | 'model' | 'thought'>
  verifyIdentity(): Promise<boolean>
  beforePrompt(setup: RouterSetup): void
  observeContext(tokens: number): void
  captured(capture: UsageCapture): void
  settled(stored: boolean, drained: boolean): void
}
export type ActiveRound = RouterRound & { session?: string; tools: Set<string>; failed: boolean; sent?: boolean; terminal?: boolean; unconfirmed?: boolean }
export type RouterExecutorOptions = {
  model?: string; thought?: string; maxSessions?: number; idleMs?: number; cancelMs?: number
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
  private execution?: Promise<'completed' | 'cancelled' | 'failed' | 'interrupted_unknown'>
  private reset?: Promise<void>
  private idle?: ReturnType<typeof setTimeout>
  private closed = false
  private opened = new Set<string>()

  private readonly boundary: RouterBoundary
  private readonly reserve: (evict: () => void) => (() => void) | undefined
  private readonly options: RouterExecutorOptions
  private readonly systemPromptAppend: string

  constructor(boundary: RouterBoundary, reserve: (evict: () => void) => (() => void) | undefined, options: RouterExecutorOptions = {}) {
    this.boundary = boundary
    this.reserve = reserve
    this.options = options
    this.systemPromptAppend = options.systemPromptAppend ?? readRouterPromptBody()
  }

  available() {
    if (this.closed || this.retiring) return false
    if (this.boundary.available()) return true
    if (this.hot || this.execution) void this.retire().catch(() => undefined)
    return false
  }

  private stop(proc: RouterProcess) {
    clearTimeout(this.idle)
    const round = this.hot === proc ? this.round : undefined
    proc.stop ??= Promise.resolve().then(async () => {
      if (proc.permissionSettled) {
        await Promise.race([proc.permissionSettled, delay(this.options.cancelMs ?? 750, undefined, { ref: false })])
      }
      proc.death.abort()
      try {
        await proc.transport.stop(Boolean(proc.retain))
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
      generation: ++this.generation, current: () => this.round, process: () => this.hot,
      attached: (proc) => { this.hot = proc },
      exited: (proc) => {
        if (this.hot !== proc) return
        clearTimeout(this.idle)
        this.hot = undefined
        this.reset = proc.finalize?.finally(() => { this.reset = undefined })
      },
      stop: (proc) => this.stop(proc), failRound: (reason) => this.failRound(reason),
    }, round)
  }

  private async prompt(proc: RouterProcess, round: ActiveRound, setup: RouterSetup) {
    const { signal, blocks } = round
    const session = round.session!
    const started = this.options.observePrompt ? performance.now() : 0
    const continuation = round.mode === 'coord' ? round.continuation : undefined
    const { run: prompt } = proc.usage.prompt(proc.client, session, blocks, {
      context: round.usage,
      homeScope: continuation?.scope.homeScope, onCaptured: continuation?.captured,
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
      if (result) round.terminal = true
      if (result && !round.failed && !boundary.aborted) {
        if (result.stopReason === 'end_turn') return 'completed'
        if (result.stopReason === 'cancelled') return 'cancelled'
        return 'failed'
      }
      if (!proc.death.signal.aborted && !round.failed) {
        void proc.client.cancel(session).catch(() => undefined)
        const settled = await Promise.race([prompt.catch(() => undefined), delay(this.options.cancelMs ?? 750)])
        if (settled?.stopReason) round.terminal = true
        else await this.stop(proc)
      } else await this.stop(proc)
      return 'cancelled'
    } finally {
      listen[Symbol.dispose]()
    }
  }

  private async openSession(round: ActiveRound, preferences: ReturnType<typeof routerTierPreferences>, fallback: RouterFallback[]) {
    for (let retry = 0; ; retry++) {
      await this.reset
      round.signal.throwIfAborted()
      if (this.hot && (this.hot.death.signal.aborted || this.hot.stop || this.hot.mode !== round.mode || (round.mode === 'coord' && round.continuation))) {
        await this.stop(this.hot)
        await this.reset
        round.signal.throwIfAborted()
      }
      const proc = this.hot ?? await this.start(round)
      const signal = AbortSignal.any([round.signal, proc.death.signal])
      signal.throwIfAborted()
      try {
        const continuation = round.mode === 'coord' ? round.continuation : undefined
        const previous = continuation?.scope.sessionId
        const expected = continuation?.expected
        if (previous && (!expected || expected.providerVersion !== proc.version)) throw new Error('router_resume_provider_changed')
        const config = {
          signal, requireMode: false, mcpServers: round.mode === 'coord' ? [round.coordination] : [],
          systemPromptAppend: round.mode === 'coord' ? this.systemPromptAppend : zeroToolPrompt, requireSystemPromptAppend: true,
          routeModel: previous ? undefined : negotiateRouterModel(preferences, fallback),
          model: previous ? expected?.model ?? undefined : undefined,
          thoughtLevel: previous ? expected?.thought ?? undefined : undefined,
          onSession: (id: string) => {
            if (!id || (!previous && this.opened.has(id))) throw new Error('router_session_reused')
            round.session = id
            if (!previous) { proc.sessions.add(id); this.opened.add(id) }
            if (this.options.observePrompt) observePrompt(this.options.observePrompt, {
              kind: 'session', sessionId: id, processGeneration: proc.generation, providerVersion: proc.version,
            })
          },
        }
        const offer = previous
          ? await proc.client.resumeSession(previous, this.boundary.cwd, config)
          : await proc.client.newSession(this.boundary.cwd, config)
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
    const continuation = round.mode === 'coord' ? round.continuation : undefined
    if (this.options.observePrompt) observePrompt(this.options.observePrompt, { kind: 'start', mode: round.mode })
    try {
      const tier = round.tier ?? 'neon'
      const preferences = routerTierPreferences(tier, round.mode === 'coord' ? this.options : undefined)
      const fallback: RouterFallback[] = []
      const setupStarted = performance.now()
      const session = await this.openSession(round, preferences, fallback)
      proc = session.proc
      const { offer, signal } = session
      const sessionSetupMs = performance.now() - setupStarted
      if (offer.modeId !== 'default') {
        this.failRound('router_mode_forbidden')
        throw new Error('router_mode_forbidden')
      }
      if (this.options.observePrompt) observePrompt(this.options.observePrompt, {
        kind: 'negotiated', sessionId: offer.sessionId, processGeneration: proc.generation, providerVersion: proc.version,
        offer: { ...offer }, setupMs: sessionSetupMs,
      })
      this.options.onNegotiated?.({ ...offer, modeId: offer.modeId, mode: round.mode, tier, fallback })
      if (!offer.model) recycle = true
      if (round.mode === 'zero_tool' && !offer.model) throw new Error('router_model_unreported')
      signal.throwIfAborted()
      if (continuation && !await continuation.verifyIdentity()) throw new Error('router_credential_changed')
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
      if (error instanceof RequestError) round.terminal = true
      observedStatus = round.signal.aborted || round.failed ? 'cancelled' : 'failed'
      return observedStatus
    } finally {
      if (this.options.observePrompt) observePrompt(this.options.observePrompt, { kind: 'end', status: observedStatus ?? status })
      await round.drain?.()
      proc ??= this.hot
      if (!proc) await this.reset
      if (proc && continuation) {
        proc.retain = status === 'completed' && !round.signal.aborted && !round.failed ? round.session : undefined
        let stored = false
        try {
          await this.stop(proc)
          stored = proc.stopped === true && (proc.stored ?? await proc.transport.stored?.() ?? false)
        } finally { continuation.settled(stored && Boolean(proc.retain), proc.stopped === true) }
      } else if (proc && (recycle || round.failed || status === 'failed' || proc.death.signal.aborted || proc.sessions.size >= (this.options.maxSessions ?? 32))) {
        await this.stop(proc)
      } else if (proc?.sessions.size) {
        const hot = proc
        this.idle = setTimeout(() => { void this.stop(hot).catch(() => undefined) }, this.options.idleMs ?? 15 * 60_000).unref()
      }
    }
  }

  execute(input: RouterRound) {
    if (input.signal.aborted) return Promise.resolve('cancelled' as const)
    if (this.execution || !this.available()) return Promise.resolve('failed' as const)
    clearTimeout(this.idle)
    const round: ActiveRound = { ...input, failed: false, tools: new Set<string>() }
    this.round = round
    const controller = new AbortController()
    round.signal = AbortSignal.any([input.signal, controller.signal])
    this.abort = () => { round.onDisconnected?.(); controller.abort() }
    this.execution = this.run(round).then((status) => round.unconfirmed || (round.mode === 'coord' && round.continuation && round.sent && !round.terminal) ? 'interrupted_unknown' as const : status).finally(() => {
      this.execution = undefined
      this.round = undefined
      this.abort = undefined
    })
    return this.execution
  }

  private abort?: () => void

  private retiring?: Promise<void>

  retire() {
    this.abort?.()
    this.retiring ??= Promise.resolve().then(async () => {
      try {
        if (this.hot) await this.stop(this.hot)
      } finally {
        await this.execution?.catch(() => undefined)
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
