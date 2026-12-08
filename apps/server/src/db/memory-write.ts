import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { MemoryCategory, MemoryItem } from '@hachimi/protocol'
import { memoryBucket, memoryBudgets, memoryLineBytes } from '../memory-format.ts'
import type { MemoryBucket } from '../memory-format.ts'
import { transaction } from './database.ts'
import { readState, saveState } from './runtime-state.ts'
import { forgetMemoryChain, memoryContentDigest } from './memory-forget-chain.ts'

type NewFact = { bucket: MemoryBucket; category?: MemoryCategory; factKey?: string; content: string }
export type MemoryEdit =
  | ({ op: 'add'; targets?: readonly string[] } & NewFact)
  | ({ op: 'replace'; targets: readonly string[] } & NewFact)
  | { op: 'retire' | 'forget'; bucket: MemoryBucket; targets: readonly string[] }

export type MemoryAuthor = {
  kind: NonNullable<MemoryItem['authorKind']>; scope?: string; deliveryId?: number; turnId?: string; toolCallId?: string
  sessionId?: string; sourceMessageId?: string; sourceMessageIds?: readonly string[]
}
type WriteOptions = { snapshotRevision: number; shrinkOnly?: boolean; author: MemoryAuthor; now: number; redact: (text: string) => string }

