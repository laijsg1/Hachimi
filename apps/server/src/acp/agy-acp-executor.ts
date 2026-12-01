import type { ModelUsageSink } from '../model-usage-types.ts'
import { processPromptUsage } from './prompt-usage.ts'
import { addAbortListener } from 'node:events'
import { RequestError } from '@agentclientprotocol/sdk'
import { antigravityUpdateFilter } from './antigravity-filter.ts'
import { connectAcpClient } from './acp-client.ts'
import type { AgentExecutor, AgentTurn } from './agent-executor.ts'
import { launchManagedAcpProcess } from './process-launcher.ts'
import type { LaunchOptions } from './process-launcher.ts'

import { observePrompt } from './prompt-observer.ts'
import type { PromptObserver } from './prompt-observer.ts'
import type { ProjectLaunch } from './project-execution.ts'

type ExecutorOptions = LaunchOptions & { systemPromptAppend?: string; projectLaunch?: ProjectLaunch; observePrompt?: PromptObserver; usageSink?: ModelUsageSink }

type Bootstrap = () => Promise<readonly { name: string; text: string }[]>

function providerStatus(error: unknown) {
  if (!(error instanceof RequestError)) return
  const { data, code } = error
  if (code === -32000 && typeof data === 'object' && data && 'status' in data && typeof data.status === 'number') return data.status
  if (code === -32000 && /^rate limit/iu.test(error.message)) return 429
  if (code === -32000 && /^(?:authentication required|unauthorized)/iu.test(error.message)) return 401
  if (code === -32000 || code === 401 || code === 403 || code === 429) return code
}

type Worker = {
  client: ReturnType<typeof connectAcpClient>
  process: Awaited<ReturnType<typeof launchManagedAcpProcess>>
  usage: ReturnType<typeof processPromptUsage>
  seenSessions: Set<string>
  sessions: Map<string, { id: string; model: string | null }>
  active: Map<string, {
    turn: AgentTurn; filter: ReturnType<typeof antigravityUpdateFilter>; signal: AbortSignal; invalidMode: AbortController
  }>
  generation: number
  version: string | null
  exited: boolean
  detached?: boolean
  retiring: Set<string>
  users: Set<AgentTurn>
  stopping?: Promise<void>
}

export class AgyAcpExecutor implements AgentExecutor {
  private readonly options: ExecutorOptions
  private readonly register: (path: string) => void
  private readonly unregister: (path: string) => void
  private generation = 0
  private starting?: Promise<Worker>
  private readonly pendingStarts = new Set<Promise<Worker>>()
  private readonly workers = new Set<Worker>()
  private closing = false
  private readonly bootstrap?: Bootstrap

  constructor(options: ExecutorOptions, register: (path: string) => void, unregister: (path: string) => void, bootstrap?: Bootstrap) {
    this.options = options
    this.register = register
    this.unregister = unregister
    this.bootstrap = bootstrap
  }

