import { protocolVersion } from '@hachimi/protocol'
import type { DotState, WsFrame, WsPersistentFrame } from '@hachimi/protocol'

type PersistentEvent<Frame extends WsPersistentFrame = WsPersistentFrame> =
  Frame extends WsPersistentFrame ? Omit<Frame, 'version' | 'kind'> : never

export type AppState = Extract<WsFrame, { type: 'app.state' }>['state']

export function createGatewayEvents() {
  const subscribers = new Map<(frame: WsFrame) => void, AppState>()
  function publish(frame: WsFrame) {
    for (const subscriber of subscribers.keys()) subscriber(frame)
  }
  return {
    subscribe(send: (frame: WsFrame) => void, state: AppState) {
      subscribers.set(send, state)
      return {
        update(state: AppState) {
          if (subscribers.has(send)) subscribers.set(send, state)
        },
        close() { subscribers.delete(send) },
      }
    },
    hasActiveApp() {
      return [...subscribers.values()].includes('active')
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
