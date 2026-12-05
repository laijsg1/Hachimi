import type { ActiveTurnStream, TurnV2, WsFrameV2 } from '@hachimi/protocol'

function emptyStream(turnId: string, userMessageId: string, generation: number): ActiveTurnStream {
  return { turnId, userMessageId, generation, steps: [], activeText: '', activeSeq: 0, truncatedCount: 0 }
}

export type StreamFrame = Extract<WsFrameV2, { type: 'turn.step' | 'turn.stream' }>

// A cancelled predecessor stays visible until its successor takes ownership or a timeline message seals it.
export class TurnStreams {
  private streams: ActiveTurnStream[] = []

  private pendingCatchup = new Map<string, number>()

  snapshot() { return this.streams }

  restore(streams: ActiveTurnStream[], catchupSeq?: number) {
    const retained = catchupSeq !== undefined ? this.streams.filter(old => !streams.some(next =>
      next.turnId === old.turnId || (next.userMessageId && next.userMessageId === old.userMessageId))) : []
    this.pendingCatchup.clear()
    if (catchupSeq !== undefined) for (const stream of retained) this.pendingCatchup.set(stream.turnId, catchupSeq)
    this.streams = [...retained, ...streams]
  }

  caughtUp(seq: number) {
    for (const [id, watermark] of this.pendingCatchup) if (seq >= watermark) this.seal(id)
  }

  seal(turnId: string) {
    this.pendingCatchup.delete(turnId)
    if (!this.streams.some(stream => stream.turnId === turnId)) return false
    this.streams = this.streams.filter(stream => stream.turnId !== turnId)
    return true
  }

  expectTurn(turnId: string, userMessageId: string) {
    if (!this.streams.some(stream => stream.turnId === turnId)) {
      this.streams = [...this.streams, emptyStream(turnId, userMessageId, 1)]
    }
  }

  handoff(task: TurnV2) {
    const prior = this.streams.find(stream => stream.turnId === task.parentTurnId ||
      (stream.userMessageId === task.userMessageId && stream.generation < task.generation))
    const current = this.streams.find(stream => stream.turnId === task.id)
    if (!prior && current?.userMessageId === task.userMessageId && current.generation === task.generation) return
    const stream = current ?? prior
    if (!stream) return
    let next = { ...stream, turnId: task.id, userMessageId: task.userMessageId, generation: task.generation }
    if (prior && current && prior !== current) {
      const steps = new Map([...prior.steps, ...current.steps].map(step => [step.seq, step]))
      const latest = current.activeSeq >= prior.activeSeq ? current : prior
      next = { ...next, steps: [...steps.values()].sort((a, b) => a.seq - b.seq), activeSeq: latest.activeSeq,
        activeText: latest.activeText, truncatedCount: Math.max(prior.truncatedCount, current.truncatedCount) }
      this.seal(prior.turnId)
    }
    this.replace(stream, next)
  }

  private replace(previous: ActiveTurnStream | undefined, next: ActiveTurnStream) {
    if (previous) this.pendingCatchup.delete(previous.turnId)
    this.streams = previous ? this.streams.map(stream => stream === previous ? next : stream) : [...this.streams, next]
  }

  // Bootstrap and WS can overlap. Offsets are UTF-16 indices on both sides of the wire.
  receive(frame: StreamFrame, task?: TurnV2) {
    const prior = this.streams.find(stream => stream.turnId === frame.turnId)
    const stream = prior ?? (task && emptyStream(task.id, task.userMessageId, task.generation))
    if (!stream) return false
    if (frame.type === 'turn.step') {
      if (frame.step.seq < stream.activeSeq) return true
      this.replace(prior, { ...stream, steps: [...stream.steps, frame.step], activeSeq: frame.step.seq + 1, activeText: '' })
      return frame.step.seq === stream.activeSeq
    }
    if (frame.seq < stream.activeSeq) return true
    const text = frame.seq === stream.activeSeq ? stream.activeText : ''
    if (frame.offset > text.length) return false
    const overlap = Math.min(text.length - frame.offset, frame.text.length)
    if (text.slice(frame.offset, frame.offset + overlap) !== frame.text.slice(0, overlap)) return false
    const delta = frame.text.slice(overlap)
    if (delta) this.replace(prior, { ...stream, activeSeq: frame.seq, activeText: text + delta })
    return frame.seq === stream.activeSeq
  }
}
