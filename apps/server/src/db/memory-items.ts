import type { DatabaseSync } from 'node:sqlite'
import { memoryKeySchema, memoryStateSchema } from '@hachimi/protocol'
import type { MemoryDoc, MemoryItem, MemoryKey } from '@hachimi/protocol'
import { memoryV2Version } from './migration-memory-v2.ts'
import { memoryTiersSchemaAvailable } from './migration-memory-tiers.ts'
import { memoryBudgets, tieredMemoryBudgets } from '../memory-format.ts'
import type { ActiveMemoryItem, MemoryFact, MemoryTier } from '../memory-format.ts'
import { readTransaction, transaction } from './database.ts'
import { readState, saveState } from './runtime-state.ts'

const maxItemLength = 500
const legacyEscape = '\uFEFF'
const legacyCategory = { soul: 'response_style', user: 'user_profile', memory: 'ongoing_fact' } as const
const docKey = { response_style: 'soul', user_profile: 'user', preference: 'user', ongoing_fact: 'memory' } as const

type Fact = Pick<MemoryItem, 'category' | 'factKey' | 'content'>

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

export type MemoryTierFilter = readonly MemoryTier[] | { tiers?: readonly MemoryTier[] }

function resolveTiers(filter?: MemoryTierFilter): readonly MemoryTier[] {
  if (!filter) return ['core']
  if (Array.isArray(filter)) return filter
  return (filter as { tiers?: readonly MemoryTier[] }).tiers ?? ['core']
}

function tierFilterSql(db: DatabaseSync, tiers: readonly MemoryTier[]) {
  const wantCore = tiers.includes('core')
  const wantArchival = tiers.includes('archival')
  if (!wantCore && !wantArchival) return { empty: true as const, hasTiers: false, wantCore, wantArchival, clause: '' }
  const hasTiers = memoryTiersSchemaAvailable(db)
  if (!hasTiers) {
    return wantCore
      ? { empty: false as const, hasTiers: false, wantCore, wantArchival, clause: '' }
      : { empty: true as const, hasTiers: false, wantCore, wantArchival, clause: '' }
  }
  const clause = wantCore && wantArchival
    ? ''
    : wantCore
      ? "AND tier = 'core'"
      : "AND tier = 'archival'"
  return { empty: false as const, hasTiers: true, wantCore, wantArchival, clause }
}

