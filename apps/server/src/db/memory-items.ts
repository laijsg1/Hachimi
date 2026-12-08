import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { memoryKeySchema, memoryStateSchema } from '@hachimi/protocol'
import type { MemoryCategory, MemoryDoc, MemoryItem, MemoryKey } from '@hachimi/protocol'
import { forgetMemoryChain } from './memory-forget-chain.ts'
import { limitBytes } from './context-text.ts'
import { readTransaction, transaction } from './database.ts'
import { readState, saveState } from './runtime-state.ts'

const maxActiveItems = 120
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

export function importLegacyMemory(db: DatabaseSync, docs: MemoryDoc[], revision: number) {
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
    const active = index < maxActiveItems
    insert.run(factKey, category, factKey, content, active ? 'active' : 'forgotten', revision, active ? null : revision + 1, at, at)
  }
  if (parts.length > maxActiveItems) saveState(db, 'memory_revision', String(revision + 1))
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

export function activeMemoryItems(db: DatabaseSync) {
  const items = db.prepare(`
    SELECT id, category, fact_key AS factKey, content, created_at_ms AS createdAtMs, updated_at_ms AS updatedAtMs
    FROM memory_items WHERE status = 'active' ORDER BY category, fact_key
  `).all() as MemoryItem[]
  return items.map(decodeLegacyContent)
}

export function readMemory(db: DatabaseSync) {
  const revision = memoryRevision(db)
  const items = activeMemoryItems(db)
  return memoryStateSchema.parse({ revision, items, docs: projectDocs(items, revision) })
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

const evictionPriority = { ongoing_fact: 0, preference: 1, response_style: 2, user_profile: 3 } satisfies Record<MemoryCategory, number>

function planMemory(items: MemoryItem[], operations: readonly MemoryOperation[], now: number) {
  const byId = new Map(items.map((item) => [item.id, item]))
  const key = ({ category, factKey }: Fact) => category + ':' + factKey
  const byKey = new Map(items.map((item) => [key(item), item]))
  const retired = new Map<string, string | null>()
  const forgotten = new Set<string>()
  const inserted: Array<Fact & { id: string }> = []
  const keys = new Set<string>()
  const touched = new Set<string>()
  for (const operation of operations) {
    if (operation.op === 'forget') {
      for (const id of operation.targetIds) {
        if (!byId.has(id) || touched.has(id)) continue
        touched.add(id)
        forgotten.add(id)
        retired.set(id, null)
      }
      continue
    }
    const { category, factKey, content, replacesId } = operation
    const destination = key(operation)
    const existing = byKey.get(destination)
    const previous = replacesId === undefined ? existing : byId.get(replacesId)
    if (replacesId !== undefined && !previous) continue
    if (keys.has(destination) || (previous && touched.has(previous.id))) continue
    if (existing && existing !== previous && !retired.has(existing.id)) continue
    keys.add(destination)
    if (previous) {
      touched.add(previous.id)
      if (key(previous) === destination && previous.content === content) continue
    }
    const id = randomUUID()
    if (previous) retired.set(previous.id, id)
    inserted.push({ id, category, factKey, content })
  }
  const remaining = items.filter(({ id }) => !retired.has(id))
  const overflow = remaining.length + inserted.length - maxActiveItems
  if (overflow <= 0) return { retired, forgotten, inserted }
  const evicted = new Set([...remaining, ...inserted.map((item) => ({ ...item, updatedAtMs: now }))]
    .sort((a, b) => evictionPriority[a.category] - evictionPriority[b.category] || a.updatedAtMs - b.updatedAtMs)
    .slice(0, overflow).map(({ id }) => id))
  for (const { id } of remaining) if (evicted.has(id)) retired.set(id, null)
  for (const [id, successor] of retired) if (successor && evicted.has(successor)) retired.set(id, null)
  return { retired, forgotten, inserted: inserted.filter(({ id }) => !evicted.has(id)) }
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

export function commitPendingMemory(db: DatabaseSync, snapshot: PendingMemory, operations: readonly MemoryOperation[], now: number) {
  return transaction(db, () => {
    const pending = db.prepare(`
      SELECT queue.source_user_message_id AS source, message.text
      FROM memory_distillation queue
      LEFT JOIN messages message ON message.id = queue.source_user_message_id AND message.role = 'user'
      WHERE queue.id = ? AND queue.processed = 0
    `).get(snapshot.id)
    if (pending?.source !== snapshot.source) return { status: 'gone' } as const
    if (memoryRevision(db) !== snapshot.revision || (pending.text ?? '') !== snapshot.text) return { status: 'conflict' } as const
    const { retired, forgotten, inserted } = planMemory(snapshot.items, snapshot.text.trim() ? operations : [], now)
    const next = snapshot.revision + 1
    const retire = db.prepare('UPDATE memory_items SET status = ?, retired_revision = ?, updated_at_ms = ? WHERE id = ?')
    for (const [id, successor] of retired) {
      if (forgotten.has(id)) forgetMemoryChain(db, id, next, now)
      else retire.run(successor ? 'superseded' : 'forgotten', next, now, id)
    }
    const insert = db.prepare(`
      INSERT INTO memory_items (id, category, fact_key, content, status, source_user_message_id, created_revision, created_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?)
    `)
    for (const { id, category, factKey, content } of inserted) insert.run(id, category, factKey, content, snapshot.source, next, now, now)
    const link = db.prepare('UPDATE memory_items SET superseded_by_id = ? WHERE id = ?')
    for (const [id, successor] of retired) if (successor) link.run(successor, id)
    markMemoryProcessed(db, snapshot)
    if (!retired.size && !inserted.length) return { status: 'processed' } as const
    saveState(db, 'memory_revision', String(next))
    return { status: 'processed', memory: readMemory(db) } as const
  })
}

export function workerMemoryPrivacyRevision(db: DatabaseSync) {
  return Number(db.prepare("SELECT coalesce(max(retired_revision),0) AS revision FROM memory_items WHERE status='forgotten'").get()?.revision)
}

export function workerMemoryAt(db: DatabaseSync, revision: number, after?: number): Fact[] {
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
    SELECT category,fact_key AS factKey,content FROM memory_items
    WHERE id NOT IN (SELECT id FROM forgotten) AND created_revision<=? AND (retired_revision IS NULL OR retired_revision>?) ${added}
    ORDER BY category,fact_key
  `).all(revision, revision, ...(after === undefined ? [] : [after])) as Fact[]
  return rows.map(decodeLegacyContent)
}
