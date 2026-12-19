import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import {
  taskThreadItemQuoteSchema, taskThreadItemSchema, taskThreadItemsResponseSchema,
} from '@hachimi/protocol'
import type {
  TaskThreadItem, TaskThreadItemKind, TaskThreadItemQuote, TaskThreadItemsResponse, TurnV2,
} from '@hachimi/protocol'
import { transaction, readTransaction } from './database.ts'
import { limitBytes } from './context-text.ts'
import { deliveryExternallyForgotten } from './memory-privacy.ts'
import { taskThreadItemsSchemaAvailable } from './migration-task-thread-items.ts'
import { taskThreadsV2Version } from './migration-task-threads-v2.ts'

export const maxTaskThreadItemsPerTurn = 20
export const defaultTaskThreadItemsLimit = 100

export type TaskThreadItemPage = { afterSeq?: number; beforeSeq?: number; limit: number }

export type FrozenQuotedThreadItem = TaskThreadItemQuote & { detail: string | null }

export type RecordTaskThreadItemResult =
  | { status: 'created'; item: TaskThreadItem; count: number; limit: number }
  | { status: 'unchanged'; item: TaskThreadItem; count: number; limit: number }
  | { status: 'cap_reached'; count: number; limit: number }
  | { status: 'rejected'; reason: 'schema_unavailable' | 'not_thread' | 'not_running' | 'compact_turn' | 'forgotten' }

type Row = Record<string, SQLOutputValue>

function itemFromRow(row: Row): TaskThreadItem {
  return taskThreadItemSchema.parse({
    id: row.id,
    sessionId: row.session_id,
    turnId: row.turn_id,
    generation: row.generation,
    seq: row.seq,
    kind: row.kind,
    title: row.title,
    detail: row.detail ?? null,
    createdAtMs: row.created_at_ms,
  })
}

function quoteFromRow(row: Row): TaskThreadItemQuote {
  return taskThreadItemQuoteSchema.parse({
    id: row.id,
    seq: row.seq,
    kind: row.kind,
    title: row.title,
  })
}

export function normalizeThreadItemTitle(raw: string): string {
  return raw.replace(/\s+/gu, ' ').trim().slice(0, 200)
}

export function normalizeThreadItemDetail(raw: string | null | undefined): string | null {
  if (raw == null) return null
  const trimmed = raw.trim()
  return trimmed ? trimmed.slice(0, 2000) : null
}

