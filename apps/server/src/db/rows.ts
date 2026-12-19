import { messageV2Schema, operationReceiptSchema, permissionRequestSchema, projectMessageV1, projectTurnV1, sessionSchema, turnStepSchema, turnV2Schema } from '@hachimi/protocol'
import type { TurnStep } from '@hachimi/protocol'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'

import { readAmbientAlertMetadata } from './ambient-alert-meta.ts'
import { isSuppressedAmbientNoticeId } from './context-suppression.ts'
import { readAttachmentDimensions, readMessageCardsWithStates } from './message-cards.ts'
import { messageCardsSchemaAvailable } from './migration-message-cards.ts'
import { anchorMetadata } from './task-threads.ts'
import { interleavedOrigin, summarizeReplyTarget } from './message-references.ts'
import { readAutoReplyMetadata, readCheckinMetadata } from './subsession-supervisor-meta.ts'
import { readMessageItemQuote } from './task-thread-items.ts'

type Row = Record<string, SQLOutputValue>

function json(value: SQLOutputValue | undefined): unknown {
  if (typeof value !== 'string') throw new Error('数据库 JSON 列无效')
  return JSON.parse(value)
}

export function sessionFrom(row: Row) {
  return sessionSchema.parse({ id: row.id, title: row.title, createdAtMs: row.created_at_ms, updatedAtMs: row.updated_at_ms })
}

export function messageFrom(db: DatabaseSync, row: Row) {
  return projectMessageV1(timelineMessageFrom(db, row))
}

export function timelineMessageFrom(db: DatabaseSync, row: Row) {
  const message = messageV2From(db, row)
  const target = typeof row.reply_to_message_id === 'string' ? row.reply_to_message_id : interleavedOrigin(db, message)
  const replyTo = target && summarizeReplyTarget(db, message.sessionId, target)
  return replyTo ? { ...message, replyTo } : message
}

function parseStepsJson(value: SQLOutputValue | undefined): TurnStep[] | undefined {
  if (typeof value !== 'string' || !value) return
  try {
    const parsed = z.array(turnStepSchema).safeParse(JSON.parse(value))
    return parsed.success && parsed.data.length > 0 ? parsed.data : undefined
  } catch { return }
}

function hydrateAttachments(db: DatabaseSync, raw: unknown) {
  if (!Array.isArray(raw) || raw.length === 0) return raw
  const idsToHydrate: string[] = []
  for (const item of raw) {
    if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
      const record = item as { id: string; width?: unknown; height?: unknown }
      if (record.width === undefined && record.height === undefined) idsToHydrate.push(record.id)
    }
  }
  if (idsToHydrate.length === 0) return raw
  const dims = readAttachmentDimensions(db, idsToHydrate)
  if (dims.size === 0) return raw
  return raw.map((item) => {
    if (!item || typeof item !== 'object' || typeof (item as { id?: unknown }).id !== 'string') return item
    const record = item as Record<string, unknown>
    if (record.width !== undefined || record.height !== undefined) return item
    const found = dims.get(String(record.id))
    if (!found) return item
    return {
      ...record,
      ...(found.width !== null && { width: found.width }),
      ...(found.height !== null && { height: found.height }),
    }
  })
}

function messageV2From(db: DatabaseSync, row: Row) {
  const steps = parseStepsJson(row.steps_json)
  const threadCheckin = row.turn_id === null
    && ((row.role === 'assistant' && row.kind == null) || (row.role === 'system' && row.kind === 'system_notice'))
    ? readCheckinMetadata(db, String(row.id)) : undefined
  const autoReply = row.role === 'system' && row.kind == null
    ? readAutoReplyMetadata(db, String(row.id)) : undefined
  const ambientAlert = row.turn_id === null && row.role === 'assistant' && row.kind == null
    ? readAmbientAlertMetadata(db, String(row.id)) : undefined
  const cardData = row.role !== 'user' && messageCardsSchemaAvailable(db)
    ? readMessageCardsWithStates(db, String(row.id)) : undefined
  const text = row.role === 'assistant' && row.turn_id === null && isSuppressedAmbientNoticeId(db, String(row.id))
    ? ''
    : row.text
  const quotedItem = row.role === 'user' && row.kind == null && row.reply_to_message_id == null
    ? readMessageItemQuote(db, String(row.id)) : undefined
  return messageV2Schema.parse({
    id: row.id, sessionId: row.session_id, turnId: row.turn_id, seq: row.seq, localId: row.local_id,
    role: row.role, ...(row.kind === 'task_thread_anchor' && { taskThread: anchorMetadata(db, String(row.id)) }),
    ...(quotedItem && { quotedItem }),
    ...(threadCheckin && { threadCheckin }),
    ...(autoReply && { autoReply }),
    ...(ambientAlert && { ambientAlert }),
    ...(row.kind != null && { kind: row.kind }),
    ...(steps && { steps }),
    ...(cardData && cardData.cards.length > 0 && { cards: cardData.cards }),
    ...(cardData && cardData.cardStates.length > 0 && { cardStates: cardData.cardStates }),
    text, attachments: hydrateAttachments(db, json(row.attachments)), createdAtMs: row.created_at_ms,
  })
}

export function turnFrom(row: Row) {
  return projectTurnV1(turnV2From(row))
}

export function turnV2From(row: Row) {
  return turnV2Schema.parse({
    id: row.id, sessionId: row.session_id, userMessageId: row.user_message_id, executionStatus: row.execution_status,
    parentTurnId: row.parent_turn_id, dispatchKey: row.dispatch_key, source: row.source, title: row.title,
    generation: row.generation, inputWatermarkSeq: row.input_watermark_seq, memoryRevision: row.memory_revision,
    hasPendingApproval: row.has_pending_approval === 1,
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

export function operationReceiptFrom(row: Row) {
  return operationReceiptSchema.parse({
    id: row.id, turnId: row.turn_id, generation: row.generation, toolCallId: row.tool_call_id,
    targetSummary: row.target_summary, status: row.status, createdAtMs: row.created_at_ms, updatedAtMs: row.updated_at_ms,
  })
}
