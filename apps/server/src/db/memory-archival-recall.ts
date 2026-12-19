import type { DatabaseSync } from 'node:sqlite'
import { isEffectiveRedactedGuardText } from '../memory-pipeline-telemetry.ts'
import { archivalMemoryMaxItems } from './memory-tier-helpers.ts'
import { memoryTiersSchemaAvailable } from './migration-memory-tiers.ts'
import { readState } from './runtime-state.ts'

export type ArchivalRecallHit = {
  id: string
  handle: string
  factKey: string
  content: string
  category: string
  bucket: string
  score: number
  pointerEligible: boolean
}

export type RecallArchivalParams = {
  revision: number
  query: string
  redact: (text: string) => string
  limit?: number
  maxBytes?: number
}

type ArchivalRow = {
  id: string
  handle: string | null
  factKey: string
  content: string
  category: string
  bucket: string
  updatedAtMs: number
}

type QueryFeatures = {
  exactQuery: string
  latinTokens: string[]
  cjkSpans: string[]
  cjkBigrams: string[]
}

const redactedPlaceholder = '[已隐藏]'
const pointerFactKeyMaxBytes = 160

/** Shared UTF-8 byte-based pointer eligibility check for memory `factKey` values. */
export function isPointerFactKeyEligible(rawFactKey: string, redactedFactKey: string): boolean {
  return redactedFactKey.length > 0
    && redactedFactKey === rawFactKey
    && Buffer.byteLength(redactedFactKey, 'utf8') <= pointerFactKeyMaxBytes
    && !redactedFactKey.includes(redactedPlaceholder)
}