  async execute(turn: AgentTurn) {
    if (turn.signal.aborted || this.closing) return 'cancelled'
    let cancellation: ReturnType<typeof addAbortListener> | undefined
    let timeout: ReturnType<typeof setTimeout> | undefined
    let worker: Worker | undefined
    let remoteId: string | undefined
    let prompted = false
    let ownsSession = false
    const fresh = Boolean(turn.project) || (turn.freshProcess ?? Boolean(turn.mcpServers?.length))
    let cleanup: (() => Promise<void>) | undefined
    const invalidMode = new AbortController()
    const signal = AbortSignal.any([turn.signal, invalidMode.signal])
    try {
      let launch = this.options
      if (turn.project) {
        if (!this.options.projectLaunch) throw new Error('project_execution_unavailable')
        const prepared = await this.options.projectLaunch(turn.project)
        cleanup = prepared.cleanup
        launch = prepared.options
      }
      for (;;) {
        if (this.closing) return 'cancelled'
        worker = await (fresh ? this.launch(undefined, launch) : this.getWorker())
        if (fresh) break
        if (worker.stopping) await worker.stopping
        else if (!worker.detached && !worker.exited) break
      }
      if (this.closing) return 'cancelled'
      turn.signal.throwIfAborted()
      worker.users.add(turn)
      const { client, sessions, active } = worker
      const observer = this.options.observePrompt
      const setupStarted = observer ? performance.now() : 0
      const dedicated = turn.transient || turn.isolated || fresh || Boolean(turn.mcpServers?.length)
      const saved = dedicated ? undefined : sessions.get(turn.sessionId)
      remoteId = saved?.id
      let model = saved?.model ?? null
      const first = !remoteId
      const context = first && !dedicated ? await this.bootstrap?.() : undefined
      turn.signal.throwIfAborted()
      if (!remoteId) {
        const { generation, version } = worker
        const negotiated = await client.newSession(turn.cwd ?? this.options.cwd, {
          ...turn.config, model: turn.config?.model ?? this.options.defaultModel, routeModel: turn.routeModel, providerVersion: worker.version,
          systemPromptAppend: this.options.systemPromptAppend,
          onSession: observer && ((sessionId) => observePrompt(observer, { kind: 'session', sessionId, processGeneration: generation, providerVersion: version })),
          mcpServers: turn.mcpServers, signal: turn.signal, requireMode: this.options.fakeAgy ? undefined : true,
        })
        remoteId = negotiated.sessionId
        const { initial, thoughtLevel, modelConfig, thoughtLevelConfig, multimodal, desktop } = negotiated
        model = negotiated.model
        turn.signal.throwIfAborted()
        if (observer) observePrompt(observer, {
          kind: 'negotiated', sessionId: remoteId, processGeneration: worker.generation, providerVersion: worker.version,
          offer: { model, thoughtLevel, modelConfig, thoughtLevelConfig, multimodal, desktop }, setupMs: performance.now() - setupStarted,
        })
        turn.onNegotiated?.({ model, thoughtLevel, modelConfig, thoughtLevelConfig, multimodal, desktop, providerVersion: worker.version }, initial)
      }
      turn.signal.throwIfAborted()
      if (active.has(remoteId) || worker.retiring.has(remoteId)) return 'failed'
      ownsSession = true
      active.set(remoteId, { turn, filter: antigravityUpdateFilter(), signal, invalidMode })
      const prompt = (context ?? []).map(({ name, text }) =>
        ({ type: 'text' as const, text, _meta: { 'hachimi/context': name } }))
      const id = remoteId
      const runningWorker = worker
      prompted = true
      const promptStarted = observer ? performance.now() : 0
      const freshSession = !worker.seenSessions.has(id)
      worker.seenSessions.add(id)
      const { run, recording } = worker.usage.prompt(client, id, [...prompt, ...(turn.blocks ?? [{ type: 'text', text: turn.text }])], {
        context: turn.usage, fresh: freshSession, version: worker.version, model, signal,
      })
      const quiescence = run.then(() => undefined, async (error: unknown) => {
        if (!(error instanceof RequestError)) await runningWorker.process.closed
      }).finally(() => recording)
      const retired = Promise.withResolvers<'cancelled' | 'interrupted_unknown'>()
      cancellation = addAbortListener(signal, () => {
        void client.cancel(id).catch(() => undefined)
        timeout = setTimeout(() => {
          active.delete(id)
          sessions.delete(turn.sessionId)
          if (runningWorker.users.size > 1) {
            runningWorker.retiring.add(id)
            void quiescence.finally(() => runningWorker.retiring.delete(id)).catch(() => undefined)
            turn.onIsolated?.(quiescence)
            retired.resolve('cancelled')
          } else {
            runningWorker.stopping ??= runningWorker.process.stop()
            void runningWorker.stopping.then(() => retired.resolve('cancelled'), () => retired.resolve('interrupted_unknown'))
          }
        }, 2000).unref()
      })
      const response = await Promise.race([run, retired.promise])
      if (observer && typeof response !== 'string') observePrompt(observer, {
        kind: 'prompt', usage: Reflect.get(response, 'usage'), elapsedMs: performance.now() - promptStarted,
      })
      if (invalidMode.signal.aborted) return 'interrupted_unknown'
      if (typeof response === 'string') return response
      if (first && !dedicated && !turn.signal.aborted) sessions.set(turn.sessionId, { id, model })
      if (turn.signal.aborted || response.stopReason === 'cancelled') return 'cancelled'
      return response.stopReason === 'end_turn' ? 'completed' : 'failed'
    } catch (error) {
      const status = providerStatus(error)
      if (status !== undefined && (!turn.routeModel || status !== 429 || prompted)) turn.onProviderError?.(status)
      if (prompted && worker && (worker.stopping || worker.exited || !(error instanceof RequestError))) {
        if (worker.stopping && turn.signal.aborted) {
          const drained = await worker.stopping.then(() => true, () => false)
          if (drained) return 'cancelled'
        }
        if (!worker.exited) {
          worker.stopping ??= worker.process.stop()
          void worker.stopping.catch(() => undefined)
        }
        turn.onIsolated?.(worker.process.closed)
        return 'interrupted_unknown'
      }
      if (invalidMode.signal.aborted) return 'interrupted_unknown'
      return turn.signal.aborted ? 'cancelled' : 'failed'
    } finally {
      worker?.users.delete(turn)
      if (remoteId && ownsSession) worker?.active.delete(remoteId)
      cancellation?.[Symbol.dispose]()
      clearTimeout(timeout)
      try {
        turn.onDisconnected?.()
      } finally {
        try {
          if (fresh && worker && !worker.exited) await (worker.stopping ??= worker.process.stop())
          else if (worker && !worker.users.size && (worker.detached || worker.retiring.size) && !worker.stopping && !worker.exited) {
            worker.stopping = worker.process.stop()
            void worker.stopping.catch(() => undefined)
          }
        } finally {
          if (fresh) await worker?.usage.drain()
          await cleanup?.()
        }
      }
    }
  }

