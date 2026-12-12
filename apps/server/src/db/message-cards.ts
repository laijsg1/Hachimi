import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import {
  cardResponsePayloadSchema,
  messageCardSchema,
  messageCardStateSchema,
} from '@hachimi/protocol'
import type {
  CardResponsePayload,
  MessageCard,
  MessageCardState,
} from '@hachimi/protocol'
import { z } from 'zod'
import { messageCardsSchemaAvailable } from './migration-message-cards.ts'

type Row = Record<string, SQLOutputValue>

const messageCardsArraySchema = z.array(messageCardSchema).max(4)
  .refine((cards) => new Set(cards.map((card) => card.id)).size === cards.length, {
    message: '卡片 ID 必须唯一',
  })

export type MessageCardRow = {
  messageId: string
  cardId: string
  sessionId: string
  targetThreadSessionId: string | null
  cardOrder: number
  card: MessageCard
  state: MessageCardState | null
  responseClientId: string | null
  createdAtMs: number
  updatedAtMs: number
}

export type InsertMessageCardsInput = {
  messageId: string
  sessionId: string
  cards: readonly MessageCard[]
  targetThreadSessionId?: string | null
  now: number
}

export type UpdateCardStateCasInput =
  | {
      messageId: string
      cardId: string
      expectedRevision: number
      status: 'submitted'
      response: CardResponsePayload
      responseClientId: string
      responseMessageId: string | null
      now: number
    }
  | {
      messageId: string
      cardId: string
      expectedRevision: number
      status: 'stale'
      now: number
    }

export type UpdateCardStateCasResult =
  | { updated: true; cardState: MessageCardState }
  | { updated: false; cardState: MessageCardState | null }

export type AttachmentDimensions = {
  width: number | null
  height: number | null
}

export function isInteractiveCard(card: MessageCard): boolean {
  return Boolean(card.choice || card.actions?.some((action) => action.kind === 'reply'))
}

function parseCardStateFromRow(row: Row): MessageCardState | null {
  if (typeof row.status !== 'string') return null
  let response: CardResponsePayload | null = null
  if (typeof row.response_json === 'string' && row.response_json) {
    response = cardResponsePayloadSchema.parse(JSON.parse(row.response_json))
  }
  return messageCardStateSchema.parse({
    cardId: row.card_id,
    status: row.status,
    revision: row.revision,
    response,
    responseMessageId: typeof row.response_message_id === 'string' ? row.response_message_id : null,
    updatedAtMs: row.updated_at_ms,
  })
}

function parseCardFromRow(row: Row): MessageCard {
  if (typeof row.spec_json !== 'string') throw new Error('卡片 spec_json 无效')
  return messageCardSchema.parse(JSON.parse(row.spec_json))
}

export function insertMessageCards(
  db: DatabaseSync,
  input: InsertMessageCardsInput,
): { cards: MessageCard[]; cardStates: MessageCardState[] } {
  if (!messageCardsSchemaAvailable(db) || input.cards.length === 0) {
    return { cards: [], cardStates: [] }
  }
  const cards = messageCardsArraySchema.parse(input.cards)
  const targetThreadSessionId = input.targetThreadSessionId ?? null
  const insert = db.prepare(`
    INSERT INTO message_cards (
      message_id, card_id, session_id, target_thread_session_id, card_order,
      spec_json, status, revision, response_json, response_client_id, response_message_id,
      created_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, NULL, NULL, NULL, ?, ?)
  `)
  const cardStates: MessageCardState[] = []
  for (const [index, card] of cards.entries()) {
    const status = isInteractiveCard(card) ? 'open' : null
    insert.run(
      input.messageId,
      card.id,
      input.sessionId,
      targetThreadSessionId,
      index,
      JSON.stringify(card),
      status,
      input.now,
      input.now,
    )
    if (status !== null) {
      cardStates.push({
        cardId: card.id,
        status,
        revision: 1,
        response: null,
        responseMessageId: null,
        updatedAtMs: input.now,
      })
    }
  }
  return { cards, cardStates }
}

export function readMessageCardsWithStates(
  db: DatabaseSync,
  messageId: string,
): { cards: MessageCard[]; cardStates: MessageCardState[] } {
  if (!messageCardsSchemaAvailable(db)) return { cards: [], cardStates: [] }
  const rows = db.prepare(`
    SELECT card_id, spec_json, status, revision, response_json, response_message_id, updated_at_ms
    FROM message_cards
    WHERE message_id = ?
    ORDER BY card_order ASC, rowid ASC
    LIMIT 4
  `).all(messageId)
  if (rows.length === 0) return { cards: [], cardStates: [] }
  const cards: MessageCard[] = []
  const cardStates: MessageCardState[] = []
  for (const row of rows) {
    cards.push(parseCardFromRow(row))
    const state = parseCardStateFromRow(row)
    if (state) cardStates.push(state)
  }
  return { cards, cardStates }
}

