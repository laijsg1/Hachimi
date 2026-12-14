import type { UsageContext } from '../model-usage-types.ts'
import type { FailureDiagnosticObserver, ModelTierDiagnostic } from '../observability-types.ts'
import { observeFailureDiagnostic } from '../observability-types.ts'
import { addAbortListener } from 'node:events'
import { classifyRouterAcpError } from './failure-diagnostics.ts'
import { modelJsonText } from './model-json.ts'
import type { RouterAcpExecutor, RouterResolvedModel, RouterRound } from './router-acp-executor.ts'
import type { ModelTier } from './router-tier-negotiation.ts'

type Status = Awaited<ReturnType<RouterAcpExecutor['execute']>>
export type InferOptions = {
  beforePrompt?: () => void
  maxOutputBytes?: number
  onUsage?: RouterRound['onUsage']
  timeoutMs?: number
}
type Lane = 'foreground' | 'background'
type BackgroundGate = (() => boolean) & {
  status?: () => 'allowed' | 'preempted' | 'unavailable'
  reason?: () => 'allowed' | 'preempted' | 'ram_gate' | 'exclusive'
}
type BackgroundReason = 'allowed' | 'preempted' | 'ram_gate' | 'exclusive' | 'unknown_unavailable'
type Job = {
  round: RouterRound
  lane: Lane
  controller: AbortController
  preempted: boolean
  timedOut: boolean
  diagnostic?: ModelTierDiagnostic
  resolved?: RouterResolvedModel
  settle: (status: Status) => void
}

export type { ModelTierDiagnostic }
export type InferResult =
  | {
    outcome: 'ok'
    text: string
    resolvedModel?: string | null
    resolvedTier?: ModelTier | null
    resolvedThoughtLevel?: string | null
  }
  | { outcome: 'preempted'; diagnostic?: ModelTierDiagnostic }
  | { outcome: 'failed'; diagnostic?: ModelTierDiagnostic }
export const defaultZeroToolForegroundTimeoutMs = 35_000
export const defaultCoordForegroundTimeoutMs = 105_000
export const defaultBackgroundHydrogenTimeoutMs = 60_000
export const defaultBackgroundNeonTimeoutMs = 180_000

function defaultChannelTimeoutMs(round: Pick<RouterRound, 'mode' | 'tier'>, lane: Lane): number {
  if (lane === 'foreground') {
    return round.mode === 'coord' ? defaultCoordForegroundTimeoutMs : defaultZeroToolForegroundTimeoutMs
  }
  return round.tier === 'neon' ? defaultBackgroundNeonTimeoutMs : defaultBackgroundHydrogenTimeoutMs
}

function backgroundDiagnostic(reason: Exclude<BackgroundReason, 'allowed'>, tier?: ModelTier): ModelTierDiagnostic {
  if (reason === 'preempted') return { code: 'preempted', detail: 'background_preempted', tier, executorStatus: 'cancelled' }
  if (reason === 'ram_gate') return { code: 'ram_gate', detail: 'memory_budget_ram_gate', tier, executorStatus: 'cancelled' }
  if (reason === 'exclusive') return { code: 'model_unavailable', detail: 'memory_budget_exclusive', tier, executorStatus: 'cancelled' }
  return { code: 'unknown', detail: 'background_gate_unavailable', tier, executorStatus: 'cancelled' }
}

export class ModelTierChannel {
  private readonly executor: RouterAcpExecutor
  private readonly queues: Record<Lane, Job[]> = { foreground: [], background: [] }
  private readonly backgroundAllowed: BackgroundGate
  private readonly failureObserver?: FailureDiagnosticObserver
  private current?: Job
  private drain?: Promise<void>
  private retirement?: Promise<void>
  private closed = false

  constructor(
    executor: RouterAcpExecutor,
    backgroundAllowed: BackgroundGate = () => true,
    failureObserver?: FailureDiagnosticObserver,
  ) {
    this.executor = executor
    this.backgroundAllowed = backgroundAllowed
    this.failureObserver = failureObserver
  }

