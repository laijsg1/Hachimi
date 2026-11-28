import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { memoryKeySchema, memoryStateSchema } from '@hachimi/protocol'
import type { MemoryCategory, MemoryDoc, MemoryItem, MemoryKey } from '@hachimi/protocol'
import { readTransaction, transaction } from './database.ts'
import { readState, saveState } from './runtime-state.ts'

const maxActiveItems = 120
const maxItemLength = 500
const legacyEscape = '\uFEFF'
const legacyCategory = { soul: 'response_style', user: 'user_profile', memory: 'ongoing_fact' } as const
const docKey = { response_style: 'soul', user_profile: 'user', preference: 'user', ongoing_fact: 'memory' } as const

type Fact = Pick<MemoryItem, 'category' | 'factKey' | 'content'>
export type MemoryOperation = ({ op: 'upsert'; replacesId?: string } & Fact) | { op: 'forget'; targetIds: string[] }
type PendingMemory = { id: number; source: string; text: string; revision: number; items: MemoryItem[] }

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
      SELECT queue.id, queue.source_user_message_id AS source, message.text
      FROM memory_distillation queue
      LEFT JOIN messages message ON message.id = queue.source_user_message_id AND message.role = 'user'
      WHERE queue.processed = 0 ORDER BY queue.id LIMIT 1
    `).get()
    if (typeof row?.id !== 'number' || typeof row.source !== 'string') return
    return { id: row.id, source: row.source, text: typeof row.text === 'string' ? row.text : '',
      revision: memoryRevision(db), items: activeMemoryItems(db) }
  })
}

function planMemory(items: MemoryItem[], operations: readonly MemoryOperation[]) {
  const byId = new Map(items.map((item) => [item.id, item]))
  const key = ({ category, factKey }: Fact) => category + ':' + factKey
  const byKey = new Map(items.map((item) => [key(item), item]))
  const retired = new Map<string, string | null>()
  const inserted: Array<Fact & { id: string }> = []
  const keys = new Set<string>()
  const touched = new Set<string>()
  for (const operation of operations) {
    if (operation.op === 'forget') {
      for (const id of operation.targetIds) {
        if (!byId.has(id) || touched.has(id)) return
        touched.add(id)
        retired.set(id, null)
      }
      continue
    }
    const { category, factKey, content, replacesId } = operation
    const destination = key(operation)
    const existing = byKey.get(destination)
    const previous = replacesId === undefined ? existing : byId.get(replacesId)
    if (replacesId !== undefined && !previous) return
    if (keys.has(destination) || (previous && touched.has(previous.id))) return
    keys.add(destination)
    if (previous) {
      touched.add(previous.id)
      if (key(previous) === destination && previous.content === content) continue
    }
    const id = randomUUID()
    if (previous) retired.set(previous.id, id)
    inserted.push({ id, category, factKey, content })
  }
  for (const fact of inserted) {
    const existing = byKey.get(key(fact))
    if (existing && !retired.has(existing.id)) return
  }
  const overflow = items.length - retired.size + inserted.length - maxActiveItems
  if (overflow > 0) {
    const eligible = items.filter(({ id, category }) => category === 'ongoing_fact' && !touched.has(id))
      .sort((a, b) => a.updatedAtMs - b.updatedAtMs)
    if (eligible.length < overflow) return
    for (const { id } of eligible.slice(0, overflow)) retired.set(id, null)
  }
  return { retired, inserted }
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
    const plan = planMemory(snapshot.items, snapshot.text.trim() ? operations : [])
    if (!plan) return { status: 'invalid' } as const
    const { retired, inserted } = plan
    const next = snapshot.revision + 1
    const retire = db.prepare('UPDATE memory_items SET status = ?, retired_revision = ?, updated_at_ms = ? WHERE id = ?')
    for (const [id, successor] of retired) retire.run(successor ? 'superseded' : 'forgotten', next, now, id)
    const insert = db.prepare(`
      INSERT INTO memory_items (id, category, fact_key, content, status, source_user_message_id, created_revision, created_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?)
    `)
    for (const { id, category, factKey, content } of inserted) insert.run(id, category, factKey, content, snapshot.source, next, now, now)
    const link = db.prepare('UPDATE memory_items SET superseded_by_id = ? WHERE id = ?')
    for (const [id, successor] of retired) if (successor) link.run(successor, id)
    db.prepare('UPDATE memory_distillation SET processed = 1 WHERE id = ?').run(snapshot.id)
    if (!retired.size && !inserted.length) return { status: 'processed' } as const
    saveState(db, 'memory_revision', String(next))
    return { status: 'processed', memory: readMemory(db) } as const
  })
}
