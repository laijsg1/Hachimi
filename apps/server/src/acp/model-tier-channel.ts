import type { UsageContext } from '../model-usage-types.ts'
import { addAbortListener } from 'node:events'
import { modelJsonText } from './model-json.ts'
import type { RouterAcpExecutor, RouterRound } from './router-acp-executor.ts'
import type { ModelTier } from './router-tier-negotiation.ts'

type Status = Awaited<ReturnType<RouterAcpExecutor['execute']>>
type InferOptions = { beforePrompt?: () => void; maxOutputBytes?: number; onUsage?: RouterRound['onUsage'] }
type Lane = 'foreground' | 'background'
type BackgroundGate = (() => boolean) & { status?: () => 'allowed' | 'preempted' | 'unavailable' }
type Job = {
  round: RouterRound
  lane: Lane
  controller: AbortController
  preempted: boolean
  settle: (status: Status) => void
}

export type InferResult = { outcome: 'ok'; text: string } | { outcome: 'preempted' } | { outcome: 'failed' }
export const defaultZeroToolForegroundTimeoutMs = 35_000
export const defaultCoordForegroundTimeoutMs = 75_000

export class ModelTierChannel {
  private readonly executor: RouterAcpExecutor
  private readonly queues: Record<Lane, Job[]> = { foreground: [], background: [] }
  private readonly backgroundAllowed: BackgroundGate
  private current?: Job
  private drain?: Promise<void>
  private retirement?: Promise<void>
  private closed = false

  constructor(executor: RouterAcpExecutor, backgroundAllowed: BackgroundGate = () => true) {
    this.executor = executor
    this.backgroundAllowed = backgroundAllowed
  }

  get coordinating() {
    return this.current?.round.mode === 'coord' && !this.current.round.signal.aborted
  }

  available() {
    return !this.closed && !this.retirement && this.executor.available()
  }

  private backgroundStatus(): 'allowed' | 'preempted' | 'unavailable' {
    if (this.backgroundAllowed.status) return this.backgroundAllowed.status()
    return this.backgroundAllowed() ? 'allowed' : 'preempted'
  }

  private executeInternal(round: RouterRound, lane: Lane = 'foreground', timeoutMs = lane === 'foreground' ? (round.mode === 'coord' ? defaultCoordForegroundTimeoutMs : defaultZeroToolForegroundTimeoutMs) : 60_000): Promise<{ status: Status; preempted: boolean }> {
    if (round.signal.aborted) return Promise.resolve({ status: 'cancelled', preempted: true })
    if (!this.available()) return Promise.resolve({ status: 'failed', preempted: false })
    if (lane === 'background' && round.mode !== 'zero_tool') return Promise.resolve({ status: 'failed', preempted: false })
    if (lane === 'background') {
      const bg = this.backgroundStatus()
      if (bg !== 'allowed') return Promise.resolve({ status: 'cancelled', preempted: bg === 'preempted' })
    }
    const controller = new AbortController()
    const deadline = addAbortListener(AbortSignal.timeout(timeoutMs), () => controller.abort('watchdog'))
    const signal = AbortSignal.any([round.signal, controller.signal])
    const result = Promise.withResolvers<{ status: Status; preempted: boolean }>()
    const queue = this.queues[lane]
    const job: Job = {
      round: { ...round, signal }, lane, controller, preempted: false,
      settle: (status) => result.resolve({ status, preempted: job.preempted || round.signal.aborted }),
    }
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
      this.current.controller.abort()
    }
    this.pump()
    return result.promise.finally(() => { deadline[Symbol.dispose](); abort[Symbol.dispose]() })
  }

  async execute(round: RouterRound, lane: Lane = 'foreground', timeoutMs = lane === 'foreground' ? (round.mode === 'coord' ? defaultCoordForegroundTimeoutMs : defaultZeroToolForegroundTimeoutMs) : 30_000): Promise<Status> {
    return (await this.executeInternal(round, lane, timeoutMs)).status
  }

  async inferResult(tier: ModelTier, prompt: string, signal: AbortSignal, usage: UsageContext, lane: Lane = 'background', options?: InferOptions): Promise<InferResult> {
    let text = ''
    const limit = options?.maxOutputBytes
    const output = new AbortController()
    const { status, preempted } = await this.executeInternal({
      mode: 'zero_tool', tier, usage, signal: limit === undefined ? signal : AbortSignal.any([signal, output.signal]),
      blocks: [{ type: 'text', text: prompt }],
      beforePrompt: options?.beforePrompt, onUsage: options?.onUsage,
      text(delta) {
        if (limit === undefined) text = (text + delta).slice(0, 65_537)
        else if (Buffer.byteLength(text) + Buffer.byteLength(delta) > limit) output.abort()
        else text += delta
      },
    }, lane)
    if (status === 'completed' && !signal.aborted) {
      return { outcome: 'ok', text: text.length <= 65_536 ? modelJsonText(text) : '' }
    }
    return { outcome: preempted ? 'preempted' : 'failed' }
  }

  async infer(tier: ModelTier, prompt: string, signal: AbortSignal, usage: UsageContext, lane: Lane = 'background', options?: InferOptions) {
    const result = await this.inferResult(tier, prompt, signal, usage, lane, options)
    return result.outcome === 'ok' ? result.text : undefined
  }

  private pump() {
    if (this.drain || this.retirement || this.closed) return
    const foreground = this.queues.foreground.shift()
    if (!foreground && this.queues.background.length) {
      const bg = this.backgroundStatus()
      if (bg !== 'allowed') {
        for (const queued of this.queues.background.splice(0)) {
          if (bg === 'preempted') queued.preempted = true
          queued.settle('cancelled')
        }
        return
      }
    }
    const job = foreground ?? this.queues.background.shift()
    if (!job) return
    this.current = job
    // A caller may reuse the channel only after this specific job has cleared both owners.
    this.drain = Promise.resolve().then(() => this.executor.execute(job.round)).catch(() => 'interrupted_unknown' as const).then((status) => {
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
        for (const job of queue.splice(0)) job.settle('cancelled')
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
