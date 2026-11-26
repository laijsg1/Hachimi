import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Attachment, Message, Turn, TurnStatus } from '@hachimi/protocol'
import { transaction } from './database.ts'
import { insertOutbox } from './outbox.ts'
import { cancelPendingForTurn, interruptOldPermissions } from './permissions.ts'
import { turnFrom } from './rows.ts'
import { findLocalMessage, insertTurnMessage, touchSession } from './sessions.ts'

export const interruptedReason = '执行中断，外部结果待核对'

type BeginTurn = { sessionId: string; localId: string; text: string; runEpoch: string; now: number }

export function beginTurnWithUserMessage(db: DatabaseSync, input: BeginTurn) {
  return transaction(db, () => {
    const { sessionId, localId, text, runEpoch, now } = input
    const existing = findLocalMessage(db, sessionId, localId)
    if (existing) return { message: existing, turn: null }
    const turnId = randomUUID()
    const messageId = randomUUID()
    const row = db.prepare(`
      INSERT INTO turns VALUES (?, ?, ?, 'running', ?, ?, NULL, NULL) RETURNING *
    `).get(turnId, sessionId, messageId, runEpoch, now)
    if (!row) throw new Error('任务写入失败')
    const message = insertTurnMessage(db, {
      id: messageId, sessionId, turnId, localId, role: 'user', text, attachments: [], createdAtMs: now,
    })
    return { message, turn: turnFrom(row) }
  })
}

type FinishTurn = {
  turn: Turn
  status: Exclude<TurnStatus, 'running' | 'interrupted'>
  now: number
  reason: string | null
  reply?: { text: string; attachments: Attachment[] }
  notify: boolean
}

export function completeTurnTransaction(db: DatabaseSync, input: FinishTurn) {
  return transaction(db, () => {
    const { turn, status, now, reason, reply, notify } = input
    const endedAtMs = Math.max(now, turn.startedAtMs)
    const row = db.prepare(`
      UPDATE turns SET execution_status = ?, ended_at_ms = ?, reason = ?
      WHERE id = ? AND execution_status = 'running' AND run_epoch = ? RETURNING *
    `).get(status, endedAtMs, reason, turn.id, turn.runEpoch)
    if (!row) return
    const permissions = cancelPendingForTurn(db, turn.id, endedAtMs)
    let message: Message | undefined
    if (status === 'completed' && reply) {
      message = insertTurnMessage(db, {
        id: randomUUID(), sessionId: turn.sessionId, turnId: turn.id, localId: null, role: 'assistant',
        ...reply, createdAtMs: endedAtMs,
      })
      insertOutbox(db, {
        kind: 'done', sessionId: turn.sessionId, dedupeKey: turn.id, payload: { messageId: message.id },
        now: endedAtMs, status: notify ? 'pending' : 'skipped',
      })
    }
    touchSession(db, turn.sessionId, endedAtMs)
    return { turn: turnFrom(row), message, permissions }
  })
}

export function sweepStaleEpoch(db: DatabaseSync, runEpoch: string, now: number) {
  return transaction(db, () => {
    const permissions = interruptOldPermissions(db, runEpoch, now)
    const turns = db.prepare(`
      UPDATE turns SET execution_status = 'interrupted', ended_at_ms = max(started_at_ms, ?), reason = ?
      WHERE run_epoch <> ? AND execution_status = 'running' RETURNING *
    `).all(now, interruptedReason, runEpoch).map(turnFrom)
    for (const turn of turns) touchSession(db, turn.sessionId, now)
    return { turns, permissions }
  })
}