  get coordinating() {
    return this.current?.round.mode === 'coord' && !this.current.round.signal.aborted
  }

  available() {
    return !this.closed && !this.retirement && this.executor.available()
  }

  private backgroundReason(): BackgroundReason {
    if (this.backgroundAllowed.reason) return this.backgroundAllowed.reason()
    if (this.backgroundAllowed.status) {
      const status = this.backgroundAllowed.status()
      return status === 'unavailable' ? 'unknown_unavailable' : status
    }
    return this.backgroundAllowed() ? 'allowed' : 'preempted'
  }

  private emitChannelFailure(round: RouterRound, diagnostic: ModelTierDiagnostic) {
    observeFailureDiagnostic(this.failureObserver, {
      source: 'model_tier_channel',
      code: diagnostic.code,
      ...(diagnostic.detail !== undefined && { detail: diagnostic.detail }),
      ...(diagnostic.tier !== undefined && { tier: diagnostic.tier }),
      ...(diagnostic.resolvedModel !== undefined && { resolvedModel: diagnostic.resolvedModel }),
      ...(diagnostic.resolvedTier !== undefined && { resolvedTier: diagnostic.resolvedTier }),
      ...(diagnostic.resolvedThoughtLevel !== undefined && { resolvedThoughtLevel: diagnostic.resolvedThoughtLevel }),
      ...(diagnostic.executorStatus !== undefined && { executorStatus: diagnostic.executorStatus }),
      ...(diagnostic.rawErrorCode !== undefined && { rawErrorCode: diagnostic.rawErrorCode }),
      ...(diagnostic.rejectionReason !== undefined && { rejectionReason: diagnostic.rejectionReason }),
      ...(diagnostic.rejectedFrameType !== undefined && { rejectedFrameType: diagnostic.rejectedFrameType }),
      ...(diagnostic.rejectedToolName !== undefined && { rejectedToolName: diagnostic.rejectedToolName }),
      ...(round.usage.productSessionId !== undefined && { sessionId: round.usage.productSessionId }),
      timestampMs: Date.now(),
    })
  }

