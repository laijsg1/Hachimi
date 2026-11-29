import { addAbortListener } from 'node:events'
import { modelJsonText } from './model-json.ts'
import type { RouterAcpExecutor, RouterRound } from './router-acp-executor.ts'
import type { ModelTier } from './router-tier-negotiation.ts'

type Status = Awaited<ReturnType<RouterAcpExecutor['execute']>>
type Lane = 'foreground' | 'background'
type Job = {
  round: RouterRound
  lane: Lane
  controller: AbortController
  settle: (status: Status) => void
}

export class ModelTierChannel {
  private readonly executor: RouterAcpExecutor
  private readonly queues: Record<Lane, Job[]> = { foreground: [], background: [] }
  private readonly backgroundAllowed: () => boolean
  private current?: Job
  private drain?: Promise<void>
  private retirement?: Promise<void>
  private closed = false

  constructor(executor: RouterAcpExecutor, backgroundAllowed = () => true) {
    this.executor = executor
    this.backgroundAllowed = backgroundAllowed
  }

  get coordinating() {
    return this.current?.round.mode === 'coord' && !this.current.round.signal.aborted
  }

  available() {
    return !this.closed && !this.retirement && this.executor.available()
  }

  execute(round: RouterRound, lane: Lane = 'foreground', timeoutMs = lane === 'foreground' ? 15_000 : 30_000): Promise<Status> {
    if (round.signal.aborted) return Promise.resolve('cancelled')
    if (!this.available() || (lane === 'background' && round.mode !== 'zero_tool')) return Promise.resolve('failed')
    if (lane === 'background' && !this.backgroundAllowed()) return Promise.resolve('cancelled')
    const controller = new AbortController()
    const signal = AbortSignal.any([round.signal, controller.signal, AbortSignal.timeout(timeoutMs)])
    const result = Promise.withResolvers<Status>()
    const queue = this.queues[lane]
    const job = { round: { ...round, signal }, lane, controller, settle: result.resolve }
    const abort = addAbortListener(signal, () => {
      const index = queue.indexOf(job)
      if (index < 0) return
      queue.splice(index, 1)
      job.settle('cancelled')
    })
    queue.push(job)
    if (lane === 'foreground' && this.current?.lane === 'background') this.current.controller.abort()
    this.pump()
    return result.promise.finally(() => abort[Symbol.dispose]())
  }

  async infer(tier: ModelTier, prompt: string, signal: AbortSignal, lane: Lane = 'background') {
    let text = ''
    const status = await this.execute({
      mode: 'zero_tool', tier, signal, blocks: [{ type: 'text', text: prompt }],
      text(delta) { text = (text + delta).slice(0, 65_537) },
    }, lane)
    if (status === 'completed' && !signal.aborted) return text.length <= 65_536 ? modelJsonText(text) : ''
  }

  private pump() {
    if (this.drain || this.retirement || this.closed) return
    const foreground = this.queues.foreground.shift()
    if (!foreground && this.queues.background.length && !this.backgroundAllowed()) {
      for (const queued of this.queues.background.splice(0)) queued.settle('cancelled')
      return
    }
    const job = foreground ?? this.queues.background.shift()
    if (!job) return
    this.current = job
    this.drain = this.executor.execute(job.round).then(job.settle, () => job.settle('failed')).finally(() => {
      this.current = undefined
      this.drain = undefined
      this.pump()
    })
  }

  retire() {
    this.retirement ??= Promise.resolve().then(async () => {
      this.current?.controller.abort()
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
