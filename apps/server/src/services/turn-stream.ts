import type { openDatabase } from '../db/database.ts'
import { turnStepMaxBytes, turnStepMaxCount } from '@hachimi/protocol'
import type { ActiveTurnStream, TurnV2 } from '@hachimi/protocol'
import { limitBytes } from '../db/context-text.ts'
import { readTurnSteps, saveTurnSteps, streamingTasks } from '../db/turn-steps.ts'
import type { GatewayEvents } from './gateway-events.ts'

type Database = ReturnType<typeof openDatabase>

const live = new WeakMap<Database, Map<string, ReturnType<typeof createStream>>>()

function createStream(db: Database, task: TurnV2, events: GatewayEvents) {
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
  function flush() {
    clearTimeout(timer)
    timer = undefined
    const text = state.activeText.slice(offset)
    if (text) events.turnStream(task, { seq: state.activeSeq, offset, text })
    offset = state.activeText.length
  }
  function freeze() {
    flush()
    promotedFinalStepSeq = undefined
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
      saveTurnSteps(db, task, { steps, truncatedCount, activeSeq })
    }
    offset = 0
    activeBytes = 0
    clipped = false
    segment = state.activeText = ''
  }
  return {
    state, flush, freeze,
    finalText() {
      if (segment.trim()) {
        promotedFinalStepSeq = undefined
        return segment
      }
      promotedFinalStepSeq = lastSegmentSeq
      return lastSegment
    },
    consumeFinalStep() {
      if (!segment.trim() && promotedFinalStepSeq !== undefined && state.steps.at(-1)?.seq === promotedFinalStepSeq) {
        state.steps.pop()
        saveTurnSteps(db, task, { steps: state.steps, truncatedCount: state.truncatedCount, activeSeq: state.activeSeq })
        promotedFinalStepSeq = undefined
        lastSegmentSeq = undefined
      }
    },
    append(text: string) {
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

export function startTurnStream(db: Database, task: TurnV2, events: GatewayEvents) {
  let streams = live.get(db)
  if (!streams) live.set(db, streams = new Map())
  streams.get(task.id)?.freeze()
  const stream = createStream(db, task, events)
  streams.set(task.id, stream)
  return stream
}

export function finishTurnStream(db: Database, task: TurnV2, deliver: boolean) {
  const stream = live.get(db)?.get(task.id)
  if (!stream) return
  if (deliver) {
    stream.consumeFinalStep()
    stream.flush()
  } else stream.freeze()
  live.get(db)?.delete(task.id)
}

export function activeTurnStreams(db: Database, sessionId: string): ActiveTurnStream[] {
  return streamingTasks(db, sessionId).map(row => live.get(db)?.get(String(row.id))?.state ?? {
      ...readTurnSteps(db, String(row.id)), turnId: String(row.id), userMessageId: String(row.user_message_id),
      activeText: '', generation: Number(row.generation),
    })
}
