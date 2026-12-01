import type { ModelUsageSink, UsageContext } from '../model-usage-types.ts'
import { processPromptUsage } from './prompt-usage.ts'
import type { PromptUsageSource } from './prompt-usage.ts'
import { addAbortListener } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { RequestError } from '@agentclientprotocol/sdk'
import type { ContentBlock, McpServer } from '@agentclientprotocol/sdk'
import { connectAcpClient } from './acp-client.ts'
import { readRouterPromptBody } from './router-profile.ts'
import type { SessionOffer } from './session-config.ts'
import { negotiateRouterModel, routerTierPreferences } from './router-tier-negotiation.ts'
import type { ModelTier, RouterFallback } from './router-tier-negotiation.ts'
import { assertRouterCwd, routerToolName, zeroToolPrompt } from './scoped-router.ts'
import { observePrompt } from './prompt-observer.ts'
import type { PromptObserver } from './prompt-observer.ts'
import { routerRoundWire } from './router-round-wire.ts'

export type RouterTransport = { stdin: Writable; stdout: Readable; closed: Promise<unknown>; stop: () => Promise<void>; drained?: () => boolean; usageSource?: PromptUsageSource }
export type RouterBoundary = {
  cwd: string
  port: number
  available: () => boolean
  launch: (signal: AbortSignal) => Promise<RouterTransport>
  cleanup: () => Promise<void>
}
export type RouterRound = {
  usage: UsageContext
  signal: AbortSignal
  blocks: ContentBlock[]
  tier?: ModelTier
  text: (delta: string) => void
  onUsage?: (usage: Readonly<Record<string, number>>) => void
  beforePrompt?: () => void
  onDisconnected?: () => void
  onPolicyViolation?: (reason: string) => void
} & ({ mode: 'coord'; coordination: McpServer } | { mode: 'zero_tool' })
type ActiveRound = RouterRound & { session?: string; tools: Set<string>; failed: boolean; unconfirmed?: boolean }
type ExecutorOptions = {
  model?: string; thought?: string; maxSessions?: number; idleMs?: number; cancelMs?: number
  systemPromptAppend?: string
  observePrompt?: PromptObserver
  usageSink?: ModelUsageSink
  onTiming?: (timing: { tier: ModelTier; mode: RouterRound['mode']; sessionSetupMs: number; promptMs: number }) => void
  onNegotiated?: (offer: SessionOffer & { sessionId: string; modeId: 'default'; mode: RouterRound['mode']; tier: ModelTier; fallback: RouterFallback[] }) => void
}
type Process = {
  transport: RouterTransport
  generation: number
  version: string | null
  client: ReturnType<typeof connectAcpClient>
  sessions: Set<string>
  death: AbortController
  usage: ReturnType<typeof processPromptUsage>
  finalize?: Promise<void>
  permissionSettled?: Promise<void>
  stop?: Promise<void>
}

export class RouterAcpExecutor {
  private generation = 0
  private hot?: Process
  private round?: ActiveRound
  private execution?: Promise<'completed' | 'cancelled' | 'failed' | 'interrupted_unknown'>
  private reset?: Promise<void>
  private idle?: ReturnType<typeof setTimeout>
  private closed = false

  private readonly boundary: RouterBoundary
  private readonly reserve: (evict: () => void) => (() => void) | undefined
  private readonly options: ExecutorOptions
  private readonly systemPromptAppend: string

  constructor(boundary: RouterBoundary, reserve: (evict: () => void) => (() => void) | undefined, options: ExecutorOptions = {}) {
    this.boundary = boundary
    this.reserve = reserve
    this.options = options
    this.systemPromptAppend = options.systemPromptAppend ?? readRouterPromptBody()
  }

  available() {
    if (this.closed || this.retiring || this.hot?.death.signal.aborted) return false
    if (this.boundary.available()) return true
    if (this.hot || this.execution) void this.retire().catch(() => undefined)
    return false
  }

