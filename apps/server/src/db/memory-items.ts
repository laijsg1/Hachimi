import type { DatabaseSync } from 'node:sqlite'
import { memoryKeySchema, memoryStateSchema } from '@hachimi/protocol'
import type { MemoryDoc, MemoryItem, MemoryKey } from '@hachimi/protocol'
import { applyMemoryEdits } from './memory-write.ts'
import type { MemoryEdit } from './memory-write.ts'
import { memoryV2Version } from './migration-memory-v2.ts'
import { memoryBucket, memoryBudgets } from '../memory-format.ts'
import type { MemoryFact } from '../memory-format.ts'
import { limitBytes } from './context-text.ts'
import { readTransaction, transaction } from './database.ts'
import { readState, saveState } from './runtime-state.ts'

const invalidReplyKey = 'memory_distillation_invalid_reply'
const maxItemLength = 500
const legacyEscape = '\uFEFF'
const legacyCategory = { soul: 'response_style', user: 'user_profile', memory: 'ongoing_fact' } as const
const docKey = { response_style: 'soul', user_profile: 'user', preference: 'user', ongoing_fact: 'memory' } as const

type Fact = Pick<MemoryItem, 'category' | 'factKey' | 'content'>
export type MemoryOperation = ({ op: 'upsert'; replacesId?: string } & Fact) | { op: 'forget'; targetIds: string[] }
type PendingMemory = { id: number; source: string; productSessionId?: string; text: string; adjacentAssistantText: string; revision: number; items: MemoryItem[] }

function splitLegacyContent(content: string) {
  if (!content.trim()) return []
  const characters = Array.from(content)
  const chunks: string[] = []
  let start = 0
  while (start < characters.length) {
    const needsEscape = characters[start] === '\0' || characters[start] === legacyEscape
    const limit = Math.min(start + maxItemLength - Number(needsEscape), characters.length)
    let end = limit
    if (limit < characters.length) {
      const prefix = characters.slice(start, limit).join('')
      const boundaries = [...prefix.matchAll(/\n[ \t]*\n+|[。！？!?](?=\s|\p{Script=Han}|$)|\.(?=\s|$)|\n/gu)]
      const boundary = boundaries.at(-1)
      if (boundary) {
        const offset = Array.from(prefix.slice(0, boundary.index + boundary[0].length)).length
        if (offset >= 400) end = start + offset
      }
    }
    chunks.push((needsEscape ? legacyEscape : '') + characters.slice(start, end).join(''))
    start = end
  }
  return chunks
}

export function memoryRevision(db: DatabaseSync) {
  return Number(readState(db, 'memory_revision') ?? 1)
}

function legacyFact(key: MemoryKey, content: string, part: number): Fact {
  return { category: legacyCategory[key], factKey: 'legacy_' + key + '_' + String(part).padStart(6, '0'), content }
}

function decodeLegacyContent<T extends Fact>(item: T): T {
  return item.factKey.startsWith('legacy_') && item.content.startsWith(legacyEscape)
    ? { ...item, content: item.content.slice(1) } : item
}

