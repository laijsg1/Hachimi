import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { memoryKeySchema, memoryStateSchema } from '@hachimi/protocol'
import type { MemoryCategory, MemoryDoc, MemoryItem, MemoryKey } from '@hachimi/protocol'
import { transaction } from './database.ts'
import { readState, saveState } from './runtime-state.ts'

const maxActiveItems = 120
const maxItemLength = 500
const legacyEscape = '\uFEFF'
const legacyCategory = { soul: 'response_style', user: 'user_profile', memory: 'ongoing_fact' } as const
const docKey = { response_style: 'soul', user_profile: 'user', preference: 'user', ongoing_fact: 'memory' } as const

type Fact = Pick<MemoryItem, 'category' | 'factKey' | 'content'>
export type MemoryOperation = { type: 'remember'; fact: Fact } | { type: 'forget'; target: string; fact: Fact }

export function normalizeMemoryKey(text: string) {
  return text.normalize('NFKC').replace(/[\s.!?。！？]+$/u, '').trim().replace(/\s+/gu, ' ').toLowerCase()
}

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

function activeMemoryItems(db: DatabaseSync) {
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

function retireMemory(db: DatabaseSync, id: string, revision: number, now: number, status: 'forgotten' | 'superseded') {
  db.prepare('UPDATE memory_items SET status = ?, retired_revision = ?, updated_at_ms = ? WHERE id = ?').run(status, revision, now, id)
}

function remember(db: DatabaseSync, items: MemoryItem[], fact: Fact, source: string, revision: number, now: number) {
  const existing = items.find(({ category, factKey }) => category === fact.category && factKey === fact.factKey)
  if (existing?.content === fact.content) return false
  if (existing) retireMemory(db, existing.id, revision, now, 'superseded')
  else if (items.length >= maxActiveItems) {
    const oldest = db.prepare(`
      SELECT id FROM memory_items WHERE status = 'active' AND category = 'ongoing_fact'
      ORDER BY updated_at_ms, rowid LIMIT 1
    `).get()
    if (typeof oldest?.id !== 'string') return false
    retireMemory(db, oldest.id, revision, now, 'forgotten')
  }
  const id = randomUUID()
  db.prepare(`
    INSERT INTO memory_items (id, category, fact_key, content, status, source_user_message_id, created_revision, created_at_ms, updated_at_ms)
    VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?)
  `).run(id, fact.category, fact.factKey, fact.content, source, revision, now, now)
  if (existing) db.prepare('UPDATE memory_items SET superseded_by_id = ? WHERE id = ?').run(id, existing.id)
  return true
}

function forget(db: DatabaseSync, items: MemoryItem[], target: string, fact: Fact, revision: number, now: number) {
  const matches = new Set(items.filter(({ category, factKey, content }) =>
    factKey === target || (category === fact.category && factKey === fact.factKey) || normalizeMemoryKey(content) === target))
  for (const key of memoryKeySchema.options) {
    const legacy = items.filter(({ id, category }) => category === legacyCategory[key] && id.startsWith('legacy_'))
    if (legacy.length > 1 && normalizeMemoryKey(legacy.map(({ content }) => content).join('')) === target) {
      for (const part of legacy) matches.add(part)
    }
  }
  for (const { id } of matches) retireMemory(db, id, revision, now, 'forgotten')
  return matches.size > 0
}

export function distillNextMemory(db: DatabaseSync, extract: (text: string) => MemoryOperation | undefined, now: number) {
  return transaction(db, () => {
    const pending = db.prepare('SELECT id, source_user_message_id FROM memory_distillation WHERE processed = 0 ORDER BY id LIMIT 1').get()
    if (typeof pending?.id !== 'number' || typeof pending.source_user_message_id !== 'string') return
    const source = pending.source_user_message_id
    const row = db.prepare("SELECT text FROM messages WHERE id = ? AND role = 'user'").get(source)
    const op = typeof row?.text === 'string' ? extract(row.text) : undefined
    db.prepare('UPDATE memory_distillation SET processed = 1 WHERE id = ?').run(pending.id)
    if (!op) return {}
    const items = activeMemoryItems(db)
    const next = memoryRevision(db) + 1
    const changed = op.type === 'remember' ? remember(db, items, op.fact, source, next, now)
      : forget(db, items, op.target, op.fact, next, now)
    if (!changed) return {}
    saveState(db, 'memory_revision', String(next))
    return { memory: readMemory(db) }
  })
}