  private stop(proc: Process) {
    clearTimeout(this.idle)
    const round = this.hot === proc ? this.round : undefined
    proc.stop ??= Promise.resolve().then(async () => {
      if (proc.permissionSettled) {
        await Promise.race([proc.permissionSettled, delay(this.options.cancelMs ?? 750, undefined, { ref: false })])
      }
      proc.death.abort()
      try {
        await proc.transport.stop()
        await proc.transport.closed
        await proc.finalize
        if (round && proc.transport.drained?.() === false) round.unconfirmed = true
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

  private async start(signal: AbortSignal) {
    const release = this.reserve(() => { if (!this.round && this.hot) void this.stop(this.hot).catch(() => undefined) })
    if (!release) throw new Error('router_memory_unavailable')
    let transport: RouterTransport
    try {
      assertRouterCwd(this.boundary.cwd)
      transport = await this.boundary.launch(signal)
    } catch (error) {
      release()
      throw error
    }
    const death = new AbortController()
    let proc: Process
    const fail = () => {
      if (this.hot !== proc) return
      this.failRound()
      void this.stop(proc).catch(() => undefined)
    }
    const sessions = new Set<string>()
    const { input, output, denied, settle } = routerRoundWire({
      cwd: this.boundary.cwd, port: this.boundary.port, systemPromptAppend: this.systemPromptAppend,
      observer: this.options.observePrompt, sessions, round: () => this.round,
      deny: (settled) => {
        proc.permissionSettled = settled
        try { this.failRound('router_permission_forbidden') }
        finally { fail() }
      },
    })
    const client = connectAcpClient({ stdin: input, stdout: output }, {
      onWireUsage: this.options.observePrompt && ((sessionId, wire, decoded) => {
        if (this.hot === proc && this.round?.session === sessionId) observePrompt(this.options.observePrompt, { kind: 'usage', wire, decoded })
      }),
      onUpdate: (update) => {
        const round = this.round
        if (this.hot === proc && !round?.failed && !round?.signal.aborted && round?.session === update.sessionId) {
          if (update.type === 'agent_message_chunk') round.text(update.text)
          if (update.type === 'usage_update') round.onUsage?.(update.usage)
        }
      },
      onPermission: async (request) => {
        const round = this.round
        const option = request.options.find(({ kind }) => kind === 'allow_once')
        if (this.hot === proc && round?.mode === 'coord' && round.session === request.sessionId && !round.failed && !round.signal.aborted && !denied()
          && option && typeof request.toolCall.name === 'string' && routerToolName.test(request.toolCall.name)) {
          return { outcome: 'selected', optionId: option.optionId }
        }
        return { outcome: 'cancelled' }
      },
    })
    const generation = ++this.generation
    proc = { client, transport, sessions, death, generation, version: null,
      usage: processPromptUsage(transport, generation, this.options.usageSink) }
    this.hot = proc
    output.on('error', (error: Error) => {
      if (this.hot !== proc) return
      const reason = /^router_[a-z_]+$/u.test(error.message) ? error.message : 'router_wire_invalid'
      try { this.failRound(reason) }
      finally { fail() }
    })
    for (const stream of [input, transport.stdin, transport.stdout]) stream.on('error', fail)
    input.pipe(transport.stdin, { end: false })
    transport.stdout.pipe(output)
    const exited = () => {
      if (this.hot === proc && !proc.stop) this.round?.onDisconnected?.()
      settle()
      death.abort()
      client.close()
      input.destroy()
      output.destroy()
      if (this.hot === proc) {
        clearTimeout(this.idle)
        this.hot = undefined
        proc.finalize ??= proc.usage.drain().then(() => this.boundary.cleanup()).finally(release)
        this.reset = proc.finalize.finally(() => { this.reset = undefined })
        return this.reset
      }
    }
    void transport.closed.then(exited, exited).catch(() => undefined)
    if (signal.aborted) signal.throwIfAborted()
    const initialized = await client.initialize(AbortSignal.any([signal, death.signal, AbortSignal.timeout(10_000)]))
    proc.version = initialized.agentInfo?.version ?? null
    return proc
  }

  private async prompt(proc: Process, round: ActiveRound, model: string | null) {
    const { signal, blocks } = round
    const session = round.session!
    const started = this.options.observePrompt ? performance.now() : 0
    const { run: prompt } = proc.usage.prompt(proc.client, session, blocks, {
      context: round.usage, fresh: true, version: proc.version, model, signal,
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
      if (result && !round.failed && !boundary.aborted) {
        if (result.stopReason === 'end_turn') return 'completed'
        if (result.stopReason === 'cancelled') return 'cancelled'
        return 'failed'
      }
      if (!proc.death.signal.aborted && !round.failed) {
        void proc.client.cancel(session).catch(() => undefined)
        const settled = await Promise.race([prompt.catch(() => undefined), delay(this.options.cancelMs ?? 750)])
        if (settled?.stopReason !== 'cancelled') await this.stop(proc)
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
      const proc = this.hot ?? await this.start(round.signal)
      const signal = AbortSignal.any([round.signal, proc.death.signal])
      signal.throwIfAborted()
      try {
        const offer = await proc.client.newSession(this.boundary.cwd, {
          signal, requireMode: false, mcpServers: round.mode === 'coord' ? [round.coordination] : [],
          systemPromptAppend: round.mode === 'coord' ? this.systemPromptAppend : zeroToolPrompt, requireSystemPromptAppend: true,
          routeModel: negotiateRouterModel(preferences, fallback),
          onSession: (id) => {
            if (!id || proc.sessions.has(id)) throw new Error('router_session_reused')
            round.session = id
            proc.sessions.add(id)
            if (this.options.observePrompt) observePrompt(this.options.observePrompt, {
              kind: 'session', sessionId: id, processGeneration: proc.generation, providerVersion: proc.version,
            })
          },
        })
        return { proc, offer, signal }
      } catch (error) {
        if (retry === 2 || round.mode !== 'coord' || round.session || round.failed || signal.aborted
          || !(error instanceof RequestError) || error.code !== -32000) throw error
        await this.stop(proc)
      }
    }
  }

  private async run(round: ActiveRound) {
    let proc: Process | undefined
    let status: 'completed' | 'cancelled' | 'failed' = 'failed'
    let observedStatus: 'cancelled' | 'failed' | undefined
    let recycle = false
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
      round.beforePrompt?.()
      signal.throwIfAborted()
      const promptStarted = performance.now()
      status = await this.prompt(proc, round, offer.model)
      if (status === 'completed') this.options.onTiming?.({
        tier, mode: round.mode, sessionSetupMs, promptMs: performance.now() - promptStarted,
      })
      return status
    } catch {
      observedStatus = round.signal.aborted || round.failed ? 'cancelled' : 'failed'
      return observedStatus
    } finally {
      if (this.options.observePrompt) observePrompt(this.options.observePrompt, { kind: 'end', status: observedStatus ?? status })
      proc ??= this.hot
      if (proc && (recycle || round.failed || status === 'failed' || proc.death.signal.aborted || proc.sessions.size >= (this.options.maxSessions ?? 32))) {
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
    this.execution = this.run(round).then((status) => round.unconfirmed ? 'interrupted_unknown' as const : status).finally(() => {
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
