import type { openDatabase } from '../db/database.ts'
import { turnStepMaxBytes, turnStepMaxCount } from '@hachimi/protocol'
import type { ActiveTurnStream, TurnV2 } from '@hachimi/protocol'
import { limitBytes } from '../db/context-text.ts'
import { readTurnSteps, saveTurnSteps, streamingTasks } from '../db/turn-steps.ts'
import type { GatewayEvents } from './gateway-events.ts'

type Database = ReturnType<typeof openDatabase>

const live = new WeakMap<Database, Map<string, ReturnType<typeof createStream>>>()
export const maxInterruptedDraftBytes = 6 * 1024

export function clipDraftTail(text: string, maxBytes = maxInterruptedDraftBytes): string {
  const trimmed = text.trim()
  if (!trimmed) return ''
  const buf = Buffer.from(trimmed, 'utf8')
  if (buf.length <= maxBytes) return trimmed
  let start = buf.length - maxBytes
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++
  return buf.subarray(start).toString('utf8').trim()
}

type TurnStreamOptions = { shouldSuppress?: () => boolean; redact?: (text: string) => string }

function createStream(db: Database, task: TurnV2, events: GatewayEvents, options?: TurnStreamOptions) {
  const state: ActiveTurnStream = { turnId: task.id, generation: task.generation, userMessageId: task.userMessageId,
    ...readTurnSteps(db, task.id), activeText: '' }
  let remaining = turnStepMaxBytes - state.steps.reduce((n, step) => n + Buffer.byteLength(step.text), 0)
  let activeBytes = 0
  let offset = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let lastSegment = ''
  let lastSegmentSeq: number | undefined
  let promotedFinalStepSeq: number | undefined
  let segment = ''
  let clipped = false
  let discarded = false
  const suppressed = () => discarded || Boolean(options?.shouldSuppress?.())
  function discard() {
    if (discarded) return
    discarded = true
    clearTimeout(timer)
    timer = undefined
    offset = 0
    activeBytes = 0
    clipped = false
    segment = state.activeText = ''
    lastSegment = ''
    lastSegmentSeq = undefined
    promotedFinalStepSeq = undefined
    state.steps.length = 0
    state.truncatedCount = 0
    state.activeSeq = 0
    saveTurnSteps(db, task, { steps: [], truncatedCount: 0, activeSeq: 0 })
  }
  function flush() {
    clearTimeout(timer)
    timer = undefined
    if (suppressed()) {
      discard()
      return
    }
    const text = state.activeText.slice(offset)
    if (text) events.turnStream(task, { seq: state.activeSeq, offset, text })
    offset = state.activeText.length
  }
  function freeze(persistDraft = false) {
    if (suppressed()) {
      discard()
      return
    }
    flush()
    promotedFinalStepSeq = undefined
    const rawDraft = segment.trim() ? segment : lastSegment
    const draftText = persistDraft && rawDraft.trim()
      ? clipDraftTail(options?.redact ? options.redact(rawDraft) : rawDraft)
      : ''
    if (segment.trim()) {
      lastSegment = segment
      const text = state.activeText.trim()
      if (text) {
        const step = { seq: state.activeSeq, text }
        state.steps.push(step)
        remaining -= Buffer.byteLength(text)
        events.turnStep(task, step)
        lastSegmentSeq = step.seq
      } else {
        lastSegmentSeq = undefined
      }
      if (clipped) state.truncatedCount++
      state.activeSeq++
      const { steps, truncatedCount, activeSeq } = state
      saveTurnSteps(db, task, {
        steps, truncatedCount, activeSeq,
        ...(draftText ? { lastDraft: { turnId: task.id, text: draftText } } : {}),
      })
    } else if (draftText) {
      const { steps, truncatedCount, activeSeq } = state
      saveTurnSteps(db, task, { steps, truncatedCount, activeSeq, lastDraft: { turnId: task.id, text: draftText } })
    }
    offset = 0
    activeBytes = 0
    clipped = false
    segment = state.activeText = ''
  }
  return {
    state, flush, freeze, discard, suppressed,
    peekFinalText() {
      if (suppressed()) return ''
      return segment.trim() ? segment : lastSegment
    },
    finalText() {
      if (discarded) return ''
      if (segment.trim()) {
        promotedFinalStepSeq = undefined
        return segment
      }
      promotedFinalStepSeq = lastSegmentSeq
      return lastSegment
    },
    consumeFinalStep() {
      if (discarded) return
      if (!segment.trim() && promotedFinalStepSeq !== undefined && state.steps.at(-1)?.seq === promotedFinalStepSeq) {
        state.steps.pop()
        saveTurnSteps(db, task, { steps: state.steps, truncatedCount: state.truncatedCount, activeSeq: state.activeSeq })
        promotedFinalStepSeq = undefined
        lastSegmentSeq = undefined
      }
    },
    append(text: string) {
      if (suppressed()) {
        discard()
        return
      }
      promotedFinalStepSeq = undefined
      segment += text
      if (clipped) return
      const slice = state.steps.length >= turnStepMaxCount ? '' : limitBytes(text, remaining - activeBytes)
      clipped = slice !== text
      activeBytes += Buffer.byteLength(slice)
      state.activeText += slice
      timer ??= setTimeout(flush, 80).unref()
    },
  }
}

export function startTurnStream(db: Database, task: TurnV2, events: GatewayEvents, options?: TurnStreamOptions) {
  let streams = live.get(db)
  if (!streams) live.set(db, streams = new Map())
  streams.get(task.id)?.freeze()
  const stream = createStream(db, task, events, options)
  streams.set(task.id, stream)
  return stream
}

export function finishTurnStream(db: Database, task: TurnV2, deliver: boolean, persistDraft = !deliver) {
  const stream = live.get(db)?.get(task.id)
  if (!stream) return
  if (deliver) {
    stream.consumeFinalStep()
    stream.flush()
  } else stream.freeze(persistDraft)
  live.get(db)?.delete(task.id)
}

export function activeTurnStreams(db: Database, sessionId: string): ActiveTurnStream[] {
  return streamingTasks(db, sessionId).map((row) => {
    const turnId = String(row.id)
    const stream = live.get(db)?.get(turnId)
    if (stream) {
      if (stream.suppressed()) {
        stream.discard()
        return {
          turnId,
          userMessageId: String(row.user_message_id),
          generation: Number(row.generation),
          steps: [],
          activeSeq: 0,
          truncatedCount: 0,
          activeText: '',
        }
      }
      return stream.state
    }
    return {
      ...readTurnSteps(db, turnId),
      turnId,
      userMessageId: String(row.user_message_id),
      activeText: '',
      generation: Number(row.generation),
    }
  })
}
