import {
  projectFrameV1, projectMessageV2Legacy, projectMessageV2V3, projectMessageV2V4, projectMessageV2V5,
  projectMessageV2V6, projectMessageV2V7, projectTaskThreadMessage, projectTaskThreadMessageV1, projectTaskThreadV1,
} from '@hachimi/protocol'
import type { DotState, TurnStep, TurnV2, WsFrame, WsFrameV2, WsPersistentFrameV2 } from '@hachimi/protocol'
import { tracePresence, traceSupervision, type SupervisionDecision } from './subsession-trace.ts'

type EventPayload<Frame extends WsFrameV2> =
  Frame extends WsFrameV2 ? Omit<Frame, 'version' | 'kind'> : never

export type AppState = Extract<WsFrame, { type: 'app.state' }>['state']
type NumericTaskThreadsLevel = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8
export type TaskThreadsLevel = NumericTaskThreadsLevel | boolean

// Allow two client heartbeat intervals (20s each) and the first reconnect attempts.
const viewReconnectWindowMs = 45_000

function normalizeTaskThreadsLevel(value: TaskThreadsLevel): NumericTaskThreadsLevel {
  return value === 8 ? 8 : value === 7 ? 7 : value === 6 ? 6 : value === 5 ? 5 : value === 4 ? 4 : value === 3 ? 3 : value === true || value === 2 ? 2 : value === 1 ? 1 : 0
}

