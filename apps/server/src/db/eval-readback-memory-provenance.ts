import type { DatabaseSync } from 'node:sqlite'
import type { MemoryTier } from '../memory-format.ts'
import { readTransaction } from './database.ts'
import { isTierOnlyTransition, normalizeMemoryTier } from './memory-tier-helpers.ts'

const MAX_LINEAGE_DEPTH = 16

export type EvaluationMemoryProvenanceEntry = {
  itemId: string
  handle: string | null
  category: string
  factKey: string
  tier: MemoryTier
  authorKind: string
  directSourceMessageIds: string[]
  lineageSourceMessageIds: string[]
  replacedItemIds: string[]
  hadReplacement: boolean
  tierOnlyTransition: boolean
  lineageBroken: boolean
}

export type EvaluationMemoryProvenance = Record<string, EvaluationMemoryProvenanceEntry>

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
}

function relationExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?").get(name))
}

function columnExists(db: DatabaseSync, table: string, column: string): boolean {
  if (!tableExists(db, table)) return false
  const rows = db.prepare(`PRAGMA table_info(${table})`).all()
  return rows.some((row) => row.name === column)
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const value of a) {
    if (!b.has(value)) return false
  }
  return true
}

type ProvenanceItemRow = {
  id: string
  handle: string | null
  category: string
  factKey: string
  tier: MemoryTier
  content: string | null
  status: string
  sourceUserMessageId: string | null
  supersededById: string | null
  authorKind: string
}

