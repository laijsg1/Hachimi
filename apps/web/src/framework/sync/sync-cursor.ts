type Source = 'push' | 'delta' | 'post'

export class SyncCursor<T extends { seq: number }> {
  private received: readonly T[] = []
  private cursor = 0

  get messages() { return this.received }
  get syncedSeq() { return this.cursor }

  receive(source: Source, messages: readonly T[]) {
    if (source === 'post') return { advanced: false, gap: false }

    const contiguous: T[] = []
    let gap = false
    for (const message of messages) {
      if (message.seq <= this.cursor) continue
      if (message.seq !== this.cursor + 1) {
        gap = true
        break
      }
      contiguous.push(message)
      this.cursor = message.seq
    }
    if (contiguous.length) this.received = this.received.concat(contiguous)
    return { advanced: contiguous.length > 0, gap }
  }
}
