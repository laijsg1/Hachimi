import { addAbortListener } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import type { ContentBlock, McpServer } from '@agentclientprotocol/sdk'
import { connectAcpClient } from './acp-client.ts'
import type { SessionOffer, SessionRouter } from './session-config.ts'
import { assertRouterCwd, routerToolName, routerWire, scopedRouterInput } from './scoped-router.ts'
import { isRecord } from './session-updates.ts'

export type RouterTransport = { stdin: Writable; stdout: Readable; closed: Promise<unknown>; stop: () => Promise<void> }
export type RouterBoundary = {
  cwd: string
  port: number
  available: () => boolean
  launch: (signal: AbortSignal) => Promise<RouterTransport>
  cleanup: () => Promise<void>
}
type Round = {
  signal: AbortSignal
  blocks: ContentBlock[]
  coordination: McpServer
  text: (delta: string) => void
  onDisconnected?: () => void
}
type ActiveRound = Round & { session?: string; tools: Set<string>; failed: boolean }
type ExecutorOptions = {
  model?: string; thought?: string; maxSessions?: number; idleMs?: number; cancelMs?: number
  onNegotiated?: (offer: SessionOffer) => void
}
type Process = {
  transport: RouterTransport
  client: ReturnType<typeof connectAcpClient>
  sessions: Set<string>
  death: AbortController
  permissionReply?: Promise<void>
  stop?: Promise<void>
}

function preferred(entries: { value: string; name: string }[], hint: string, substring = false) {
  const key = hint.toLowerCase()
  return entries.find(({ value, name }) => [value, name].some((label) => substring ? label.toLowerCase().includes(key) : label.toLowerCase() === key))?.value
}

function negotiate(model: string | undefined, thought: string): SessionRouter {
  return async ({ initial, selectModel, confirmArm }) => {
    const entries = initial.modelConfig?.options ?? []
    if (!entries.length) return
    const candidates = new Set([preferred(entries, model ?? 'neon', !model), initial.model, ...entries.map(({ value }) => value)])
    let offer: SessionOffer | undefined
    for (const candidate of candidates) {
      if (candidate && (offer = await selectModel(candidate))) break
    }
    if (!offer?.model) throw new Error('router_model_unavailable')
    const level = preferred(offer.thoughtLevelConfig?.options ?? [], thought) ?? offer.thoughtLevel ?? ''
    if (!await confirmArm({ modelId: offer.model, thoughtLevel: level })) throw new Error('router_config_unconfirmed')
  }
}

export class RouterAcpExecutor {
  private hot?: Process
  private round?: ActiveRound
  private execution?: Promise<'completed' | 'cancelled' | 'failed'>
  private reset?: Promise<void>
  private idle?: ReturnType<typeof setTimeout>
  private closed = false

  private readonly boundary: RouterBoundary
  private readonly reserve: (evict: () => void) => (() => void) | undefined
  private readonly options: ExecutorOptions

  constructor(boundary: RouterBoundary, reserve: (evict: () => void) => (() => void) | undefined, options: ExecutorOptions = {}) {
    this.boundary = boundary
    this.reserve = reserve
    this.options = options
  }

  available() {
    if (this.closed || this.retiring) return false
    if (this.boundary.available()) return true
    if (this.hot || this.execution) void this.retire().catch(() => undefined)
    return false
  }