export function memoryAt(db: DatabaseSync, revision: number, options?: MemoryTierFilter): Array<Fact & { tier?: MemoryTier }> {
  const resolved = tierFilterSql(db, resolveTiers(options))
  if (resolved.empty) return []
  if (revision < Number(readState(db, 'memory_items_start_revision'))) {
    if (!resolved.wantCore) return []
    const latest = db.prepare('SELECT content FROM memory_history WHERE key = ? AND revision <= ? ORDER BY revision DESC LIMIT 1')
    return (['memory', 'soul', 'user'] as const).flatMap((key) => {
      const content = latest.get(key, revision)?.content
      return typeof content === 'string' && content.trim()
        ? [{ ...legacyFact(key, content, 0), ...(resolved.wantArchival && { tier: 'core' as const }) }]
        : []
    })
  }
  const excludeObservationTombstones = hasMemoryV2(db) ? "AND NOT (handle IS NULL AND status = 'forgotten')" : ''
  const tierSelect = resolved.hasTiers && resolved.wantArchival ? ', tier' : ''
  const items = db.prepare(`
    SELECT category, fact_key AS factKey, content${tierSelect} FROM memory_items
    WHERE created_revision <= ? AND (retired_revision IS NULL OR retired_revision > ?)
      ${excludeObservationTombstones}
      ${resolved.clause}
    ORDER BY category, fact_key
  `).all(revision, revision) as Array<Fact & { tier?: string }>
  return items.map((item) => {
    const decoded = decodeLegacyContent({ category: item.category, factKey: item.factKey, content: item.content })
    if (!resolved.wantArchival) return decoded
    return { ...decoded, tier: item.tier === 'archival' ? 'archival' : 'core' }
  })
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

export function activeMemoryItems(db: DatabaseSync, v2 = hasMemoryV2(db)): ActiveMemoryItem[] {
  const metadata = v2 ? `handle, bucket, coalesce((
      SELECT author_kind FROM memory_events e WHERE (e.op='add' AND e.item_id=memory_items.id)
        OR e.successor_id=memory_items.id ORDER BY e.id LIMIT 1), 'migration') AS authorKind,` : ''
  const tierCol = memoryTiersSchemaAvailable(db) ? "coalesce(tier, 'core') AS tier," : "'core' AS tier,"
  const items = db.prepare(`
    SELECT id, ${metadata} ${tierCol} category, fact_key AS factKey, content, created_at_ms AS createdAtMs, updated_at_ms AS updatedAtMs
    FROM memory_items WHERE status = 'active' ORDER BY category, fact_key
  `).all() as ActiveMemoryItem[]
  return items.map(decodeLegacyContent)
}

export function readMemory(db: DatabaseSync) {
  function snapshot() {
    const revision = memoryRevision(db)
    const v2 = hasMemoryV2(db)
    const items = activeMemoryItems(db, v2)
    const wireItems = items.map(({ tier: _tier, ...item }) => item)
    const lastDream = readState(db, 'memory_dream_last_run_at_ms')
    return memoryStateSchema.parse({ revision, items: wireItems, docs: projectDocs(wireItems, revision),
      ...(v2 && { budgets: memoryBudgets(items) }), ...(lastDream != null && { lastDreamAtMs: Number(lastDream) }) })
  }
  return db.isTransaction ? snapshot() : readTransaction(db, snapshot)
}

export function readTieredMemory(db: DatabaseSync) {
  function snapshot() {
    const revision = memoryRevision(db)
    const v2 = hasMemoryV2(db)
    const items = activeMemoryItems(db, v2)
    const wireItems = items.map(({ tier: _tier, ...item }) => item)
    const lastDream = readState(db, 'memory_dream_last_run_at_ms')
    return {
      revision,
      items,
      docs: projectDocs(wireItems, revision),
      ...(v2 && { budgets: tieredMemoryBudgets(items) }),
      ...(lastDream != null && { lastDreamAtMs: Number(lastDream) }),
    }
  }
  return db.isTransaction ? snapshot() : readTransaction(db, snapshot)
}

export function recordHumanMemoryMessage(db: DatabaseSync, messageId: string) {
  db.prepare('INSERT INTO memory_distillation (source_user_message_id) VALUES (?) ON CONFLICT DO NOTHING').run(messageId)
  if (hasMemoryV2(db)) db.prepare(`INSERT OR IGNORE INTO memory_review_watermarks(session_id)
    SELECT session_id FROM messages WHERE id=?`).run(messageId)
}

export function workerMemoryPrivacyRevision(db: DatabaseSync) {
  const event = hasMemoryV2(db) ? "(SELECT max(revision) FROM memory_events WHERE op='forget')" : '0'
  const explicitPrivacy = Number(readState(db, 'memory_privacy_revision') ?? 0)
  const sweepPrivacy = Number(readState(db, 'chat_forget_sweep_privacy_revision') ?? 0)
  return Math.max(
    explicitPrivacy,
    sweepPrivacy,
    Number(db.prepare(`SELECT max(
      coalesce((SELECT max(retired_revision) FROM memory_items WHERE status='forgotten'),0),
      coalesce(${event},0)) AS revision`).get()?.revision),
  )
}

export function nextMemoryRevision(db: DatabaseSync): number {
  return Math.max(memoryRevision(db), workerMemoryPrivacyRevision(db)) + 1
}

export function bumpMemoryPrivacyRevision(db: DatabaseSync): number {
  const next = nextMemoryRevision(db)
  saveState(db, 'memory_privacy_revision', String(next))
  return next
}

export function workerMemoryAt(
  db: DatabaseSync,
  revision: number,
  afterOrOptions?: number | MemoryTierFilter,
  options?: MemoryTierFilter,
): MemoryFact[] {
  const after = typeof afterOrOptions === 'number' ? afterOrOptions : undefined
  const tiers = typeof afterOrOptions === 'number' || afterOrOptions === undefined
    ? resolveTiers(options)
    : resolveTiers(afterOrOptions)
  const resolved = tierFilterSql(db, tiers)
  if (resolved.empty) return []
  const cutover = Number(readState(db, 'memory_items_start_revision'))
  if (revision < cutover) {
    return after === undefined && workerMemoryPrivacyRevision(db) <= cutover ? memoryAt(db, revision, { tiers }) : []
  }
  const added = after === undefined ? '' : ' AND created_revision > ?'
  const handleSelect = hasMemoryV2(db) ? ',handle' : ''
  const tierSelect = resolved.hasTiers && resolved.wantArchival ? ',tier' : ''
  const rows = db.prepare(`
    WITH RECURSIVE forgotten(id) AS (
      SELECT id FROM memory_items WHERE status='forgotten'
      UNION SELECT m.id FROM memory_items m JOIN forgotten f ON m.superseded_by_id=f.id
    )
    SELECT category,fact_key AS factKey,content${handleSelect}${tierSelect} FROM memory_items
    WHERE id NOT IN (SELECT id FROM forgotten) AND created_revision<=? AND (retired_revision IS NULL OR retired_revision>?) ${added}
      ${resolved.clause}
    ORDER BY category,fact_key
  `).all(revision, revision, ...(after === undefined ? [] : [after])) as Array<MemoryFact & { tier?: string }>
  return rows.map((row) => {
    const base: MemoryFact = row.handle
      ? { category: row.category, factKey: row.factKey, content: row.content, handle: row.handle }
      : { category: row.category, factKey: row.factKey, content: row.content }
    const decoded = decodeLegacyContent(base)
    if (!resolved.wantArchival) return decoded
    return { ...decoded, tier: row.tier === 'archival' ? 'archival' : 'core' }
  })
}