function readProvenanceImpl(db: DatabaseSync): EvaluationMemoryProvenance {
  const hasMemoryItems = tableExists(db, 'memory_items')
  if (!hasMemoryItems) return {}

  const hasMemoryEvents = tableExists(db, 'memory_events')
  const hasMemoryItemSources = tableExists(db, 'memory_item_sources')
  const hasForgottenSourcesView = relationExists(db, 'forgotten_memory_sources')
  const hasHandle = columnExists(db, 'memory_items', 'handle')
  const hasTier = columnExists(db, 'memory_items', 'tier')
  const hasContent = columnExists(db, 'memory_items', 'content')
  const hasSupersededBy = columnExists(db, 'memory_items', 'superseded_by_id')
  const hasSourceUserMsg = columnExists(db, 'memory_items', 'source_user_message_id')

  const canVerifyForgottenSuppression = hasForgottenSourcesView || (hasMemoryItems && hasMemoryItemSources)
  const suppressedMessageIds = new Set<string>()
  if (canVerifyForgottenSuppression) {
    if (hasForgottenSourcesView) {
      for (const row of db.prepare('SELECT message_id FROM forgotten_memory_sources').all()) {
        if (typeof row.message_id === 'string' && row.message_id) {
          suppressedMessageIds.add(row.message_id)
        }
      }
    } else if (hasMemoryItemSources) {
      for (const row of db.prepare(`
        SELECT DISTINCT s.message_id
        FROM memory_item_sources s
        JOIN memory_items i ON i.id = s.item_id
        WHERE i.status = 'forgotten'
      `).all()) {
        if (typeof row.message_id === 'string' && row.message_id) {
          suppressedMessageIds.add(row.message_id)
        }
      }
    }
    if (hasSourceUserMsg) {
      for (const row of db.prepare(`
        SELECT DISTINCT source_user_message_id AS message_id
        FROM memory_items
        WHERE status = 'forgotten' AND source_user_message_id IS NOT NULL
      `).all()) {
        if (typeof row.message_id === 'string' && row.message_id) {
          suppressedMessageIds.add(row.message_id)
        }
      }
    }
  }

  const authorSql = hasMemoryEvents
    ? `coalesce((
        SELECT e.author_kind
        FROM memory_events e
        WHERE (e.op = 'add' AND e.item_id = m.id) OR e.successor_id = m.id
        ORDER BY e.id ASC
        LIMIT 1
      ), 'migration')`
    : "'migration'"

  const rawItems = db.prepare(`
    SELECT
      m.id,
      ${hasHandle ? 'm.handle' : 'NULL'} AS handle,
      m.category,
      m.fact_key AS factKey,
      ${hasTier ? "coalesce(m.tier, 'core')" : "'core'"} AS tier,
      ${hasContent ? 'm.content' : 'NULL'} AS content,
      m.status,
      ${hasSourceUserMsg ? 'm.source_user_message_id' : 'NULL'} AS sourceUserMessageId,
      ${hasSupersededBy ? 'm.superseded_by_id' : 'NULL'} AS supersededById,
      ${authorSql} AS authorKind
    FROM memory_items m
    ORDER BY m.id ASC
  `).all() as Array<{
    id: string
    handle: string | null
    category: string
    factKey: string
    tier: string
    content: string | null
    status: string
    sourceUserMessageId: string | null
    supersededById: string | null
    authorKind: string
  }>

  const itemsById = new Map<string, ProvenanceItemRow>()
  const supersededPreds = new Map<string, Set<string>>()
  const rawSourcesByItem = new Map<string, string[]>()

  const pushRawSource = (itemId: string, msgId: string) => {
    const list = rawSourcesByItem.get(itemId) ?? []
    if (!list.includes(msgId)) list.push(msgId)
    rawSourcesByItem.set(itemId, list)
  }

  for (const row of rawItems) {
    const category = String(row.category)
    const item: ProvenanceItemRow = {
      id: String(row.id),
      handle: typeof row.handle === 'string' ? row.handle : null,
      category,
      factKey: String(row.factKey),
      tier: hasTier ? normalizeMemoryTier(row.tier, category) : 'core',
      content: typeof row.content === 'string' ? row.content : null,
      status: String(row.status),
      sourceUserMessageId: typeof row.sourceUserMessageId === 'string' ? row.sourceUserMessageId : null,
      supersededById: typeof row.supersededById === 'string' ? row.supersededById : null,
      authorKind: String(row.authorKind),
    }
    itemsById.set(item.id, item)
    if (item.sourceUserMessageId) pushRawSource(item.id, item.sourceUserMessageId)
    if (item.supersededById) {
      const set = supersededPreds.get(item.supersededById) ?? new Set<string>()
      set.add(item.id)
      supersededPreds.set(item.supersededById, set)
    }
  }

  if (hasMemoryItemSources) {
    for (const row of db.prepare('SELECT item_id, message_id FROM memory_item_sources ORDER BY item_id ASC, message_id ASC').all()) {
      if (typeof row.item_id === 'string' && typeof row.message_id === 'string' && row.message_id) {
        pushRawSource(row.item_id, row.message_id)
      }
    }
  }

  const replaceEdgePreds = new Map<string, Set<string>>()
  if (hasMemoryEvents) {
    for (const row of db.prepare("SELECT item_id, successor_id FROM memory_events WHERE op = 'replace' AND successor_id IS NOT NULL ORDER BY id ASC").all()) {
      if (typeof row.item_id === 'string' && typeof row.successor_id === 'string') {
        const set = replaceEdgePreds.get(row.successor_id) ?? new Set<string>()
        set.add(row.item_id)
        replaceEdgePreds.set(row.successor_id, set)
      }
    }
  }

  const filteredSources = (itemId: string): string[] => {
    if (!canVerifyForgottenSuppression) return []
    const raw = rawSourcesByItem.get(itemId)
    if (!raw || raw.length === 0) return []
    return raw.filter((msgId) => !suppressedMessageIds.has(msgId))
  }

  const emptySet = new Set<string>()
  const provenance: EvaluationMemoryProvenance = {}

  for (const item of itemsById.values()) {
    if (item.status !== 'active') continue

    const directSourceMessageIds = filteredSources(item.id)
    const rootSetA = supersededPreds.get(item.id) ?? emptySet
    const rootSetB = replaceEdgePreds.get(item.id) ?? emptySet
    const hadReplacement = rootSetA.size > 0 || rootSetB.size > 0

    const visited = new Set<string>([item.id])
    const queue: Array<{ nodeId: string; depth: number }> = [{ nodeId: item.id, depth: 0 }]
    const replacedIds: string[] = []
    const lineageSources = new Set<string>()
    let lineageBroken = false

    while (queue.length > 0 && !lineageBroken) {
      const { nodeId, depth } = queue.shift()!
      const setA = supersededPreds.get(nodeId) ?? emptySet
      const setB = replaceEdgePreds.get(nodeId) ?? emptySet

      if (!setsEqual(setA, setB)) {
        lineageBroken = true
        break
      }
      if (setA.size === 0) continue
      if (depth >= MAX_LINEAGE_DEPTH) {
        lineageBroken = true
        break
      }

      for (const predId of setA) {
        if (visited.has(predId)) {
          lineageBroken = true
          break
        }
        const predRow = itemsById.get(predId)
        if (!predRow || predRow.status !== 'superseded') {
          lineageBroken = true
          break
        }
        visited.add(predId)
        replacedIds.push(predId)
        for (const msgId of filteredSources(predId)) {
          lineageSources.add(msgId)
        }
        queue.push({ nodeId: predId, depth: depth + 1 })
      }
    }

    const directPred = !lineageBroken && rootSetA.size === 1 ? itemsById.get([...rootSetA][0]!) : undefined
    const bucketFor = (category: string) => (category === 'ongoing_fact' ? 'memory' : 'user')
    const tierOnlyTransition = Boolean(
      directPred
      && item.content !== null
      && directPred.content !== null
      && isTierOnlyTransition(
        { category: directPred.category, bucket: bucketFor(directPred.category), content: directPred.content, tier: directPred.tier },
        { category: item.category, bucket: bucketFor(item.category), content: item.content, tier: item.tier },
      ),
    )

    provenance[item.id] = {
      itemId: item.id,
      handle: item.handle,
      category: item.category,
      factKey: item.factKey,
      tier: item.tier,
      authorKind: item.authorKind,
      directSourceMessageIds,
      lineageSourceMessageIds: lineageBroken ? [] : [...lineageSources],
      replacedItemIds: lineageBroken ? [] : replacedIds,
      hadReplacement,
      tierOnlyTransition,
      lineageBroken,
    }
  }

  return provenance
}

export function readEvaluationMemoryProvenance(db: DatabaseSync): EvaluationMemoryProvenance {
  return db.isTransaction ? readProvenanceImpl(db) : readTransaction(db, () => readProvenanceImpl(db))
}