export function recordTaskThreadItem(
  db: DatabaseSync,
  task: TurnV2,
  input: { kind: TaskThreadItemKind; title: string; detail?: string | null },
  now = Date.now(),
): RecordTaskThreadItemResult {
  if (!taskThreadItemsSchemaAvailable(db)) {
    return { status: 'rejected', reason: 'schema_unavailable' }
  }
  const title = normalizeThreadItemTitle(input.title)
  const detail = normalizeThreadItemDetail(input.detail)
  return transaction(db, () => {
    const thread = db.prepare('SELECT 1 FROM task_threads WHERE session_id = ?').get(task.sessionId)
    if (!thread) return { status: 'rejected', reason: 'not_thread' } as const

    const turnRow = db.prepare(`
      SELECT execution_status FROM turns
      WHERE id = ? AND session_id = ? AND generation = ? AND run_epoch = ? AND source = 'worker'
    `).get(task.id, task.sessionId, task.generation, task.runEpoch)
    if (turnRow?.execution_status !== 'running') {
      return { status: 'rejected', reason: 'not_running' } as const
    }

    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= taskThreadsV2Version) {
      const turnInput = db.prepare('SELECT operation_kind FROM turn_inputs WHERE turn_id = ?').get(task.id)
      if (turnInput?.operation_kind === 'compact') {
        return { status: 'rejected', reason: 'compact_turn' } as const
      }
    }

    if (deliveryExternallyForgotten(db, task)) {
      return { status: 'rejected', reason: 'forgotten' } as const
    }

    const turnCount = Number(db.prepare(
      'SELECT count(*) AS total FROM task_thread_items WHERE session_id = ? AND turn_id = ?',
    ).get(task.sessionId, task.id)?.total ?? 0)

    const latestRow = db.prepare(`
      SELECT * FROM task_thread_items
      WHERE session_id = ? AND turn_id = ?
      ORDER BY seq DESC LIMIT 1
    `).get(task.sessionId, task.id)
    if (latestRow) {
      const latest = itemFromRow(latestRow)
      if (latest.kind === input.kind && latest.title === title && latest.detail === detail) {
        return { status: 'unchanged', item: latest, count: turnCount, limit: maxTaskThreadItemsPerTurn } as const
      }
    }

    if (turnCount >= maxTaskThreadItemsPerTurn) {
      return { status: 'cap_reached', count: turnCount, limit: maxTaskThreadItemsPerTurn } as const
    }

    const nextSeq = Number(db.prepare(
      'SELECT coalesce(max(seq), 0) AS max_seq FROM task_thread_items WHERE session_id = ?',
    ).get(task.sessionId)?.max_seq ?? 0) + 1
    const id = randomUUID()
    db.prepare(`
      INSERT INTO task_thread_items (id, session_id, turn_id, generation, seq, kind, title, detail, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, task.sessionId, task.id, task.generation, nextSeq, input.kind, title, detail, now)

    const item = taskThreadItemSchema.parse({
      id,
      sessionId: task.sessionId,
      turnId: task.id,
      generation: task.generation,
      seq: nextSeq,
      kind: input.kind,
      title,
      detail,
      createdAtMs: now,
    })
    return { status: 'created', item, count: turnCount + 1, limit: maxTaskThreadItemsPerTurn } as const
  })
}

export function readTaskThreadItemsInTransaction(
  db: DatabaseSync,
  sessionId: string,
  page: TaskThreadItemPage = { limit: defaultTaskThreadItemsLimit },
): TaskThreadItemsResponse {
  if (!taskThreadItemsSchemaAvailable(db)) {
    return { items: [], syncedSeq: 0, oldestLoadedSeq: 0, totalCount: 0 }
  }
  const limit = Math.max(1, Math.min(defaultTaskThreadItemsLimit, page.limit))
  const totalCount = Number(db.prepare(
    'SELECT count(*) AS total FROM task_thread_items WHERE session_id = ?',
  ).get(sessionId)?.total ?? 0)
  const rows = page.beforeSeq !== undefined
    ? db.prepare('SELECT * FROM task_thread_items WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?')
      .all(sessionId, page.beforeSeq, limit).reverse()
    : page.afterSeq !== undefined
      ? db.prepare('SELECT * FROM task_thread_items WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
        .all(sessionId, page.afterSeq, limit)
      : db.prepare('SELECT * FROM task_thread_items WHERE session_id = ? ORDER BY seq DESC LIMIT ?')
        .all(sessionId, limit).reverse()
  const items = rows.map(itemFromRow)
  return taskThreadItemsResponseSchema.parse({
    items,
    syncedSeq: items.at(-1)?.seq ?? 0,
    oldestLoadedSeq: items[0]?.seq ?? 0,
    totalCount,
  })
}

export function listTaskThreadItems(
  db: DatabaseSync,
  sessionId: string,
  page: TaskThreadItemPage = { limit: defaultTaskThreadItemsLimit },
): TaskThreadItemsResponse {
  return readTransaction(db, () => readTaskThreadItemsInTransaction(db, sessionId, page))
}

export function findTaskThreadItem(db: DatabaseSync, sessionId: string, itemId: string): TaskThreadItem | undefined {
  if (!taskThreadItemsSchemaAvailable(db)) return
  const row = db.prepare('SELECT * FROM task_thread_items WHERE session_id = ? AND id = ?').get(sessionId, itemId)
  return row ? itemFromRow(row) : undefined
}

export function saveMessageItemQuote(
  db: DatabaseSync,
  sessionId: string,
  messageId: string,
  itemId: string,
  now: number,
): TaskThreadItemQuote | undefined {
  if (!taskThreadItemsSchemaAvailable(db)) return
  const item = findTaskThreadItem(db, sessionId, itemId)
  if (!item) return
  db.prepare(`
    INSERT INTO message_item_quotes (message_id, session_id, item_id, created_at_ms)
    VALUES (?, ?, ?, ?)
  `).run(messageId, sessionId, itemId, now)
  return taskThreadItemQuoteSchema.parse({
    id: item.id,
    seq: item.seq,
    kind: item.kind,
    title: item.title,
  })
}

export function readMessageItemQuote(db: DatabaseSync, messageId: string): TaskThreadItemQuote | undefined {
  if (!taskThreadItemsSchemaAvailable(db)) return
  const row = db.prepare(`
    SELECT i.id, i.seq, i.kind, i.title
    FROM message_item_quotes q
    JOIN task_thread_items i ON i.id = q.item_id AND i.session_id = q.session_id
    WHERE q.message_id = ?
  `).get(messageId)
  return row ? quoteFromRow(row) : undefined
}

export function freezeQuotedThreadItem(
  db: DatabaseSync,
  sessionId: string,
  itemId: string,
): FrozenQuotedThreadItem | undefined {
  const item = findTaskThreadItem(db, sessionId, itemId)
  if (!item) return
  return {
    id: item.id,
    seq: item.seq,
    kind: item.kind,
    title: item.title,
    detail: item.detail ? limitBytes(item.detail, 2048) : null,
  }
}

export function readFrozenMessageItemQuote(
  db: DatabaseSync,
  sessionId: string,
  messageId: string,
): FrozenQuotedThreadItem | undefined {
  if (!taskThreadItemsSchemaAvailable(db)) return
  const row = db.prepare(`
    SELECT i.id, i.seq, i.kind, i.title, i.detail
    FROM message_item_quotes q
    JOIN task_thread_items i ON i.id = q.item_id AND i.session_id = q.session_id
    WHERE q.message_id = ? AND q.session_id = ?
  `).get(messageId, sessionId)
  if (!row) return
  const quote = quoteFromRow(row)
  return {
    ...quote,
    detail: typeof row.detail === 'string' && row.detail ? limitBytes(row.detail, 2048) : null,
  }
}
