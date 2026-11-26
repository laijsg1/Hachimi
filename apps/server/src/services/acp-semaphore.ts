import { addAbortListener } from 'node:events'

export class AcpSemaphore {
  private available: number
  private readonly pending = new Set<() => void>()

  constructor(concurrency = 1) {
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error('并发上限无效')
    this.available = concurrency
  }

  async run<Result>(signal: AbortSignal, operation: () => Promise<Result>) {
    await this.acquire(signal)
    try {
      signal.throwIfAborted()
      return await operation()
    } finally {
      const next = this.pending.values().next().value
      if (next) next()
      else this.available++
    }
  }

  private async acquire(signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.available > 0) {
      this.available--
      return
    }
    const waiter = Promise.withResolvers<void>()
    const grant = () => {
      this.pending.delete(grant)
      waiter.resolve()
    }
    const abort = addAbortListener(signal, () => {
      if (this.pending.delete(grant)) waiter.reject(signal.reason)
    })
    this.pending.add(grant)
    try {
      await waiter.promise
    } finally {
      abort[Symbol.dispose]()
    }
  }
}
