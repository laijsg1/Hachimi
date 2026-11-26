import type { Turn } from '@hachimi/protocol'
import { workingLabel } from '../acp/event-collapser.ts'
import type { GatewayEvents } from './gateway-events.ts'

export function createTurnProgress(turn: Turn, events: GatewayEvents, audience?: 1 | 2) {
  let label = workingLabel
  let lastPublication = 0
  const waiting = new Set<string>()
  function working(heartbeat = false) {
    const elapsedMs = Math.max(0, Date.now() - turn.startedAtMs)
    if (waiting.size) return
    events.dot(turn.sessionId, {
      status: 'working', turnId: turn.id, elapsedMs,
      label: heartbeat ? '仍在后台处理中 · ' + Math.floor(elapsedMs / 1000) + 's' : label,
    }, audience)
  }

  let heartbeat: ReturnType<typeof setInterval> | undefined
  const onset = setTimeout(() => {
    working(true)
    heartbeat = setInterval(() => working(true), 5000).unref()
  }, 15000).unref()
  working()

  return {
    observe(nextLabel: string) {
      if (label === nextLabel) return
      label = nextLabel
      const now = Date.now()
      if (now - lastPublication < 800 || waiting.size) return
      lastPublication = now
      working()
    },
    awaitPermission(permissionId: string) {
      waiting.add(permissionId)
      events.dot(turn.sessionId, { status: 'awaiting_permission', turnId: turn.id, permissionId }, audience)
    },
    settlePermission(permissionId: string) {
      if (!waiting.delete(permissionId)) return
      const remaining = waiting.values().next().value
      if (remaining) events.dot(turn.sessionId, { status: 'awaiting_permission', turnId: turn.id, permissionId: remaining }, audience)
      else working()
    },
    stop() {
      clearTimeout(onset)
      clearInterval(heartbeat)
    },
  }
}

export type TurnProgress = ReturnType<typeof createTurnProgress>
