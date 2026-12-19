import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { MessageV2 } from '@hachimi/protocol'
import { hasCommandWaitSchema } from './command-waits.ts'
import { transaction } from './database.ts'
import { timelineMessageFrom } from './rows.ts'
import { getSession, insertTimelineMessage } from './sessions.ts'

export function hasGatewayBusyActivity(db: DatabaseSync, now: number, runEpoch: string): boolean {
  const activeTurn = db.prepare(
    "SELECT 1 FROM turns WHERE execution_status IN ('queued', 'running', 'cancelling') LIMIT 1",
  ).get()
  if (activeTurn) return true

  const pendingPermission = db.prepare(`
    SELECT 1 FROM permission_requests p
    JOIN turns t ON t.id = p.turn_id
    WHERE p.status = 'pending' AND p.expires_at_ms > ? AND p.run_epoch = ?
      AND t.execution_status = 'running' AND t.run_epoch = p.run_epoch
    LIMIT 1
  `).get(now, runEpoch)
  if (pendingPermission) return true

  if (hasCommandWaitSchema(db)) {
    const activeCommandWait = db.prepare(
      "SELECT 1 FROM command_waits WHERE status = 'waiting' AND job_id IS NOT NULL LIMIT 1",
    ).get()
    if (activeCommandWait) return true
  }
  return false
}

export function insertUpdaterNotice(db: DatabaseSync, params: {
  targetSessionId: string | null
  fallbackSessionId: string
  localId: string
  text: string
  now: number
}): { inserted: boolean; message: MessageV2 } {
  return transaction(db, () => {
    const resolvedSessionId = params.targetSessionId && getSession(db, params.targetSessionId)
      ? params.targetSessionId
      : params.fallbackSessionId
    const existing = db.prepare('SELECT * FROM messages WHERE session_id = ? AND local_id = ?').get(resolvedSessionId, params.localId)
    if (existing) {
      return { inserted: false, message: timelineMessageFrom(db, existing) }
    }
    const message = insertTimelineMessage(db, {
      id: randomUUID(),
      sessionId: resolvedSessionId,
      turnId: null,
      localId: params.localId,
      role: 'system',
      kind: 'system_notice',
      text: params.text,
      attachments: [],
      createdAtMs: params.now,
    })
    return { inserted: true, message }
  })
}
