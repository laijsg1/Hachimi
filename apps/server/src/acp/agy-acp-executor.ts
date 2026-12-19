import { randomUUID } from 'node:crypto'
import { rmdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { setupWorkerSession, WorkerModelUnreportedError } from './worker-session-setup.ts'
import type { WorkerSetup } from './agent-executor.ts'
import type { createSessionCache } from './session-cache-home.ts'
import type { UsageCapture } from '../model-usage-types.ts'
import { startWorker } from './worker-process.ts'
import type { Worker } from './worker-process.ts'
import type { ModelUsageSink } from '../model-usage-types.ts'
import { addAbortListener } from 'node:events'
import { RequestError } from '@agentclientprotocol/sdk'
import { antigravityUpdateFilter } from './antigravity-filter.ts'
import type { AgentExecutor, AgentTurn } from './agent-executor.ts'
import type { LaunchOptions } from './process-launcher.ts'

import { maxPromptBytes, separateAdjacentTextBlocks } from './prompt-wire.ts'
import { PromptTooLarge } from '../services/prompt-blocks.ts'
import { observePrompt } from './prompt-observer.ts'
import type { PromptObserver } from './prompt-observer.ts'
import type { ProjectLaunch } from './project-execution.ts'
import { prepareWorkerHome } from './worker-home-profile.ts'

export const defaultWorkerModelRetryDelayMs = 250

type ExecutorOptions = LaunchOptions & {
  cancelMs?: number
  modelRetryDelayMs?: number
  systemPromptAppend?: string; projectLaunch?: ProjectLaunch; scopedLaunch?: ProjectLaunch
  sessionCache?: ReturnType<typeof createSessionCache>; remoteCache?: boolean; observePrompt?: PromptObserver; usageSink?: ModelUsageSink
}

type Bootstrap = () => Promise<readonly { name: string; text: string }[]>

function providerStatus(error: unknown) {
  if (!(error instanceof RequestError)) return
  const { data, code } = error
  if (code === -32000 && typeof data === 'object' && data && 'status' in data && typeof data.status === 'number') return data.status
  if (code === -32000 && /^rate limit/iu.test(error.message)) return 429
  if (code === -32000 && /^(?:authentication required|unauthorized)/iu.test(error.message)) return 401
  if (code === -32000 || code === 401 || code === 403 || code === 429) return code
}

async function awaitWithinSignal(promise: Promise<unknown>, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      abort[Symbol.dispose]()
      resolve(ok)
    }
    const abort = addAbortListener(signal, () => finish(false))
    void promise.then(() => finish(true), () => finish(true))
  })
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

  get sessionCacheBackend() {
    return this.options.remoteCache ? 'socket' as const : this.options.sessionCache ? 'local' as const : undefined
  }

  async execute(turn: AgentTurn) {
    if (turn.invocationId || !this.options.observePrompt) return this.run(turn)
    const invocationId = randomUUID()
    const observer = this.options.observePrompt
    observePrompt(observer, { kind: 'start', mode: 'worker', invocationId })
    let status: Awaited<ReturnType<AgentExecutor['execute']>> = 'failed'
    try {
      status = await this.run({ ...turn, invocationId })
      return status
    } finally { observePrompt(observer, { kind: 'end', status, invocationId }) }
  }

  private async run(turn: AgentTurn): ReturnType<AgentExecutor['execute']> {
    if (turn.signal.aborted || this.closing) {
      turn.continuation?.onQuiescent({ sent: false, drained: true, cached: false })
      return 'cancelled'
    }
    let cancellation: ReturnType<typeof addAbortListener> | undefined
    let softCancel: ReturnType<typeof setTimeout> | undefined
    let timeout: ReturnType<typeof setTimeout> | undefined
    let worker: Worker | undefined
    let remoteId: string | undefined
    let prompted = false
    let ownsSession = false
    const continuation = turn.continuation
    const fresh = Boolean(continuation || turn.scopedReport || turn.project || this.options.localScope || this.options.executorSocket && this.options.remoteCache)
      || (turn.freshProcess ?? Boolean(turn.mcpServers?.length))
    let cache: Awaited<ReturnType<NonNullable<ExecutorOptions['sessionCache']>['activate']>> | undefined
    let setup: WorkerSetup | undefined
    let sessionConfig: Awaited<ReturnType<typeof setupWorkerSession>> | undefined
    let usage: UsageCapture | undefined
    let contextTokens: number | undefined
    let modelCallMs: number | undefined
    let retain = false
    let preserveUnsent = false
    let nonRetryable = false
    let endTurn = false
    let promptSettled = false
    let forceStopped = false
    let recording: Promise<unknown> | undefined
    let cleanup: (() => Promise<void>) | undefined
    const invalidMode = new AbortController()
    const signal = AbortSignal.any([turn.signal, invalidMode.signal])
    const retired = Promise.withResolvers<'cancelled' | 'interrupted_unknown'>()
    let toolsDrained = true
    const executeBody = async (): ReturnType<AgentExecutor['execute']> => {
    try {
      let launch = this.options
      if (continuation && this.sessionCacheBackend === 'local') {
        cache = await this.options.sessionCache!.activate(continuation.activation, Boolean(this.options.fakeAgy))
      }
      const scope = continuation?.activation
      const project = turn.project ?? turn.scopedReport ?? (scope && { cwd: scope.cwd, reportScope: scope.reportScope })
      const prepare = turn.project ? this.options.projectLaunch : project ? this.options.scopedLaunch : undefined
      if (project && prepare) {
        const prepared = await prepare({ ...project, runHome: cache?.home, activation: scope })
        cleanup = prepared.cleanup
        launch = { ...prepared.options, preferredMode: prepared.options.preferredMode ?? this.options.preferredMode }
      } else if (turn.project) throw new Error('project_execution_unavailable')
      else if (project) {
        if (this.sessionCacheBackend === 'socket') {
          launch = { ...launch, projectSocketScope: { cwd: project.cwd, reportScope: project.reportScope, activation: scope, scoped: true } }
        } else if (scope && cache && this.options.fakeAgy) {
          if (launch.args.includes('--include-default-customizations=false')) {
            await prepareWorkerHome(cache.home)
          }
          launch = {
            ...launch,
            cwd: scope.cwd,
            home: cache.home,
            workerActivation: scope,
            ...(!launch.localScope && {
              localScope: {
                ...(this.options.brokerPort !== undefined && { brokerPort: this.options.brokerPort }),
                workspace: this.options.cwd,
              },
            }),
          }
        } else throw new Error('session_cache_launch_unavailable')
      }
      if (cache && scope) {
        const current = await this.options.sessionCache!.credential(cache.home, Boolean(this.options.fakeAgy))
        const matched = current.account === scope.account && current.credential === scope.credential
        const keychainValid = !matched && process.platform === 'darwin' && !current.reusable && current.credential === 'anonymous'
          && Boolean(await continuation?.verifyIdentity?.())
        if (!matched && !keychainValid) throw new Error('worker_credential_snapshot_changed')
      }
      const observer = this.options.observePrompt
      const dedicated = turn.transient || turn.isolated || fresh || Boolean(turn.mcpServers?.length)
      const setupTimeoutMs = Math.min(60_000, 45_000 + (turn.mcpServers?.length ?? 0) * 500)
      const setupBoundary = AbortSignal.any([turn.signal, AbortSignal.timeout(setupTimeoutMs)])
      let model: string | null = null
      let first = false
      let context: readonly { name: string; text: string }[] | undefined
      let modelUnreportedRetries = 0
      for (;;) {
        for (;;) {
          if (this.closing) return 'cancelled'
          turn.signal.throwIfAborted()
          if (setupBoundary.aborted) throw new WorkerModelUnreportedError(false)
          worker = await (fresh ? this.launch(undefined, launch) : this.getWorker())
          if (fresh) break
          if (worker.stopping) await worker.stopping
          else if (!worker.detached && !worker.exited) break
        }
        if (this.closing) return 'cancelled'
        turn.signal.throwIfAborted()
        if (setupBoundary.aborted) throw new WorkerModelUnreportedError(false)
        worker.users.add(turn)
        const saved = dedicated ? undefined : worker.sessions.get(turn.sessionId)
        remoteId = saved?.id
        model = saved?.model ?? null
        first = !remoteId
        if (context === undefined && first && !dedicated) context = await this.bootstrap?.()
        turn.signal.throwIfAborted()
        if (!remoteId) {
          try {
            sessionConfig = await setupWorkerSession(worker, turn, {
              ...this.options, preferredMode: launch.preferredMode, fake: Boolean(this.options.fakeAgy), observer,
              signal: setupBoundary,
              onSession(id) { remoteId = id },
              onSessionAbandoned(id) { if (remoteId === id) remoteId = undefined },
            })
          } catch (error) {
            const retryableError = error instanceof WorkerModelUnreportedError && error.retryable
            const canRetry = retryableError
              && !this.options.fakeAgy
              && !continuation?.activation.sessionId
              && !this.closing
              && !turn.signal.aborted
              && !setupBoundary.aborted
              && modelUnreportedRetries < 1
            if (!canRetry) throw error
            modelUnreportedRetries++
            error.consumeRetry()
            worker.users.delete(turn)
            if (fresh && worker.users.size === 0) {
              const stale = worker
              if (!stale.exited) await (stale.stopping ??= stale.process.stop(false))
              await stale.process.closed.catch(() => undefined)
              await stale.usage.drain()
              if (stale.process.disconnected) {
                const ok = await awaitWithinSignal(stale.process.disconnected, setupBoundary)
                if (this.closing || turn.signal.aborted) return 'cancelled'
                if (!ok) throw error
              }
              if (!stale.exited || stale.process.drained?.() === false) throw error
              worker = undefined
              if (launch.localScope && !launch.localScope.project) {
                const root = launch.localScope.workspace ?? launch.cwd
                const target = scope?.reportScope ? join(root, 'reports', scope.reportScope) : (turn.cwd ?? this.options.cwd)
                if (dirname(target) === join(root, 'reports') && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(basename(target))) {
                  await rmdir(target).catch(() => undefined)
                }
              }
            }
            if (this.closing || turn.signal.aborted) return 'cancelled'
            if (setupBoundary.aborted) throw error
            const retryDelayMs = this.options.modelRetryDelayMs ?? defaultWorkerModelRetryDelayMs
            if (retryDelayMs > 0) await delay(retryDelayMs, undefined, { signal: setupBoundary })
            continue
          }
          setup = sessionConfig.setup
          remoteId = setup.sessionId
          model = setup.model
          if (!continuation) turn.onNegotiated?.(sessionConfig.negotiated, sessionConfig.initial)
        }
        if (saved && remoteId && observer) observePrompt(observer, {
          kind: 'session', invocationId: turn.invocationId, mode: 'worker', sessionId: remoteId,
          processGeneration: worker.generation, providerVersion: worker.version, path: 'hot',
        })
        break
      }
      const { client, sessions, active } = worker
      const payload = continuation ? await continuation.blocks(setup?.path === 'resume' ? 'delta' : 'seed')
        : turn.blocks ?? [{ type: 'text' as const, text: turn.text }]
      turn.signal.throwIfAborted()
      if (worker.sessionModes.get(remoteId)?.invalid) {
        if (sessions.get(turn.sessionId)?.id === remoteId) sessions.delete(turn.sessionId)
        return 'interrupted_unknown'
      }
      if (active.has(remoteId) || worker.retiring.has(remoteId)) return 'failed'
      ownsSession = true
      active.set(remoteId, { turn, filter: antigravityUpdateFilter(), signal, invalidMode })
      const prompt = (context ?? []).map(({ name, text }) =>
        ({ type: 'text' as const, text, _meta: { 'hachimi/context': name } }))
      const wirePrompt = separateAdjacentTextBlocks([...prompt, ...payload])
      if (Buffer.byteLength(JSON.stringify(wirePrompt)) > maxPromptBytes) {
        preserveUnsent = continuation?.activation.preserveSnapshot === true
        nonRetryable = true
        throw new PromptTooLarge()
      }
      const id = remoteId
      const runningWorker = worker
      if (continuation && setup && sessionConfig) {
        turn.onNegotiated?.(sessionConfig.negotiated, sessionConfig.initial)
        continuation.beforePrompt(setup)
      }
      if (turn.beforePrompt?.() === false) {
        invalidMode.abort()
        return 'interrupted_unknown'
      }
      turn.signal.throwIfAborted()
      prompted = true
      const promptStarted = observer ? performance.now() : 0
      const tracked = worker.usage.prompt(client, id, wirePrompt, {
        context: turn.usage, version: worker.version, model, signal, homeScope: continuation?.activation.homeScope,
        onCaptured(capture) { usage = capture }, beforeCollect: continuation ? turn.onDisconnected : undefined,
      })
      const { run } = tracked
      recording = tracked.recording
      const quiescence = run.then(() => undefined, async (error: unknown) => {
        if (!(error instanceof RequestError)) await runningWorker.process.closed
      }).finally(() => recording)
      cancellation = addAbortListener(signal, () => {
        const cancel = () => { if (!promptSettled) void client.cancel(id).catch(() => undefined) }
        const pending = signal.reason === 'user_cancel' && turn.pendingWrite?.()
        if (pending) {
          const delay = Math.min(5000, Math.floor((this.options.cancelMs ?? 5000) / 2))
          const window = new Promise<void>(resolve => { softCancel = setTimeout(resolve, delay).unref() })
          void Promise.race([pending, window]).then(cancel)
        } else cancel()
        timeout = setTimeout(() => {
          forceStopped = true
          active.delete(id)
          sessions.delete(turn.sessionId)
          if (runningWorker.users.size > 1) {
            runningWorker.retiring.add(id)
            void quiescence.finally(() => runningWorker.retiring.delete(id)).catch(() => undefined)
            turn.onIsolated?.(quiescence)
            retired.resolve('cancelled')
          } else {
            runningWorker.stopping ??= runningWorker.process.stop()
            void runningWorker.stopping.then(() => {
              const drained = runningWorker.process.drained?.()
              const cancelled = turn.signal.aborted && !invalidMode.signal.aborted && drained !== false
                && (!continuation || (turn.signal.reason === 'user_cancel' && runningWorker.exited && drained === true))
              retired.resolve(cancelled ? 'cancelled' : 'interrupted_unknown')
            }, () => retired.resolve('interrupted_unknown'))
          }
        }, this.options.cancelMs ?? 5000).unref()
      })
      const response = await Promise.race([run, retired.promise])
      if (observer && typeof response !== 'string') observePrompt(observer, {
        kind: 'prompt', invocationId: turn.invocationId, usage: Reflect.get(response, 'usage'), elapsedMs: performance.now() - promptStarted,
      })
      if (invalidMode.signal.aborted) return 'interrupted_unknown'
      if (typeof response === 'string') return response
      if (forceStopped) return await retired.promise
      promptSettled = response.stopReason === 'end_turn' || response.stopReason === 'cancelled'
      endTurn = response.stopReason === 'end_turn'
      if (endTurn) turn.onEndTurn?.()
      modelCallMs = Date.now()
      contextTokens = active.get(id)?.contextTokens
      if (first && !dedicated && !turn.signal.aborted) sessions.set(turn.sessionId, { id, model })
      if (turn.signal.aborted || response.stopReason === 'cancelled') return 'cancelled'
      return response.stopReason === 'end_turn' ? 'completed' : 'failed'
    } catch (error) {
      if (error instanceof PromptTooLarge) {
        nonRetryable = true
        throw error
      }
      const status = providerStatus(error)
      if (status !== undefined && (!turn.routeModel || status !== 429 || prompted)) turn.onProviderError?.(status)
      if (prompted && worker && (worker.stopping || worker.exited || !(error instanceof RequestError))) {
        if (forceStopped) return invalidMode.signal.aborted ? 'interrupted_unknown' : await retired.promise
        if (worker.stopping && turn.signal.aborted && !continuation && !invalidMode.signal.aborted) {
          const drained = await worker.stopping.then(() => worker?.process.drained?.() !== false, () => false)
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
      if (remoteId && worker) {
        if (ownsSession) worker.active.delete(remoteId)
        if (invalidMode.signal.aborted && worker.sessions.get(turn.sessionId)?.id === remoteId) worker.sessions.delete(turn.sessionId)
        if (worker.sessions.get(turn.sessionId)?.id !== remoteId) worker.sessionModes.delete(remoteId)
      }
      cancellation?.[Symbol.dispose]()
      clearTimeout(softCancel)
      clearTimeout(timeout)
      try {
        const disconnected = await turn.onDisconnected?.()
        if (disconnected === false) toolsDrained = false
      } catch {
        toolsDrained = false
      }
      try {
        const maintenance = continuation?.activation.maintenance === true
        const staleAutoDeliver = signal.reason === 'stale_background_auto_deliver'
        preserveUnsent = toolsDrained && !prompted && continuation?.activation.preserveSnapshot === true
        retain = Boolean(toolsDrained && promptSettled && !staleAutoDeliver && (!maintenance || (endTurn && !signal.aborted && await continuation?.verifyIdentity?.().catch(() => false))))
        if (fresh && worker && !worker.exited) {
          if (continuation && promptSettled) await recording
          if (forceStopped && worker.stopping) await worker.stopping.catch(() => undefined)
          else await (worker.stopping ??= worker.process.stop(Boolean(retain || preserveUnsent)))
        }
        else if (worker && !worker.users.size && (worker.detached || worker.retiring.size) && !worker.stopping && !worker.exited) {
          worker.stopping = worker.process.stop()
          void worker.stopping.catch(() => undefined)
        }
      } finally {
        if (fresh) await worker?.usage.drain()
        const processDrained = Boolean(worker?.exited && worker.process.drained?.())
        let cached = false
        try {
          if (cache && (!worker || processDrained)) {
            cached = await cache.finish(toolsDrained && retain ? setup?.sessionId : undefined, toolsDrained && preserveUnsent)
          } else if (continuation && processDrained && toolsDrained && (retain || preserveUnsent)) {
            cached = Boolean(await worker?.process.stored?.())
          }
        } finally {
          await cleanup?.()
          continuation?.onQuiescent({
            setup, sent: prompted, cached: toolsDrained && cached,
            drained: (worker ? processDrained : !prompted) && toolsDrained,
            nonRetryable, usage, modelCallMs, contextTokens,
          })
        }
      }
    }
    }
    const status = await executeBody()
    return toolsDrained ? status : 'interrupted_unknown'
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
    const pending = startWorker(options, {
      register: this.register, unregister: this.unregister, observer: this.options.observePrompt, usageSink: this.options.usageSink,
      nextGeneration: () => ++this.generation, workers: this.workers, closing: () => this.closing, clear,
    })
    this.pendingStarts.add(pending)
    const remove = () => this.pendingStarts.delete(pending)
    void pending.then(remove, remove)
    return pending
  }

}
