import { t } from '../i18n/index.ts'

type Source = 'push' | 'delta' | 'post'

export const residentMessageLimit = 200

export class SyncCursor<T extends { seq: number }> {
  private received: readonly T[] = []
  private cursor = 0
  private detached = false

  get messages() { return this.received }
  get syncedSeq() { return this.cursor }
  get oldestLoadedSeq() { return this.received[0]?.seq ?? 0 }
  get viewingHistory() { return this.detached }

  bootstrap(messages: readonly T[], syncedSeq: number, oldestLoadedSeq: number) {
    if ((messages[0]?.seq ?? 0) !== oldestLoadedSeq || (messages.at(-1)?.seq ?? 0) !== syncedSeq) {
      throw new Error(t('errors.watermarkMismatch'))
    }
    this.cursor = syncedSeq
    this.showLatest(messages)
  }

  showLatest(messages: readonly T[]) {
    if ((messages.at(-1)?.seq ?? 0) !== this.cursor) throw new Error(t('errors.missingTailPage'))
    this.received = messages.slice(-residentMessageLimit)
    this.detached = false
  }

  prepend(messages: readonly T[]) {
    if (!messages.length || messages.at(-1)?.seq !== this.oldestLoadedSeq - 1) return
    const combined = [...messages, ...this.received]
    this.detached ||= combined.length > residentMessageLimit
    this.received = combined.slice(0, residentMessageLimit)
  }

  receive(source: Source, messages: readonly T[]) {
    if (source === 'post') return { advanced: false, gap: false }

    const start = this.cursor
    let prior = this.received
    let appended: T[] = []
    let gap = false
    for (const message of messages) {
      if (message.seq <= this.cursor) continue
      if (message.seq !== this.cursor + 1) {
        gap = true
        break
      }
      this.cursor = message.seq
      if (!this.detached) {
        if (appended.length === residentMessageLimit) {
          prior = appended
          appended = []
        }
        appended.push(message)
      }
    }
    if (!this.detached && this.cursor > start) {
      this.received = [...prior, ...appended].slice(-residentMessageLimit)
    }
    return { advanced: this.cursor > start, gap }
  }

  mapMessages(mapper: (message: T) => T) {
    let changed = false
    const next = this.received.map((message) => {
      const mapped = mapper(message)
      if (mapped !== message) changed = true
      return mapped
    })
    if (changed) this.received = next
    return changed
  }
}
