import type { Turn } from '@hachimi/protocol'
import { workingLabel } from '../acp/event-collapser.ts'
import type { GatewayEvents } from './gateway-events.ts'

export function createTurnProgress(
  turn: Turn,
  events: GatewayEvents,
  audience?: 1 | 2,
  now: () => number = Date.now,
  quietWorking = false,
  onPermissionsCleared?: (now: number) => void,
) {
  let label = workingLabel
  let lastPublication = 0
  let pending: ReturnType<typeof setTimeout> | undefined
  const waiting = new Set<string>()
  function working(heartbeat = false) {
    const elapsedMs = Math.max(0, now() - turn.startedAtMs)
    if (waiting.size || quietWorking) return
    events.dot(turn.sessionId, {
      status: 'working', turnId: turn.id, elapsedMs,
      label: heartbeat && label === workingLabel ? '仍在后台处理中 · ' + Math.floor(elapsedMs / 1000) + 's' : label,
    }, audience)
  }

  let heartbeat: ReturnType<typeof setInterval> | undefined
  const onset = setTimeout(() => {
    working(true)
    heartbeat = setInterval(() => working(true), 5000).unref()
  }, 15000).unref()
  working()

  function publishLabel() {
    pending = undefined
    lastPublication = now()
    working()
  }

  return {
    observe(nextLabel: string) {
      if (label === nextLabel) return
      label = nextLabel
      if (pending || waiting.size) return
      const delay = 800 - (now() - lastPublication)
      if (delay > 0) pending = setTimeout(publishLabel, delay).unref()
      else publishLabel()
    },
    awaitPermission(permissionId: string) {
      waiting.add(permissionId)
      events.dot(turn.sessionId, { status: 'awaiting_permission', turnId: turn.id, permissionId }, audience)
    },
    settlePermission(permissionId: string) {
      if (!waiting.delete(permissionId)) return
      const remaining = waiting.values().next().value
      if (remaining) events.dot(turn.sessionId, { status: 'awaiting_permission', turnId: turn.id, permissionId: remaining }, audience)
      else {
        onPermissionsCleared?.(now())
        working()
      }
    },
    hasPendingPermission() {
      return waiting.size > 0
    },
    stop() {
      clearTimeout(onset)
      clearInterval(heartbeat)
      clearTimeout(pending)
    },
  }
}

export type TurnProgress = ReturnType<typeof createTurnProgress>