function normalizeForMatch(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function extractQueryFeatures(rawQuery: string): QueryFeatures {
  const exactQuery = normalizeForMatch(rawQuery).replaceAll(redactedPlaceholder, ' ').replace(/\s+/gu, ' ').trim()
  const cjkSpans = [...new Set(exactQuery.match(/\p{Script=Han}{2,}/gu) ?? [])]
  const rawLatin = [...new Set(exactQuery.match(/[a-z0-9][a-z0-9._/-]*/gu) ?? [])]
  const longLatin = rawLatin.filter((token) => token.length >= 2)
  const latinTokens = longLatin.length > 0 || cjkSpans.length > 0 ? longLatin : rawLatin
  const bigramSet = new Set<string>()
  for (const span of cjkSpans) {
    const chars = Array.from(span)
    for (let i = 0; i + 1 < chars.length; i++) {
      bigramSet.add(chars[i]! + chars[i + 1]!)
    }
  }
  return {
    exactQuery,
    latinTokens,
    cjkSpans,
    cjkBigrams: [...bigramSet],
  }
}

function scoreCandidate(haystack: string, features: QueryFeatures): number {
  let latinHits = 0
  let latinScore = 0
  for (const token of features.latinTokens) {
    if (!haystack.includes(token)) continue
    latinHits += 1
    latinScore += 3.0
    const boundaryRe = new RegExp(`(?:^|[^a-z0-9._/-])${escapeRegExp(token)}(?:$|[^a-z0-9._/-])`, 'u')
    if (boundaryRe.test(haystack)) {
      latinScore += 1.0
    }
  }

  let spanHits = 0
  for (const span of features.cjkSpans) {
    if (haystack.includes(span)) spanHits += 1
  }

  let bigramHits = 0
  for (const bigram of features.cjkBigrams) {
    if (haystack.includes(bigram)) bigramHits += 1
  }

  const exactHit = features.exactQuery.length >= 2 && haystack.includes(features.exactQuery)
  const qualifies = exactHit
    || latinHits >= 1
    || spanHits >= 1
    || (features.cjkBigrams.length === 1 && bigramHits === 1)
    || bigramHits >= 2

  if (!qualifies) return 0

  const bigramScore = features.cjkBigrams.length > 0 && bigramHits > 0
    ? bigramHits * 1.5 + (2.0 * bigramHits) / features.cjkBigrams.length
    : 0

  return latinScore
    + spanHits * 4.0
    + bigramScore
    + (exactHit ? 5.0 : 0)
}

function decodeLegacyFactContent(factKey: string, content: string): string {
  return factKey.startsWith('legacy_') && content.startsWith('\uFEFF') ? content.slice(1) : content
}

/**
 * Recalls bounded (`LIMIT 64`) archival memories visible at `params.revision` with recursive
 * forgotten-lineage exclusion, pre-scoring redaction (GPT P0-4), bilingual English + CJK scoring,
 * and strict pointer eligibility checks.
 */
export function recallArchivalMemories(db: DatabaseSync, params: RecallArchivalParams): ArchivalRecallHit[] {
  if (typeof params.revision !== 'number' || !Number.isSafeInteger(params.revision) || params.revision < 0) {
    return []
  }
  if (!memoryTiersSchemaAvailable(db)) {
    return []
  }
  const cutover = Number(readState(db, 'memory_items_start_revision') ?? 0)
  if (params.revision < cutover) {
    return []
  }
  const trimmedQuery = params.query.trim()
  if (!trimmedQuery) {
    return []
  }
  const limit = params.limit === undefined ? 4 : Math.min(archivalMemoryMaxItems, Math.floor(params.limit))
  if (!Number.isFinite(limit) || limit <= 0) {
    return []
  }
  const maxBytes = params.maxBytes === undefined ? Infinity : Math.floor(params.maxBytes)
  if (Number.isNaN(maxBytes) || maxBytes <= 0) {
    return []
  }

  const features = extractQueryFeatures(trimmedQuery)
  if (features.exactQuery.length < 2 && features.latinTokens.length === 0 && features.cjkBigrams.length === 0) {
    return []
  }

  const rows = db.prepare(`
    WITH RECURSIVE forgotten(id) AS (
      SELECT id FROM memory_items WHERE status = 'forgotten'
      UNION
      SELECT m.id FROM memory_items m JOIN forgotten f ON m.superseded_by_id = f.id
    )
    SELECT id, handle, fact_key AS factKey, content, category, bucket, updated_at_ms AS updatedAtMs
    FROM memory_items
    WHERE tier = 'archival'
      AND id NOT IN (SELECT id FROM forgotten)
      AND created_revision <= ?
      AND (retired_revision IS NULL OR retired_revision > ?)
      AND status <> 'forgotten'
      AND NOT (handle IS NULL AND status = 'forgotten')
    ORDER BY updated_at_ms DESC, id ASC
    LIMIT ${archivalMemoryMaxItems}
  `).all(params.revision, params.revision) as ArchivalRow[]

  const scored: Array<ArchivalRecallHit & { updatedAtMs: number }> = []
  for (const row of rows) {
    const rawContent = decodeLegacyFactContent(row.factKey, row.content)
    const redactedContent = params.redact(rawContent).trim()
    if (!redactedContent || redactedContent === '[forgotten]' || !isEffectiveRedactedGuardText(redactedContent)) {
      continue
    }
    const redactedFactKey = params.redact(row.factKey)
    const pointerEligible = isPointerFactKeyEligible(row.factKey, redactedFactKey)

    const searchableKey = normalizeForMatch(redactedFactKey).replaceAll(redactedPlaceholder, ' ')
    const searchableContent = normalizeForMatch(redactedContent).replaceAll(redactedPlaceholder, ' ')
    const haystack = `${searchableKey}\n${searchableContent}`.trim()
    const score = scoreCandidate(haystack, features)
    if (score <= 0) continue

    scored.push({
      id: row.id,
      handle: typeof row.handle === 'string' ? row.handle : '',
      factKey: redactedFactKey,
      content: redactedContent,
      category: row.category,
      bucket: row.bucket,
      score,
      pointerEligible,
      updatedAtMs: Number(row.updatedAtMs),
    })
  }

  scored.sort((a, b) => b.score - a.score || b.updatedAtMs - a.updatedAtMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  const results: ArchivalRecallHit[] = []
  let usedBytes = 0
  for (const entry of scored) {
    if (results.length >= limit) break
    const hitBytes = Buffer.byteLength(entry.content, 'utf8')
    if (usedBytes + hitBytes > maxBytes) continue
    usedBytes += hitBytes
    const { updatedAtMs: _updatedAtMs, ...hit } = entry
    results.push(hit)
  }
  return results
}
