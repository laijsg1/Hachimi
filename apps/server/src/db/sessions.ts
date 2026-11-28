import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { MessageV2, SessionSnapshot } from '@hachimi/protocol'
import { messageFrom, timelineMessageFrom, permissionFrom, sessionFrom, turnFrom } from './rows.ts'

export function createSession(db: DatabaseSync, title: string, now: number) {
  const row = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?) RETURNING *').get(randomUUID(), title, now, now)
  if (!row) throw new Error('会话创建失败')
  return sessionFrom(row)
}

export function getSession(db: DatabaseSync, sessionId: string) {
  const row = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId)
  return row && sessionFrom(row)
}

export function listSessions(db: DatabaseSync, changedSince: number) {
  return db.prepare('SELECT * FROM sessions WHERE updated_at_ms >= ? ORDER BY updated_at_ms DESC, id')
    .all(Math.max(0, changedSince - 5000)).map(sessionFrom)
}

export function getSnapshot(db: DatabaseSync, sessionId: string, now: number, runEpoch: string): SessionSnapshot | undefined {
  if (!getSession(db, sessionId)) return
  const pendingPermissions = pendingForSession(db, sessionId, now, runEpoch)
  const permission = pendingPermissions[0]
  const approvedTurn = permission && db.prepare('SELECT * FROM turns WHERE id = ?').get(permission.turnId)
  const activeTurn = approvedTurn ?? db.prepare(`
    SELECT * FROM turns WHERE session_id = ? AND execution_status IN ('queued','running','cancelling')
    ORDER BY queued_at_ms DESC, rowid DESC LIMIT 1
  `).get(sessionId)
  const row = activeTurn ?? db.prepare('SELECT * FROM turns WHERE session_id = ? ORDER BY rowid DESC LIMIT 1').get(sessionId)
  return { sessionId, turn: row ? turnFrom(row) : null, pendingPermissions }
}

export function pendingForSession(db: DatabaseSync, sessionId: string, now: number, runEpoch: string) {
  return db.prepare(`
    SELECT p.* FROM permission_requests p JOIN turns t ON t.id = p.turn_id
    WHERE p.session_id = ? AND p.status = 'pending' AND p.expires_at_ms > ? AND p.run_epoch = ?
      AND t.execution_status = 'running' AND t.run_epoch = p.run_epoch ORDER BY p.rowid
  `).all(sessionId, now, runEpoch).map(permissionFrom)
}

export type MessagePage = { afterSeq?: number; beforeSeq?: number; limit: number }

export function listMessages(db: DatabaseSync, sessionId: string, page: MessagePage) {
  return messageRows(db, sessionId, { ...page, afterSeq: page.beforeSeq === undefined ? page.afterSeq ?? 0 : undefined }).map((row) => messageFrom(db, row))
}

export function listMessagesV2(db: DatabaseSync, sessionId: string, page: MessagePage) {
  return messageRows(db, sessionId, page).map((row) => timelineMessageFrom(db, row))
}

function messageRows(db: DatabaseSync, sessionId: string, { afterSeq, beforeSeq, limit }: MessagePage) {
  if (afterSeq === undefined && beforeSeq === undefined) {
    return db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT ?')
      .all(sessionId, limit).reverse()
  }
  if (beforeSeq !== undefined) {
    return db.prepare('SELECT * FROM messages WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?')
      .all(sessionId, beforeSeq, limit).reverse()
  }
  return db.prepare('SELECT * FROM messages WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?')
    .all(sessionId, afterSeq ?? 0, limit)
}

export function findLocalMessage(db: DatabaseSync, sessionId: string, localId: string) {
  const row = db.prepare('SELECT * FROM messages WHERE session_id = ? AND local_id = ?').get(sessionId, localId)
  return row && messageFrom(db, row)
}

export function insertMessage(db: DatabaseSync, message: Omit<MessageV2, 'seq'>, payloadHash?: string) {
  const saved = insertMessageV2(db, message, payloadHash)
  return messageFrom(db, saved)
}

export function insertTimelineMessage(db: DatabaseSync, message: Omit<MessageV2, 'seq'>, payloadHash?: string, replyToMessageId?: string) {
  return timelineMessageFrom(db, insertMessageV2(db, message, payloadHash, replyToMessageId))
}

export function insertMessageV2(db: DatabaseSync, message: Omit<MessageV2, 'seq'>, payloadHash?: string, replyToMessageId?: string) {
  const row = db.prepare(`
    INSERT INTO messages(id, session_id, turn_id, seq, local_id, role, text, attachments, created_at_ms, kind, payload_hash, reply_to_message_id)
    VALUES (?, ?, ?, (SELECT coalesce(max(seq), 0) + 1 FROM messages WHERE session_id = ?), ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING *
  `).get(message.id, message.sessionId, message.turnId, message.sessionId, message.localId, message.role,
    message.text, JSON.stringify(message.attachments), message.createdAtMs, message.kind ?? null, payloadHash ?? null, replyToMessageId ?? null)
  if (!row) throw new Error('消息写入失败')
  touchSession(db, message.sessionId, message.createdAtMs)
  return row
}

export function touchSession(db: DatabaseSync, sessionId: string, now: number) {
  db.prepare('UPDATE sessions SET updated_at_ms = max(updated_at_ms, ?) WHERE id = ?').run(now, sessionId)
}
