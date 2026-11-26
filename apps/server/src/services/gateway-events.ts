import { protocolVersion } from '@hachimi/protocol'
import type { DotState, WsFrame, WsPersistentFrame } from '@hachimi/protocol'

type PersistentEvent<Frame extends WsPersistentFrame = WsPersistentFrame> =
  Frame extends WsPersistentFrame ? Omit<Frame, 'version' | 'kind'> : never

export type AppState = Extract<WsFrame, { type: 'app.state' }>['state']

export function createGatewayEvents() {
  const subscribers = new Map<(frame: WsFrame) => void, { state: AppState; isOpen: () => boolean }>()
  function publish(frame: WsFrame) {
    for (const subscriber of subscribers.keys()) subscriber(frame)
  }
  return {
    subscribe(send: (frame: WsFrame) => void, state: AppState, isOpen: () => boolean) {
      const presence = { state, isOpen }
      subscribers.set(send, presence)
      return {
        update(state: AppState) {
          presence.state = state
        },
        close() { subscribers.delete(send) },
      }
    },
    hasActiveApp() {
      return [...subscribers.values()].some(({ state, isOpen }) => state === 'active' && isOpen())
    },
    persistent(event: PersistentEvent) {
      publish({ version: protocolVersion, kind: 'persistent', ...event })
    },
    dot(sessionId: string, state: DotState) {
      publish({ version: protocolVersion, kind: 'ephemeral', type: 'dot.state', sessionId, state })
    },
  }
}

export type GatewayEvents = ReturnType<typeof createGatewayEvents>