export function createGatewayEvents() {
  const subscribers = new Set<{
    send: (frame: WsFrame | WsFrameV2) => void
    state: AppState
    activeSessionId: string | null
    isOpen: () => boolean
    version: 1 | 2
    taskThreads: NumericTaskThreadsLevel
  }>()
  let nextConnection = 0
  const viewedListeners = new Set<(sessionId: string) => void>()
  const disconnectedViews = new Map<string, number>()

  function notifyViewed(sessionId: string) {
    disconnectedViews.delete(sessionId)
    for (const listener of viewedListeners) listener(sessionId)
  }

  function publish(frame: WsFrameV2, audience?: 1 | 2, minTaskThreads: NumericTaskThreadsLevel = 0, maxTaskThreads?: NumericTaskThreadsLevel) {
    const versionOne = projectFrameV1(frame)
    for (const subscriber of subscribers) {
      if ((frame.type === 'turn.step' || frame.type === 'turn.stream') && subscriber.taskThreads < 3) continue
      if (frame.type === 'task_thread.checkin_resolved' && subscriber.taskThreads < 4) continue
      if (frame.type === 'message.cards_updated' && subscriber.taskThreads < 7) continue
      if (frame.type === 'task_thread.item_created' && subscriber.taskThreads < 8) continue
      if (audience && subscriber.version !== audience) continue
      if (minTaskThreads && subscriber.taskThreads < minTaskThreads) continue
      if (maxTaskThreads !== undefined && subscriber.taskThreads > maxTaskThreads) continue
      if (subscriber.version === 1) {
        if (versionOne) subscriber.send(versionOne)
        continue
      }
      if (subscriber.taskThreads === 8) {
        subscriber.send(frame)
        continue
      }
      if (subscriber.taskThreads === 7) {
        const outgoing = (frame.type === 'message.created' || frame.type === 'scheduled_reminder')
          ? { ...frame, message: projectMessageV2V7(frame.message) }
          : frame
        subscriber.send(outgoing)
        continue
      }
      if (subscriber.taskThreads === 6) {
        const outgoing = (frame.type === 'message.created' || frame.type === 'scheduled_reminder')
          ? { ...frame, message: projectMessageV2V6(frame.message) }
          : frame
        subscriber.send(outgoing)
        continue
      }
      if (subscriber.taskThreads === 5) {
        const outgoing = (frame.type === 'message.created' || frame.type === 'scheduled_reminder')
          ? { ...frame, message: projectMessageV2V5(frame.message) }
          : frame
        subscriber.send(outgoing)
        continue
      }
      if (subscriber.taskThreads === 4) {
        const outgoing = (frame.type === 'message.created' || frame.type === 'scheduled_reminder')
          ? { ...frame, message: projectMessageV2V4(frame.message) }
          : frame
        subscriber.send(outgoing)
        continue
      }
      if (subscriber.taskThreads === 3) {
        const outgoing = (frame.type === 'message.created' || frame.type === 'scheduled_reminder')
          ? { ...frame, message: projectMessageV2V3(frame.message) }
          : frame
        subscriber.send(outgoing)
        continue
      }
      if (subscriber.taskThreads === 2) {
        const outgoing = (frame.type === 'message.created' || frame.type === 'scheduled_reminder')
          ? { ...frame, message: projectMessageV2Legacy(frame.message) }
          : frame
        subscriber.send(outgoing)
        continue
      }
      if (subscriber.taskThreads === 1) {
        const outgoing = frame.type === 'task_thread.updated'
          ? { ...frame, taskThread: projectTaskThreadV1(frame.taskThread) as typeof frame.taskThread }
          : (frame.type === 'message.created' || frame.type === 'scheduled_reminder')
            ? { ...frame, message: projectTaskThreadMessageV1(frame.message) }
            : frame
        subscriber.send(outgoing)
        continue
      }
      if (frame.type === 'receipt.updated') {
        const { sessionId: _sessionId, ...receiptFrame } = frame
        subscriber.send(receiptFrame)
        continue
      }
      const outgoing = frame.type === 'task_thread.updated' ? undefined
        : (frame.type === 'message.created' || frame.type === 'scheduled_reminder') ? { ...frame, message: projectTaskThreadMessage(frame.message) } : frame
      if (outgoing) subscriber.send(outgoing)
    }
  }
  return {
    subscribe(
      send: (frame: WsFrame | WsFrameV2) => void,
      state: AppState,
      isOpen: () => boolean,
      version: 1 | 2 = 1,
      taskThreads: TaskThreadsLevel = 0,
      activeSessionId: string | null = null,
    ) {
      const presence = { send, state, activeSessionId, isOpen, version, taskThreads: normalizeTaskThreadsLevel(taskThreads) }
      subscribers.add(presence)
      const connection = ++nextConnection
      tracePresence(connection, 'open', state, activeSessionId)
      if (state === 'active' && activeSessionId && isOpen()) notifyViewed(activeSessionId)
      return {
        update(nextState: AppState, nextActiveSessionId?: string | null) {
          const previous = presence.activeSessionId
          const previousState = presence.state
          const prevViewing = presence.state === 'active' ? presence.activeSessionId : null
          presence.state = nextState
          if (nextActiveSessionId !== undefined) presence.activeSessionId = nextActiveSessionId
          else if (nextState !== 'active') presence.activeSessionId = null
          if (previousState !== nextState || previous !== presence.activeSessionId) {
            tracePresence(connection, 'change', nextState, presence.activeSessionId, previous)
          }
          const nextViewing = presence.state === 'active' && presence.isOpen() ? presence.activeSessionId : null
          if (nextViewing && nextViewing !== prevViewing) notifyViewed(nextViewing)
        },
        close(code?: number) {
          if (!subscribers.delete(presence)) return
          tracePresence(connection, 'close', presence.state, presence.activeSessionId, undefined, code)
          if (presence.state !== 'active' || !presence.activeSessionId) return
          const now = Date.now()
          for (const [id, until] of disconnectedViews) {
            if (until <= now) disconnectedViews.delete(id)
          }
          disconnectedViews.set(presence.activeSessionId, now + viewReconnectWindowMs)
        },
      }
    },
    hasActiveApp() {
      return [...subscribers].some(({ state, isOpen }) => state === 'active' && isOpen())
    },
    isViewingSession(sessionId: string) {
      return [...subscribers].some(({ state, activeSessionId, isOpen }) =>
        state === 'active' && activeSessionId === sessionId && isOpen())
    },
    traceSupervision(sessionId: string, turnId: string, decision: SupervisionDecision) {
      const counts = { connections: subscribers.size, active: 0, viewers: 0, staleViewers: 0 }
      for (const client of subscribers) {
        if (client.state !== 'active') continue
        const open = client.isOpen()
        if (open) counts.active++
        if (client.activeSessionId === sessionId) counts[open ? 'viewers' : 'staleViewers']++
      }
      traceSupervision(sessionId, turnId, decision, counts)
    },
    viewReconnectDelay(sessionId: string, finishedAt: number, now: number) {
      // A socket can miss its heartbeats before the close event reaches us.
      const stale = [...subscribers].some((s) => s.state === 'active' && s.activeSessionId === sessionId && !s.isOpen())
      const deadline = finishedAt + viewReconnectWindowMs
      const until = stale ? deadline : Math.min(deadline, disconnectedViews.get(sessionId) ?? 0)
      return Math.max(0, until - now)
    },
    onSessionViewed(listener: (sessionId: string) => void) {
      viewedListeners.add(listener)
      return () => { viewedListeners.delete(listener) }
    },
    persistent(event: EventPayload<WsPersistentFrameV2>, audience?: 1 | 2, minTaskThreads: NumericTaskThreadsLevel = 0) {
      publish({ version: 2, kind: 'persistent', ...event }, audience, minTaskThreads)
    },
    ephemeral(event: EventPayload<Extract<WsFrameV2, { kind: 'ephemeral' }>>) {
      publish({ version: 2, kind: 'ephemeral', ...event })
    },
    replyPreview({ id, sessionId, generation }: TurnV2, text: string, maxTaskThreads?: NumericTaskThreadsLevel) {
      publish({ version: 2, kind: 'ephemeral', type: 'reply.preview', sessionId, turnId: id, generation, text }, 2, 0, maxTaskThreads)
    },
    turnStep({ id, sessionId }: TurnV2, step: TurnStep) {
      publish({ version: 2, kind: 'ephemeral', type: 'turn.step', sessionId, turnId: id, step }, 2, 3)
    },
    turnStream({ id, sessionId }: TurnV2, payload: { seq: number; offset: number; text: string }) {
      publish({ version: 2, kind: 'ephemeral', type: 'turn.stream', sessionId, turnId: id, ...payload }, 2, 3)
    },
    dot(sessionId: string, state: DotState, audience?: 1 | 2) {
      publish({ version: 2, kind: 'ephemeral', type: 'dot.state', sessionId, state }, audience)
    },
  }
}

export type GatewayEvents = ReturnType<typeof createGatewayEvents>
