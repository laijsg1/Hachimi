export class InvalidateSync {
  private invalidated = false
  private invalidatedAgain = false

  private readonly command: () => Promise<void>
  private readonly signal: AbortSignal
  private readonly onError: (error: unknown) => void

  constructor(command: () => Promise<void>, signal: AbortSignal, onError: (error: unknown) => void) {
    this.command = command
    this.signal = signal
    this.onError = onError
  }

  invalidate() {
    if (this.signal.aborted) return
    if (this.invalidated) {
      this.invalidatedAgain = true
      return
    }
    this.invalidated = true
    void this.run()
  }

  private async run() {
    try {
      do {
        this.invalidatedAgain = false
        await this.command()
      } while (this.invalidatedAgain && !this.signal.aborted)
    } catch (error) {
      if (!this.signal.aborted) this.onError(error)
    } finally {
      this.invalidated = false
    }
  }
}
