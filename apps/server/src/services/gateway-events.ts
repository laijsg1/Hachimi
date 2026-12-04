import { projectFrameV1, projectTaskThreadMessage, projectTaskThreadMessageV1, projectTaskThreadV1 } from '@hachimi/protocol'
import type { DotState, TurnV2, WsFrame, WsFrameV2, WsPersistentFrameV2 } from '@hachimi/protocol'

type EventPayload<Frame extends WsFrameV2> =
  Frame extends WsFrameV2 ? Omit<Frame, 'version' | 'kind'> : never

export type AppState = Extract<WsFrame, { type: 'app.state' }>['state']
export type TaskThreadsLevel = 0 | 1 | 2 | boolean

function normalizeTaskThreadsLevel(value: TaskThreadsLevel): 0 | 1 | 2 {
  return value === true || value === 2 ? 2 : value === 1 ? 1 : 0
}

export function createGatewayEvents() {
  const subscribers = new Set<{ send: (frame: WsFrame | WsFrameV2) => void; state: AppState; isOpen: () => boolean; version: 1 | 2; taskThreads: 0 | 1 | 2 }>()
  function publish(frame: WsFrameV2, audience?: 1 | 2, minTaskThreads: 0 | 1 | 2 = 0) {
    const versionOne = projectFrameV1(frame)
    for (const subscriber of subscribers) {
      if (audience && subscriber.version !== audience) continue
      if (minTaskThreads && subscriber.taskThreads < minTaskThreads) continue
      if (subscriber.version === 1) {
        if (versionOne) subscriber.send(versionOne)
        continue
      }
      if (subscriber.taskThreads === 2) {
        subscriber.send(frame)
        continue
      }
      if (subscriber.taskThreads === 1) {
        const outgoing = frame.type === 'task_thread.updated'
          ? { ...frame, taskThread: projectTaskThreadV1(frame.taskThread) as typeof frame.taskThread }
          : frame.type === 'message.created'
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
        : frame.type === 'message.created' ? { ...frame, message: projectTaskThreadMessage(frame.message) } : frame
      if (outgoing) subscriber.send(outgoing)
    }
  }
  return {
    subscribe(send: (frame: WsFrame | WsFrameV2) => void, state: AppState, isOpen: () => boolean, version: 1 | 2 = 1, taskThreads: TaskThreadsLevel = 0) {
      const presence = { send, state, isOpen, version, taskThreads: normalizeTaskThreadsLevel(taskThreads) }
      subscribers.add(presence)
      return {
        update(state: AppState) {
          presence.state = state
        },
        close() { subscribers.delete(presence) },
      }
    },
    hasActiveApp() {
      return [...subscribers].some(({ state, isOpen }) => state === 'active' && isOpen())
    },
    persistent(event: EventPayload<WsPersistentFrameV2>, audience?: 1 | 2, minTaskThreads: 0 | 1 | 2 = 0) {
      publish({ version: 2, kind: 'persistent', ...event }, audience, minTaskThreads)
    },
    ephemeral(event: EventPayload<Extract<WsFrameV2, { kind: 'ephemeral' }>>) {
      publish({ version: 2, kind: 'ephemeral', ...event })
    },
    replyPreview({ id, sessionId, generation }: TurnV2, text: string) {
      publish({ version: 2, kind: 'ephemeral', type: 'reply.preview', sessionId, turnId: id, generation, text }, 2)
    },
    dot(sessionId: string, state: DotState, audience?: 1 | 2) {
      publish({ version: 2, kind: 'ephemeral', type: 'dot.state', sessionId, state }, audience)
    },
  }
}

export type GatewayEvents = ReturnType<typeof createGatewayEvents>