  async retire() {
    const current = this.starting
    this.starting = undefined
    const worker = await current?.catch(() => undefined)
    if (!worker || worker.exited) return
    worker.detached = true
    if (!worker.users.size) await (worker.stopping ??= worker.process.stop())
  }

  async close() {
    this.closing = true
    const stopWorkers = () => Promise.allSettled([...this.workers].map(async (worker) => {
      try { await (worker.stopping ??= worker.process.stop()) }
      finally { await worker.usage.drain() }
    }))
    const [initial] = await Promise.all([stopWorkers(), Promise.allSettled(this.pendingStarts)])
    const remaining = await stopWorkers()
    const failure = [...initial, ...remaining].find((result) => result.status === 'rejected')
    if (failure) throw failure.reason
  }

  private getWorker() {
    if (this.starting) return this.starting
    const pending = this.launch(() => {
      if (this.starting === pending) this.starting = undefined
    })
    this.starting = pending
    return pending
  }

  private launch(clear?: () => void, options = this.options) {
    const pending = this.start(options, clear)
    this.pendingStarts.add(pending)
    const remove = () => this.pendingStarts.delete(pending)
    void pending.then(remove, remove)
    return pending
  }

  private async start(options: LaunchOptions, clear?: () => void) {
    try {
      const process = await launchManagedAcpProcess(options, this.register, this.unregister)
      const active: Worker['active'] = new Map()
      const client = connectAcpClient(process, {
        onWireUsage: this.options.observePrompt && ((sessionId, wire, decoded) => {
          if (active.has(sessionId)) observePrompt(this.options.observePrompt, { kind: 'usage', wire, decoded })
        }),
        onMode(sessionId, mode) {
          if (mode === 'accept-edits') return
          const state = active.get(sessionId)
          state?.turn.onDisconnected?.()
          state?.invalidMode.abort()
        },
        filterUpdate(sessionId, update) {
          const state = active.get(sessionId)
          return state && !state.signal.aborted ? state.filter(update) : update
        },
        onUpdate: (update) => {
          const state = active.get(update.sessionId)
          if (state && this.options.observePrompt && 'toolCallId' in update) {
            observePrompt(this.options.observePrompt, { kind: 'tool', id: update.toolCallId })
          }
          if (state?.signal.aborted) return state.turn.onDrainingUpdate?.(update)
          return state?.turn.onUpdate(update)
        },
        async onPermission(request, signal) {
          const state = active.get(request.sessionId)
          if (!state || state.signal.aborted) return { outcome: 'cancelled' }
          return state.turn.onPermission(request, AbortSignal.any([signal, state.signal]))
        },
      })
      const generation = ++this.generation
      const worker: Worker = {
        client, process, active, sessions: new Map(), seenSessions: new Set(), exited: false, generation, version: null,
        retiring: new Set(), users: new Set(),
        usage: processPromptUsage(process, generation, this.options.usageSink),
      }
      this.workers.add(worker)
      const onClose = () => {
        worker.exited = true
        for (const turn of worker.users) turn.onDisconnected?.()
        client.close()
        void worker.usage.drain().then(() => this.workers.delete(worker))
        clear?.()
      }
      void process.closed.then(onClose, onClose)
      try {
        if (this.closing) throw new Error('网关正在退出')
        const deadline = AbortSignal.timeout(10000)
        const abort = addAbortListener(deadline, () => { void process.stop().catch(() => undefined) })
        try {
          const result = await client.initialize()
          worker.version = result.agentInfo?.version ?? null
        } finally {
          abort[Symbol.dispose]()
        }
        return worker
      } catch (error) {
        await process.stop()
        throw error
      }
    } catch (error) {
      clear?.()
      throw error
    }
  }
}