export function recordMemoryEvent(db: DatabaseSync, revision: number, op: MemoryEdit['op'], itemId: string,
  successor: string | null, bucket: MemoryBucket, author: MemoryAuthor, now: number, minRevision: number | null = null) {
  db.prepare(`INSERT INTO memory_events(revision,op,item_id,successor_id,bucket,author_kind,author_scope,
    author_delivery_id,author_turn_id,tool_call_id,min_created_revision,session_id,created_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(revision, op, itemId, successor, bucket, author.kind, author.scope ?? null,
      author.deliveryId ?? null, author.turnId ?? null, author.toolCallId ?? null, minRevision, author.sessionId ?? null, now)
}

type Row = Pick<MemoryItem, 'id' | 'category' | 'content' | 'factKey' | 'handle'> & { created: number }
const normalized = (content: string) => content.normalize('NFKC').trim()

// Caller holds BEGIN IMMEDIATE across the privacy fence, CAS checks, allocation and receipt.
export function applyMemoryEdits(db: DatabaseSync, edits: readonly MemoryEdit[], options: WriteOptions) {
  const { snapshotRevision, author, now, redact } = options
  if (author.toolCallId != null && !author.turnId) throw new Error('memory_tool_turn_required')
  const noopKey = author.toolCallId == null ? undefined : 'memory_tool_noop:' + JSON.stringify([author.turnId, author.toolCallId])
  const noop = noopKey && readState(db, noopKey)
  if (noop === 'memory_budget_exceeded') return { status: 'duplicate', applied: 0, error: noop } as const
  if (noopKey && (noop || db.prepare('SELECT 1 FROM memory_events WHERE author_turn_id=? AND tool_call_id=?')
    .get(author.turnId!, author.toolCallId!))) return { status: 'duplicate', applied: 0 } as const
  if (db.prepare("SELECT 1 FROM memory_events WHERE op='forget' AND revision>? LIMIT 1").get(snapshotRevision)) {
    return { status: 'forgotten', applied: 0 } as const
  }
  const revision = Number(readState(db, 'memory_revision') ?? 1) + 1
  let error: 'memory_budget_exceeded' | undefined
  let applied = 0
  // Only the first event carries the unique call receipt. All group edges retain provenance.
  let eventAuthor = author
  function event(op: MemoryEdit['op'], id: string, bucket: MemoryBucket, successor: string | null, minRevision?: number) {
    recordMemoryEvent(db, revision, op, id, successor, bucket, eventAuthor, now, minRevision)
    eventAuthor = { ...author, toolCallId: undefined }
  }
  for (const edit of edits) {
    const rows = db.prepare(`SELECT id,category,handle,fact_key AS factKey,content,created_revision AS created
      FROM memory_items WHERE status='active'`).all() as Row[]
    const refs = new Set(edit.targets ?? [])
    const targets = new Set<Row>()
    const candidates = edit.op === 'forget'
      ? db.prepare(`SELECT id,category,handle,created_revision AS created FROM memory_items
          WHERE status<>'forgotten' AND (retired_revision IS NULL OR retired_revision<=?)`).all(snapshotRevision) as Row[]
      : rows
    for (const ref of refs) {
      const matches = candidates.filter(row => row.id === ref || row.handle === ref)
      if (matches.length === 1) targets.add(matches[0]!)
    }
    if ((edit.op === 'add') !== (refs.size === 0) || targets.size !== refs.size) continue
    const parents = [...targets]
    if (parents.some(r => r.created > snapshotRevision || memoryBucket(r.category) !== edit.bucket)) continue
    if (!('content' in edit)) {
      let changed = false
      for (const row of targets) {
        if (edit.op === 'forget') {
          const forgotten = forgetMemoryChain(db, row.id, revision, now, snapshotRevision)
          if (!forgotten) continue
          event('forget', forgotten.headId, forgotten.bucket, null, forgotten.minRevision)
        } else {
          db.prepare("UPDATE memory_items SET status='superseded',retired_revision=?,updated_at_ms=? WHERE id=?").run(revision, now, row.id)
          event('retire', row.id, edit.bucket, null)
        }
        changed = true
      }
      if (!changed) continue
    } else {
      const category = edit.category ?? parents[0]?.category ?? (edit.bucket === 'user' ? 'preference' : 'ongoing_fact')
      const content = redact(edit.content).trim()
      if (!content || content.includes('\0') || Array.from(content).length > 500 || memoryBucket(category) !== edit.bucket) continue
      if ((author.kind === 'reviewer' || author.kind === 'dream') &&
        db.prepare('SELECT 1 FROM forgotten_memory_content WHERE digest=?').get(memoryContentDigest(content))) continue
      const remaining = rows.filter(r => !targets.has(r))
      const counter = 'memory_handle_seq_' + edit.bucket
      let sequence = Number(readState(db, counter) ?? 0) + 1
      let handle = edit.bucket[0] + String(sequence)
      // A legacy fact_key may already occupy the default key for this number.
      while (!edit.factKey && remaining.some(r => r.category === category && r.factKey === handle)) {
        handle = edit.bucket[0] + String(++sequence)
      }
      const factKey = edit.factKey === undefined ? handle : redact(edit.factKey)
      const comparison = normalized(content)
      if (!factKey.trim() || remaining.some(r => (r.category === category && r.factKey === factKey)
        || normalized(redact(r.content)) === comparison)) continue
      if (targets.size === 1 && normalized(parents[0]!.content) === comparison && parents[0]!.category === category) continue
      const { usedBytes, limitBytes } = memoryBudgets(rows)[edit.bucket]
      const net = memoryLineBytes({ handle, factKey, content, category }) - parents.reduce((sum, row) => sum + memoryLineBytes(row), 0)
      if (options.shrinkOnly && net >= 0) continue
      if (net > 0 && usedBytes + net > limitBytes) {
        error = 'memory_budget_exceeded'
        continue
      }
      const id = randomUUID()
      for (const row of targets) db.prepare("UPDATE memory_items SET status='superseded',retired_revision=?,updated_at_ms=? WHERE id=?")
        .run(revision, now, row.id)
      db.prepare(`INSERT INTO memory_items(id,handle,category,fact_key,content,status,source_user_message_id,created_revision,created_at_ms,updated_at_ms)
        VALUES(?,?,?,?,?,'active',?,?,?,?)`).run(id, handle, category, factKey, content, author.sourceMessageId ?? null, revision, now, now)
      const sources = author.sourceMessageIds ?? (author.sourceMessageId ? [author.sourceMessageId] : [])
      db.prepare('INSERT OR IGNORE INTO memory_item_sources(item_id,message_id) SELECT ?,value FROM json_each(?)')
        .run(id, JSON.stringify(sources))
      for (const row of targets) {
        db.prepare('UPDATE memory_items SET superseded_by_id=? WHERE id=?').run(id, row.id)
        event('replace', row.id, edit.bucket, id)
      }
      if (!targets.size) event('add', id, edit.bucket, null)
    }
    applied++
  }
  if (applied) saveState(db, 'memory_revision', String(revision))
  // A completed no-op has no edit to audit. Keep its receipt so a later retry
  // cannot turn an earlier deduplication into a new fact after retirement.
  else if (noopKey) saveState(db, noopKey, error ?? '1')
  return { status: 'processed', applied, ...(error && { error }) } as const
}

export function commitMemoryEdits(db: DatabaseSync, edits: readonly MemoryEdit[], options: WriteOptions) {
  return transaction(db, () => applyMemoryEdits(db, edits, options))
}
