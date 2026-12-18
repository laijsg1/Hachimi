import { createHash } from 'node:crypto'
import type { TaskThreadCheckinCategory } from '@hachimi/protocol'
import type { AppState } from './gateway-events.ts'

// Client-supplied IDs are untrusted. Correlate lifecycle events without logging raw IDs or content.
function reference(id: string | null) {
  return id ? createHash('sha256').update(id).digest('hex').slice(0, 16) : null
}

export function tracePresence(
  connection: number, action: 'open' | 'change' | 'close', state: AppState,
  sessionId: string | null, previousId?: string | null, closeCode?: number,
) {
  process.stderr.write(JSON.stringify({
    event: 'subsession.presence', connection, action, state, session: reference(sessionId),
    previous: previousId === undefined ? undefined : reference(previousId), closeCode,
  }) + '\n')
}

export type SupervisionDecision =
  | { action: 'suppressed'; reason: 'viewed_at_settlement' | 'viewed_pending' | 'viewed_running' | 'stale' | 'missing_thread' | 'error' | 'coalesced' }
  | { action: 'deferred'; reason: 'reconnect' | 'router_retry'; delayMs: number }
  | { action: 'notified_user'; reason: 'router' | 'fallback' | 'exception'; category: TaskThreadCheckinCategory }
  | { action: 'claimed' | 'auto_replied' | 'silent' }

export function traceSupervision(
  sessionId: string, turnId: string, decision: SupervisionDecision,
  presence: { connections: number; active: number; viewers: number; staleViewers: number },
) {
  process.stderr.write(JSON.stringify({
    event: 'subsession.supervision', session: reference(sessionId), turn: reference(turnId), ...decision, ...presence,
  }) + '\n')
}