export function importLegacyMemory(db: DatabaseSync, docs: MemoryDoc[], revision: number, activeLimit = Infinity) {
  const byKey = new Map(docs.map((doc) => [doc.key, doc]))
  const parts = memoryKeySchema.options.flatMap((key) => {
    const doc = byKey.get(key)
    return doc ? splitLegacyContent(doc.content).map((content, index) => ({
      ...legacyFact(key, content, index), at: doc.updatedAtMs,
    })) : []
  })
  const insert = db.prepare(`
    INSERT INTO memory_items (id, category, fact_key, content, status, created_revision, retired_revision, created_at_ms, updated_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  for (const [index, { category, factKey, content, at }] of parts.entries()) {
    const active = index < activeLimit
    insert.run(factKey, category, factKey, content, active ? 'active' : 'forgotten', revision, active ? null : revision + 1, at, at)
  }
  if (parts.length > activeLimit) saveState(db, 'memory_revision', String(revision + 1))
}

export function initializeMemory(db: DatabaseSync, content: Partial<Record<MemoryKey, string>>, now: number) {
  transaction(db, () => {
    if (readState(db, 'memory_migrated') === '1') return
    const revision = memoryRevision(db)
    importLegacyMemory(db, memoryKeySchema.options.map((key) => ({
      key, content: content[key] ?? '', revision, updatedAtMs: now,
    })), revision)
    saveState(db, 'memory_migrated', '1')
  })
}

export function memoryAt(db: DatabaseSync, revision: number): Fact[] {
  if (revision < Number(readState(db, 'memory_items_start_revision'))) {
    const latest = db.prepare('SELECT content FROM memory_history WHERE key = ? AND revision <= ? ORDER BY revision DESC LIMIT 1')
    return (['memory', 'soul', 'user'] as const).flatMap((key) => {
      const content = latest.get(key, revision)?.content
      return typeof content === 'string' && content.trim() ? [legacyFact(key, content, 0)] : []
    })
  }
  const items = db.prepare(`
    SELECT category, fact_key AS factKey, content FROM memory_items
    WHERE created_revision <= ? AND (retired_revision IS NULL OR retired_revision > ?)
    ORDER BY category, fact_key
  `).all(revision, revision) as Fact[]
  return items.map(decodeLegacyContent)
}

function projectDocs(items: MemoryItem[], revision: number): MemoryDoc[] {
  return memoryKeySchema.options.map((key) => {
    const entries = items.filter(({ category }) => docKey[category] === key)
    const legacy = entries.filter(({ id }) => id.startsWith('legacy_')).map(({ content }) => content).join('')
    const facts = entries.filter(({ id }) => !id.startsWith('legacy_')).map(({ content }) => content)
    return { key, content: [legacy, ...facts].filter(Boolean).join('\n\n'), revision,
      updatedAtMs: Math.max(0, ...entries.map(({ updatedAtMs }) => updatedAtMs)) }
  })
}

function hasMemoryV2(db: DatabaseSync) {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version) >= memoryV2Version
}

export function activeMemoryItems(db: DatabaseSync, v2 = hasMemoryV2(db)) {
  const metadata = v2 ? `handle, bucket, coalesce((
      SELECT author_kind FROM memory_events e WHERE (e.op='add' AND e.item_id=memory_items.id)
        OR e.successor_id=memory_items.id ORDER BY e.id LIMIT 1), 'migration') AS authorKind,` : ''
  const items = db.prepare(`
    SELECT id, ${metadata} category, fact_key AS factKey, content, created_at_ms AS createdAtMs, updated_at_ms AS updatedAtMs
    FROM memory_items WHERE status = 'active' ORDER BY category, fact_key
  `).all() as MemoryItem[]
  return items.map(decodeLegacyContent)
}

export function readMemory(db: DatabaseSync) {
  function snapshot() {
    const revision = memoryRevision(db)
    const v2 = hasMemoryV2(db)
    const items = activeMemoryItems(db, v2)
    const lastDream = readState(db, 'memory_dream_last_run_at_ms')
    return memoryStateSchema.parse({ revision, items, docs: projectDocs(items, revision),
      ...(v2 && { budgets: memoryBudgets(items) }), ...(lastDream != null && { lastDreamAtMs: Number(lastDream) }) })
  }
  return db.isTransaction ? snapshot() : readTransaction(db, snapshot)
}

export function enqueueMemoryDistillation(db: DatabaseSync, messageId: string) {
  db.prepare('INSERT INTO memory_distillation (source_user_message_id) VALUES (?) ON CONFLICT DO NOTHING').run(messageId)
}

export function readPendingMemory(db: DatabaseSync): PendingMemory | undefined {
  return readTransaction(db, () => {
    const row = db.prepare(`
      SELECT queue.id, queue.source_user_message_id AS source, message.text, message.session_id, (
        SELECT CASE WHEN prior.role = 'assistant' THEN substr(prior.text, 1, 1024) END
        FROM messages prior WHERE prior.session_id = message.session_id AND prior.seq < message.seq
        ORDER BY prior.seq DESC LIMIT 1
      ) AS adjacent_assistant
      FROM memory_distillation queue
      LEFT JOIN messages message ON message.id = queue.source_user_message_id AND message.role = 'user'
      WHERE queue.processed = 0 ORDER BY queue.id LIMIT 1
    `).get()
    if (typeof row?.id !== 'number' || typeof row.source !== 'string') return
    return { id: row.id, source: row.source,
      ...(typeof row.session_id === 'string' && { productSessionId: row.session_id }), text: typeof row.text === 'string' ? row.text : '',
      adjacentAssistantText: limitBytes(String(row.adjacent_assistant ?? ''), 1024),
      revision: memoryRevision(db), items: activeMemoryItems(db) }
  })
}

export function recordInvalidMemoryReply(db: DatabaseSync, snapshot: PendingMemory) {
  return transaction(db, () => {
    const pending = db.prepare('SELECT source_user_message_id AS source FROM memory_distillation WHERE id = ? AND processed = 0')
      .get(snapshot.id)
    if (pending?.source !== snapshot.source) return 'gone'
    if (readState(db, invalidReplyKey) !== snapshot.source) {
      saveState(db, invalidReplyKey, snapshot.source)
      return 'retry'
    }
    markMemoryProcessed(db, snapshot)
    return 'processed'
  })
}

function markMemoryProcessed(db: DatabaseSync, snapshot: PendingMemory) {
  db.prepare('UPDATE memory_distillation SET processed = 1 WHERE id = ?').run(snapshot.id)
  db.prepare('DELETE FROM kv_state WHERE key = ? AND value = ?').run(invalidReplyKey, snapshot.source)
}

export function skipPendingMemory(db: DatabaseSync, snapshot: PendingMemory) {
  return transaction(db, () => {
    const pending = db.prepare('SELECT source_user_message_id AS source FROM memory_distillation WHERE id = ? AND processed = 0')
      .get(snapshot.id)
    if (pending?.source !== snapshot.source) return false
    markMemoryProcessed(db, snapshot)
    return true
  })
}

export function commitPendingMemory(db: DatabaseSync, snapshot: PendingMemory, operations: readonly MemoryOperation[], now: number,
  redact: (text: string) => string = text => text) {
  return transaction(db, () => {
    const pending = db.prepare(`
      SELECT queue.source_user_message_id AS source, message.text
      FROM memory_distillation queue
      LEFT JOIN messages message ON message.id = queue.source_user_message_id AND message.role = 'user'
      WHERE queue.id = ? AND queue.processed = 0
    `).get(snapshot.id)
    if (pending?.source !== snapshot.source) return { status: 'gone' } as const
    if ((pending.text ?? '') !== snapshot.text) return { status: 'conflict' } as const
    const edits: MemoryEdit[] = []
    for (const op of snapshot.text.trim() ? operations : []) {
      if (op.op === 'forget') {
        for (const id of op.targetIds) {
          const item = snapshot.items.find(r => r.id === id)
          if (item) edits.push({ op: 'forget', bucket: memoryBucket(item.category), targets: [id] })
        }
      } else {
        const prior = op.replacesId === undefined
          ? snapshot.items.find(r => r.category === op.category && r.factKey === op.factKey)
          : snapshot.items.find(r => r.id === op.replacesId)
        if (op.replacesId !== undefined && !prior) continue
        edits.push({ ...op, op: prior ? 'replace' : 'add', targets: prior ? [prior.id] : [],
          bucket: memoryBucket(op.category) })
      }
    }
    const result = applyMemoryEdits(db, edits, { snapshotRevision: snapshot.revision, now, redact,
      author: { kind: 'reviewer', sessionId: snapshot.productSessionId, sourceMessageId: snapshot.source } })
    if (result.status === 'forgotten') return { status: 'conflict' } as const
    markMemoryProcessed(db, snapshot)
    if (!result.applied) return { status: 'processed' } as const
    return { status: 'processed', memory: readMemory(db) } as const
  })
}

export function workerMemoryPrivacyRevision(db: DatabaseSync) {
  const event = hasMemoryV2(db) ? "(SELECT max(revision) FROM memory_events WHERE op='forget')" : '0'
  return Number(db.prepare(`SELECT max(
    coalesce((SELECT max(retired_revision) FROM memory_items WHERE status='forgotten'),0),
    coalesce(${event},0)) AS revision`).get()?.revision)
}

export function workerMemoryAt(db: DatabaseSync, revision: number, after?: number): MemoryFact[] {
  const cutover = Number(readState(db, 'memory_items_start_revision'))
  if (revision < cutover) {
    return after === undefined && workerMemoryPrivacyRevision(db) <= cutover ? memoryAt(db, revision) : []
  }
  const added = after === undefined ? '' : ' AND created_revision > ?'
  const rows = db.prepare(`
    WITH RECURSIVE forgotten(id) AS (
      SELECT id FROM memory_items WHERE status='forgotten'
      UNION SELECT m.id FROM memory_items m JOIN forgotten f ON m.superseded_by_id=f.id
    )
    SELECT category,fact_key AS factKey,content${hasMemoryV2(db) ? ',handle' : ''} FROM memory_items
    WHERE id NOT IN (SELECT id FROM forgotten) AND created_revision<=? AND (retired_revision IS NULL OR retired_revision>?) ${added}
    ORDER BY category,fact_key
  `).all(revision, revision, ...(after === undefined ? [] : [after])) as MemoryFact[]
  return rows.map(row => decodeLegacyContent(row.handle ? row : { category: row.category, factKey: row.factKey, content: row.content }))
}
