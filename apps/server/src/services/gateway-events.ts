import { projectFrameV1, projectTaskThreadMessage } from '@hachimi/protocol'
import type { DotState, TurnV2, WsFrame, WsFrameV2, WsPersistentFrameV2 } from '@hachimi/protocol'

type EventPayload<Frame extends WsFrameV2> =
  Frame extends WsFrameV2 ? Omit<Frame, 'version' | 'kind'> : never

export type AppState = Extract<WsFrame, { type: 'app.state' }>['state']

export function createGatewayEvents() {
  const subscribers = new Set<{ send: (frame: WsFrame | WsFrameV2) => void; state: AppState; isOpen: () => boolean; version: 1 | 2; taskThreads: boolean }>()
  function publish(frame: WsFrameV2, audience?: 1 | 2) {
    const versionOne = projectFrameV1(frame)
    for (const subscriber of subscribers) {
      if (audience && subscriber.version !== audience) continue
      if (subscriber.version === 2 && !subscriber.taskThreads && frame.type === 'receipt.updated') {
        const { sessionId: _sessionId, ...receiptFrame } = frame
        subscriber.send(receiptFrame)
        continue
      }
      const outgoing = subscriber.version === 1 ? versionOne : subscriber.taskThreads ? frame
        : frame.type === 'task_thread.updated' ? undefined
          : frame.type === 'message.created' ? { ...frame, message: projectTaskThreadMessage(frame.message) } : frame
      if (outgoing) subscriber.send(outgoing)
    }
  }
  return {
    subscribe(send: (frame: WsFrame | WsFrameV2) => void, state: AppState, isOpen: () => boolean, version: 1 | 2 = 1, taskThreads = false) {
      const presence = { send, state, isOpen, version, taskThreads }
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
    persistent(event: EventPayload<WsPersistentFrameV2>, audience?: 1 | 2) {
      publish({ version: 2, kind: 'persistent', ...event }, audience)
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
