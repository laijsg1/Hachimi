import { messageSchema, permissionRequestSchema, sessionSchema, turnSchema } from '@hachimi/protocol'
import type { SQLOutputValue } from 'node:sqlite'

type Row = Record<string, SQLOutputValue>

function json(value: SQLOutputValue | undefined): unknown {
  if (typeof value !== 'string') throw new Error('数据库 JSON 列无效')
  return JSON.parse(value)
}

export function sessionFrom(row: Row) {
  return sessionSchema.parse({ id: row.id, title: row.title, createdAtMs: row.created_at_ms, updatedAtMs: row.updated_at_ms })
}

export function messageFrom(row: Row) {
  return messageSchema.parse({
    id: row.id, sessionId: row.session_id, turnId: row.turn_id, seq: row.seq, localId: row.local_id,
    role: row.role, ...(row.kind != null && { kind: row.kind }), text: row.text, attachments: json(row.attachments), createdAtMs: row.created_at_ms,
  })
}

export function turnFrom(row: Row) {
  return turnSchema.parse({
    id: row.id, sessionId: row.session_id, userMessageId: row.user_message_id, executionStatus: row.execution_status,
    runEpoch: row.run_epoch, startedAtMs: row.started_at_ms, endedAtMs: row.ended_at_ms, reason: row.reason,
  })
}

export function permissionFrom(row: Row) {
  return permissionRequestSchema.parse({
    id: row.id, sessionId: row.session_id, turnId: row.turn_id, toolCallId: row.tool_call_id,
    action: row.action, targetSummary: row.target_summary, options: json(row.options), status: row.status,
    createdAtMs: row.created_at_ms, expiresAtMs: row.expires_at_ms, runEpoch: row.run_epoch,
  })
}