  private stop(proc: Process) {
    clearTimeout(this.idle)
    proc.stop ??= Promise.resolve().then(async () => {
      if (proc.permissionReply) {
        await Promise.race([proc.permissionReply, delay(this.options.cancelMs ?? 750, undefined, { ref: false })])
      }
      proc.death.abort()
      try {
        await proc.transport.stop()
      } finally {
        proc.client.close()
      }
    })
    return proc.stop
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
    let denied: unknown
    const permissionReply = Promise.withResolvers<void>()
    const fail = (immediate: boolean) => {
      if (this.round) {
        this.round.failed = true
        this.round.onDisconnected?.()
      }
      if (immediate) void this.stop(proc).catch(() => undefined)
    }
    const output = routerWire((frame) => {
      if (!('method' in frame)) {
        if (!('id' in frame) || (!('result' in frame) && !('error' in frame))) throw new Error('router_response_invalid')
        return
      }
      if (frame.method === 'session/request_permission' && 'id' in frame) {
        if (!isRecord(frame.params) || !Array.isArray(frame.params.options) || !isRecord(frame.params.toolCall)) {
          throw new Error('router_permission_invalid')
        }
        const { sessionId, toolCall } = frame.params
        if (!this.round?.session || sessionId !== this.round.session || typeof toolCall.name !== 'string' || !routerToolName.test(toolCall.name)) {
          denied ??= frame.id
          proc.permissionReply = permissionReply.promise
          if (this.round) {
            this.round.failed = true
            this.round.onDisconnected?.()
          }
          const timer = setTimeout(() => fail(true), this.options.cancelMs ?? 750).unref()
          void permissionReply.promise.then(() => clearTimeout(timer))
        }
        return
      }
      if (frame.method !== 'session/update' || 'id' in frame || !isRecord(frame.params)
        || typeof frame.params.sessionId !== 'string' || !isRecord(frame.params.update)) throw new Error('router_agent_method_forbidden')
      const { sessionId, update } = frame.params
      const round = this.round
      const same = round?.session === sessionId
      const type = update.sessionUpdate
      if (type === 'hachimi_router_tool' || (type === 'current_mode_update' && update.currentModeId === 'accept-edits')) {
        throw new Error('router_update_forbidden')
      }
      if (type === 'tool_call' || type === 'tool_call_update') {
        const id = update.toolCallId
        const name = update.name
        if (!same || !round || typeof id !== 'string' || (name !== undefined && (typeof name !== 'string' || !routerToolName.test(name)))
          || (type === 'tool_call' && typeof name !== 'string') || (type === 'tool_call_update' && !round.tools.has(id))) {
          throw new Error('router_tool_forbidden')
        }
        round.tools.add(id)
      }
    })
    const input = scopedRouterInput(this.boundary.cwd, this.boundary.port, (frame) => {
      if (denied !== undefined && !('method' in frame) && frame.id === denied) {
        permissionReply.resolve()
        queueMicrotask(() => fail(true))
      }
    })
    const client = connectAcpClient({ stdin: input, stdout: output }, {
      onUpdate: (update) => {
        const round = this.round
        if (!round?.failed && !round?.signal.aborted && round?.session === update.sessionId && update.type === 'agent_message_chunk') {
          round.text(update.text)
        }
      },
      onPermission: async (request) => {
        const round = this.round
        const option = request.options.find(({ kind }) => kind === 'allow_once')
        if (round?.session === request.sessionId && !round.failed && !round.signal.aborted && denied === undefined
          && option && typeof request.toolCall.name === 'string' && routerToolName.test(request.toolCall.name)) {
          return { outcome: 'selected', optionId: option.optionId }
        }
        return { outcome: 'cancelled' }
      },
    })
    proc = { client, transport, sessions: new Set(), death }
    this.hot = proc
    for (const stream of [output, input, transport.stdin, transport.stdout]) stream.on('error', () => fail(true))
    input.pipe(transport.stdin, { end: false })
    transport.stdout.pipe(output)
    const exited = () => {
      if (!proc.stop && this.round) this.round.onDisconnected?.()
      permissionReply.resolve()
      death.abort()
      client.close()
      input.destroy()
      output.destroy()
      if (this.hot === proc) {
        clearTimeout(this.idle)
        this.hot = undefined
        this.reset ??= this.boundary.cleanup().finally(() => { this.reset = undefined })
      }
      release()
    }
    void transport.closed.then(exited, exited).catch(() => undefined)
    if (signal.aborted) signal.throwIfAborted()
    await client.initialize(AbortSignal.any([signal, death.signal, AbortSignal.timeout(10_000)]))
    return proc
  }

  private async prompt(proc: Process, round: ActiveRound) {
    const { signal, blocks } = round
    const session = round.session!
    const prompt = proc.client.prompt(session, blocks)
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

  private async run(round: ActiveRound) {
    let proc: Process | undefined
    let status: 'completed' | 'cancelled' | 'failed' = 'failed'
    try {
      await this.reset
      round.signal.throwIfAborted()
      proc = this.hot ?? await this.start(round.signal)
      const signal = AbortSignal.any([round.signal, proc.death.signal])
      signal.throwIfAborted()
      const offer = await proc.client.newSession(this.boundary.cwd, {
        signal, requireMode: false, mcpServers: [round.coordination],
        routeModel: negotiate(this.options.model, this.options.thought ?? 'medium'),
        onSession: (id) => {
          if (!proc || !id || proc.sessions.has(id)) throw new Error('router_session_reused')
          round.session = id
          proc.sessions.add(id)
        },
      })
      if (offer.modeId === 'accept-edits') throw new Error('router_mode_forbidden')
      this.options.onNegotiated?.(offer)
      signal.throwIfAborted()
      status = await this.prompt(proc, round)
      return status
    } catch {
      return round.signal.aborted || round.failed ? 'cancelled' : 'failed'
    } finally {
      proc ??= this.hot
      if (proc && (round.failed || status === 'failed' || proc.death.signal.aborted || proc.sessions.size >= (this.options.maxSessions ?? 32))) {
        await this.stop(proc)
      } else if (proc?.sessions.size) {
        const hot = proc
        this.idle = setTimeout(() => { void this.stop(hot).catch(() => undefined) }, this.options.idleMs ?? 15 * 60_000).unref()
      }
    }
  }

  execute(input: Round) {
    if (input.signal.aborted) return Promise.resolve('cancelled' as const)
    if (this.execution || !this.available()) return Promise.resolve('failed' as const)
    clearTimeout(this.idle)
    const round = { ...input, failed: false, tools: new Set<string>() }
    this.round = round
    const controller = new AbortController()
    round.signal = AbortSignal.any([input.signal, controller.signal])
    this.abort = () => { round.onDisconnected?.(); controller.abort() }
    this.execution = this.run(round).finally(() => {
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
      if (this.hot) await this.stop(this.hot)
      await this.execution?.catch(() => undefined)
      await this.reset
      await this.boundary.cleanup()
    }).finally(() => { this.retiring = undefined })
    return this.retiring
  }

  async close() {
    this.closed = true
    await this.retire()
  }
}