  private executeInternal(
    round: RouterRound,
    lane: Lane = 'foreground',
    timeoutMs = defaultChannelTimeoutMs(round, lane),
  ): Promise<{ status: Status; preempted: boolean; diagnostic?: ModelTierDiagnostic; resolved?: RouterResolvedModel }> {
    if (round.signal.aborted) {
      const diag: ModelTierDiagnostic = {
        code: round.signal.reason === 'watchdog' ? 'timeout' : 'preempted',
        detail: round.signal.reason === 'watchdog' ? 'caller_watchdog_aborted' : 'caller_aborted',
        tier: round.tier,
        executorStatus: 'cancelled',
      }
      round.onDiagnostic?.(diag)
      return Promise.resolve({ status: 'cancelled', preempted: round.signal.reason !== 'watchdog', diagnostic: diag })
    }
    if (!this.available()) {
      const detail = this.closed ? 'channel_closed' : this.retirement ? 'channel_retiring' : 'executor_unavailable'
      const diag: ModelTierDiagnostic = { code: 'model_unavailable', detail, tier: round.tier, executorStatus: 'failed' }
      round.onDiagnostic?.(diag)
      this.emitChannelFailure(round, diag)
      return Promise.resolve({ status: 'failed', preempted: false, diagnostic: diag })
    }
    if (lane === 'background' && round.mode !== 'zero_tool') {
      const diag: ModelTierDiagnostic = { code: 'acp_protocol_error', detail: 'background_requires_zero_tool', tier: round.tier, executorStatus: 'failed' }
      round.onDiagnostic?.(diag)
      this.emitChannelFailure(round, diag)
      return Promise.resolve({ status: 'failed', preempted: false, diagnostic: diag })
    }
    if (lane === 'background') {
      const bg = this.backgroundReason()
      if (bg !== 'allowed') {
        const diag = backgroundDiagnostic(bg, round.tier)
        round.onDiagnostic?.(diag)
        if (bg !== 'preempted') this.emitChannelFailure(round, diag)
        return Promise.resolve({ status: 'cancelled', preempted: bg === 'preempted', diagnostic: diag })
      }
    }
    const controller = new AbortController()
    const signal = AbortSignal.any([round.signal, controller.signal])
    const result = Promise.withResolvers<{ status: Status; preempted: boolean; diagnostic?: ModelTierDiagnostic; resolved?: RouterResolvedModel }>()
    const queue = this.queues[lane]
    let settled = false
    const job: Job = {
      round: {
        ...round,
        signal,
        onResolved: (info) => {
          job.resolved = info
          round.onResolved?.(info)
        },
        onDiagnostic: (diag) => {
          job.diagnostic = diag
          round.onDiagnostic?.(diag)
        },
      },
      lane,
      controller,
      preempted: false,
      timedOut: false,
      settle: (status) => {
        if (settled) return
        settled = true
        const resolvedFields = job.resolved
          ? {
              resolvedModel: job.resolved.model,
              resolvedTier: job.resolved.resolvedTier,
              resolvedThoughtLevel: job.resolved.thoughtLevel,
            }
          : {}
        let diagnostic = job.diagnostic
        if (status !== 'completed') {
          if (job.preempted) {
            diagnostic = diagnostic?.code === 'preempted'
              ? { ...resolvedFields, ...diagnostic, executorStatus: status }
              : { code: 'preempted', detail: 'foreground_preempted', tier: round.tier, ...resolvedFields, executorStatus: status }
          } else if (job.timedOut) {
            diagnostic = { code: 'timeout', detail: 'channel_watchdog_timeout', tier: round.tier, ...resolvedFields, executorStatus: status }
          } else if (diagnostic) {
            diagnostic = { ...resolvedFields, ...diagnostic, executorStatus: diagnostic.executorStatus ?? status }
          } else if (round.signal.aborted) {
            diagnostic = {
              code: round.signal.reason === 'watchdog' ? 'timeout' : 'preempted',
              detail: round.signal.reason === 'watchdog' ? 'caller_watchdog_aborted' : 'caller_aborted',
              tier: round.tier,
              ...resolvedFields,
              executorStatus: status,
            }
          } else {
            diagnostic = {
              code: 'unknown',
              detail: 'executor_status_' + status,
              tier: round.tier,
              ...resolvedFields,
              executorStatus: status,
            }
          }
          if (diagnostic !== job.diagnostic) {
            job.diagnostic = diagnostic
            round.onDiagnostic?.(diagnostic)
          }
          if (diagnostic.code !== 'preempted') this.emitChannelFailure(round, diagnostic)
        }
        result.resolve({
          status,
          preempted: job.preempted || (round.signal.aborted && round.signal.reason !== 'watchdog'),
          ...(diagnostic && { diagnostic }),
          ...(job.resolved && { resolved: job.resolved }),
        })
      },
    }
    const deadline = addAbortListener(AbortSignal.timeout(timeoutMs), () => {
      job.timedOut = true
      controller.abort('watchdog')
    })
    const abort = addAbortListener(signal, () => {
      const index = queue.indexOf(job)
      if (index < 0) {
        if (this.current === job && !round.signal.aborted) round.onDisconnected?.()
        return
      }
      queue.splice(index, 1)
      job.settle('cancelled')
    })
    queue.push(job)
    if (lane === 'foreground' && this.current?.lane === 'background') {
      this.current.preempted = true
      this.current.controller.abort('preempted')
    }
    this.pump()
    return result.promise.finally(() => { deadline[Symbol.dispose](); abort[Symbol.dispose]() })
  }

  async execute(round: RouterRound, lane: Lane = 'foreground', timeoutMs = defaultChannelTimeoutMs(round, lane)): Promise<Status> {
    return (await this.executeInternal(round, lane, timeoutMs)).status
  }