export function readMessageCards(db: DatabaseSync, messageId: string): MessageCard[] {
  return readMessageCardsWithStates(db, messageId).cards
}

export function readCardStates(db: DatabaseSync, messageId: string): MessageCardState[] {
  return readMessageCardsWithStates(db, messageId).cardStates
}

export function findMessageCard(
  db: DatabaseSync,
  messageId: string,
  cardId: string,
): MessageCardRow | undefined {
  if (!messageCardsSchemaAvailable(db)) return undefined
  const row = db.prepare(`
    SELECT message_id, card_id, session_id, target_thread_session_id, card_order,
      spec_json, status, revision, response_json, response_client_id, response_message_id,
      created_at_ms, updated_at_ms
    FROM message_cards
    WHERE message_id = ? AND card_id = ?
  `).get(messageId, cardId)
  if (!row) return undefined
  return {
    messageId: String(row.message_id),
    cardId: String(row.card_id),
    sessionId: String(row.session_id),
    targetThreadSessionId: typeof row.target_thread_session_id === 'string' ? row.target_thread_session_id : null,
    cardOrder: Number(row.card_order),
    card: parseCardFromRow(row),
    state: parseCardStateFromRow(row),
    responseClientId: typeof row.response_client_id === 'string' ? row.response_client_id : null,
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
  }
}

export function markThreadCardsStale(
  db: DatabaseSync,
  threadSessionId: string,
  now: number,
): Array<{ sessionId: string; messageId: string; cardStates: MessageCardState[] }> {
  if (!messageCardsSchemaAvailable(db)) return []
  const affected = db.prepare(`
    SELECT DISTINCT session_id, message_id
    FROM message_cards
    WHERE target_thread_session_id = ? AND status = 'open'
    ORDER BY session_id ASC, message_id ASC
  `).all(threadSessionId)
  if (affected.length === 0) return []
  db.prepare(`
    UPDATE message_cards
    SET status = 'stale', revision = revision + 1, updated_at_ms = ?
    WHERE target_thread_session_id = ? AND status = 'open'
  `).run(now, threadSessionId)
  return affected.map((row) => {
    const sessionId = String(row.session_id)
    const messageId = String(row.message_id)
    return { sessionId, messageId, cardStates: readCardStates(db, messageId) }
  })
}

export function updateCardStateCas(
  db: DatabaseSync,
  input: UpdateCardStateCasInput,
): UpdateCardStateCasResult {
  if (!messageCardsSchemaAvailable(db)) return { updated: false, cardState: null }
  let changes = 0
  if (input.status === 'submitted') {
    const response = cardResponsePayloadSchema.parse(input.response)
    const result = db.prepare(`
      UPDATE message_cards
      SET status = 'submitted',
          revision = revision + 1,
          response_json = ?,
          response_client_id = ?,
          response_message_id = ?,
          updated_at_ms = ?
      WHERE message_id = ? AND card_id = ? AND status = 'open' AND revision = ?
    `).run(
      JSON.stringify(response),
      input.responseClientId,
      input.responseMessageId,
      input.now,
      input.messageId,
      input.cardId,
      input.expectedRevision,
    )
    changes = Number(result.changes)
  } else {
    const result = db.prepare(`
      UPDATE message_cards
      SET status = 'stale',
          revision = revision + 1,
          updated_at_ms = ?
      WHERE message_id = ? AND card_id = ? AND status = 'open' AND revision = ?
    `).run(
      input.now,
      input.messageId,
      input.cardId,
      input.expectedRevision,
    )
    changes = Number(result.changes)
  }
  const latest = findMessageCard(db, input.messageId, input.cardId)
  if (changes === 1 && latest?.state) {
    return { updated: true, cardState: latest.state }
  }
  return { updated: false, cardState: latest?.state ?? null }
}

export function readAttachmentDimensions(
  db: DatabaseSync,
  attachmentIds: readonly string[],
): Map<string, AttachmentDimensions> {
  const result = new Map<string, AttachmentDimensions>()
  if (attachmentIds.length === 0) return result
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 3) return result
  const unique = [...new Set(attachmentIds)]
  const placeholders = unique.map(() => '?').join(', ')
  const rows = db.prepare(`SELECT id, width, height FROM attachments WHERE id IN (${placeholders})`).all(...unique)
  for (const row of rows) {
    if (typeof row.id !== 'string') continue
    const width = typeof row.width === 'number' && Number.isInteger(row.width) && row.width > 0 ? row.width : null
    const height = typeof row.height === 'number' && Number.isInteger(row.height) && row.height > 0 ? row.height : null
    if (width !== null || height !== null) {
      result.set(row.id, { width, height })
    }
  }
  return result
}
