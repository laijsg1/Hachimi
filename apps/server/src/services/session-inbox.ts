type Task = () => Promise<void>

export class SessionInbox {
  private readonly live: Task[] = []
  private readonly deferred: Task[] = []
  private draining?: Promise<void>

  enqueue<Result>(lane: 'live' | 'deferred', task: () => Promise<Result>) {
    const result = Promise.withResolvers<Result>()
    this[lane].push(async () => {
      try {
        result.resolve(await task())
      } catch (error) {
        result.reject(error)
      }
    })
    this.draining ??= Promise.resolve().then(() => this.drain())
    return result.promise
  }

  isIdle() { return this.draining === undefined }

  async idle() {
    await this.draining
  }

  private async drain() {
    try {
      for (;;) {
        const task = this.live.shift() ?? this.deferred.shift()
        if (!task) return
        await task()
      }
    } finally {
      this.draining = undefined
    }
  }
}