  async inferResult(tier: ModelTier, prompt: string, signal: AbortSignal, usage: UsageContext, lane: Lane = 'background', options?: InferOptions): Promise<InferResult> {
    let text = ''
    const limit = options?.maxOutputBytes
    const output = new AbortController()
    const { status, preempted, diagnostic, resolved } = await this.executeInternal({
      mode: 'zero_tool', tier, usage, signal: limit === undefined ? signal : AbortSignal.any([signal, output.signal]),
      blocks: [{ type: 'text', text: prompt }],
      beforePrompt: options?.beforePrompt, onUsage: options?.onUsage,
      text(delta) {
        if (limit === undefined) text = (text + delta).slice(0, 65_537)
        else if (Buffer.byteLength(text) + Buffer.byteLength(delta) > limit) output.abort('max_output_bytes')
        else text += delta
      },
    }, lane, options?.timeoutMs)
    if (output.signal.aborted && !signal.aborted) {
      const overflowDiag: ModelTierDiagnostic = {
        code: 'invalid_output',
        detail: 'max_output_bytes_exceeded',
        tier,
        ...(resolved && {
          resolvedModel: resolved.model,
          resolvedTier: resolved.resolvedTier,
          resolvedThoughtLevel: resolved.thoughtLevel,
        }),
        executorStatus: status,
      }
      return { outcome: 'failed', diagnostic: overflowDiag }
    }
    if (status === 'completed' && !signal.aborted) {
      return {
        outcome: 'ok',
        text: text.length <= 65_536 ? modelJsonText(text) : '',
        ...(resolved && {
          resolvedModel: resolved.model,
          resolvedTier: resolved.resolvedTier,
          resolvedThoughtLevel: resolved.thoughtLevel,
        }),
      }
    }
    const finalDiagnostic: ModelTierDiagnostic = diagnostic ?? {
      code: preempted ? 'preempted' : 'unknown',
      tier,
      executorStatus: status,
    }
    return { outcome: preempted ? 'preempted' : 'failed', diagnostic: finalDiagnostic }
  }

  async infer(tier: ModelTier, prompt: string, signal: AbortSignal, usage: UsageContext, lane: Lane = 'background', options?: InferOptions) {
    const result = await this.inferResult(tier, prompt, signal, usage, lane, options)
    return result.outcome === 'ok' ? result.text : undefined
  }

  private pump() {
    if (this.drain || this.retirement || this.closed) return
    const foreground = this.queues.foreground.shift()
    if (!foreground && this.queues.background.length) {
      const bg = this.backgroundReason()
      if (bg !== 'allowed') {
        for (const queued of this.queues.background.splice(0)) {
          if (bg === 'preempted') queued.preempted = true
          queued.diagnostic = backgroundDiagnostic(bg, queued.round.tier)
          queued.settle('cancelled')
        }
        return
      }
    }
    const job = foreground ?? this.queues.background.shift()
    if (!job) return
    this.current = job
    // A caller may reuse the channel only after this specific job has cleared both owners.
    this.drain = Promise.resolve().then(() => this.executor.execute(job.round)).catch((error: unknown) => {
      if (!job.diagnostic) {
        job.diagnostic = {
          ...classifyRouterAcpError(error, {
            tier: job.round.tier,
            resolvedModel: job.resolved?.model,
            resolvedTier: job.resolved?.resolvedTier,
            resolvedThoughtLevel: job.resolved?.thoughtLevel,
            signal: job.round.signal,
          }),
          executorStatus: 'interrupted_unknown',
        }
      }
      return 'interrupted_unknown' as const
    }).then((status) => {
      this.current = undefined
      this.drain = undefined
      job.settle(status)
      this.pump()
    })
  }

  retire() {
    this.retirement ??= Promise.resolve().then(async () => {
      this.current?.controller.abort('shutdown')
      for (const queue of Object.values(this.queues)) {
        for (const job of queue.splice(0)) {
          job.diagnostic ??= { code: 'model_unavailable', detail: 'channel_retiring', tier: job.round.tier, executorStatus: 'cancelled' }
          job.settle('cancelled')
        }
      }
      try { await this.executor.retire() }
      finally { await this.drain }
    }).finally(() => { this.retirement = undefined })
    return this.retirement
  }

  async close() {
    this.closed = true
    await this.retire()
    await this.executor.close()
  }
}
