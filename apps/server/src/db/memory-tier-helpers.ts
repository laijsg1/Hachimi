import type { DatabaseSync } from 'node:sqlite'
import type { MemoryCategory, MemoryItem } from '@hachimi/protocol'
import {
  archivalMemoryLimits,
  tieredMemoryBudgets,
} from '../memory-format.ts'
import type {
  MemoryBucket,
  MemoryFact,
  MemoryTier,
  TieredMemoryBudgets,
} from '../memory-format.ts'
import type { AttemptTelemetryBuffer } from '../memory-pipeline-telemetry.ts'
import { isMessageForgottenOrSuppressedSql } from './context-suppression.ts'
import {
  applyObservationCommitOps,
  formatDeferredBudgetScopeNote,
  upsertChatRadarLinkedObservation,
  type GuardIdentityMatcher,
} from './memory-observations.ts'
import { memoryObservationsSchemaAvailable } from './migration-memory-observations.ts'
import { readState, saveState } from './runtime-state.ts'

export type { MemoryTier } from '../memory-format.ts'

export const archivalMemoryMaxBytes = archivalMemoryLimits.maxBytes
export const archivalMemoryMaxItems = archivalMemoryLimits.maxItems
export const coreMemoryPressureRatio = 0.85
export const memoryPressureReliefKey = 'memory_pressure_relief_needed'

export type TierTransitionCandidate = {
  category: string
  bucket: string
  content: string
  tier: MemoryTier
}

export type ResolveEditTierParams = {
  op: 'add' | 'replace'
  bucket: MemoryBucket
  requestedTier?: MemoryTier
  parentTiers: readonly MemoryTier[]
  authorKind: NonNullable<MemoryItem['authorKind']>
  allowArchivalDemotion?: boolean
}

export type ResolveEditTierResult =
  | { ok: true; tier: MemoryTier }
  | { ok: false; reason: 'archival_not_allowed_for_user_bucket' | 'archival_not_allowed_on_add' | 'archival_demotion_not_allowed' }

export type PostTxTierBudgetCheckParams = {
  currentRows: readonly MemoryFact[]
  remaining: readonly MemoryFact[]
  candidate: MemoryFact
  bucket: MemoryBucket
  resolvedTier: MemoryTier
  shrinkOnly?: boolean
}

export type PostTxTierBudgetCheckResult = {
  ok: boolean
  reason?: 'shrink_blocked' | 'core_budget_exceeded' | 'archival_bytes_exceeded' | 'archival_items_exceeded'
  before: TieredMemoryBudgets
  after: TieredMemoryBudgets
}

export type CoreMemoryPressureStatus = {
  pressured: boolean
  usedBytes: number
  limitBytes: number
  thresholdBytes: number
  ratio: number
}

export type DeferredBudgetAddCandidate = {
  operationId: string
  candidateId?: string
  origin: 'review' | 'dream' | 'chat_radar'
  category: MemoryCategory
  bucket: MemoryBucket
  content: string
  scopeNote?: string | null
  sourceMessageIds: readonly string[]
  rawSourceMessageIds?: readonly string[]
  priorLinkedObservationId?: string | null
  episodeKeys?: readonly string[]
}

/** Normalizes a tier value, allowing `'archival'` exclusively for `ongoing_fact`. */
export function normalizeMemoryTier(tier: unknown, category: string): MemoryTier {
  return tier === 'archival' && category === 'ongoing_fact' ? 'archival' : 'core'
}

/** Returns true strictly for 1-to-1 tier-only transitions preserving category, bucket, and normalized content. */
export function isTierOnlyTransition(prev: TierTransitionCandidate, next: TierTransitionCandidate): boolean {
  return prev.category === next.category
    && prev.bucket === next.bucket
    && prev.tier !== next.tier
    && prev.content.normalize('NFKC').trim() === next.content.normalize('NFKC').trim()
}

/** Computes Core `memory` bucket pressure against the shared `>= 85%` threshold. */
export function coreMemoryPressure(items: readonly MemoryFact[]): CoreMemoryPressureStatus {
  const { memory } = tieredMemoryBudgets(items)
  const thresholdBytes = memory.limitBytes * coreMemoryPressureRatio
  return {
    pressured: memory.usedBytes >= thresholdBytes,
    usedBytes: memory.usedBytes,
    limitBytes: memory.limitBytes,
    thresholdBytes,
    ratio: memory.limitBytes > 0 ? memory.usedBytes / memory.limitBytes : 0,
  }
}

/** Resolves the target tier for an `add` or `replace` memory edit under Decision 5B and Opus P2-1. */
export function resolveEditTier(params: ResolveEditTierParams): ResolveEditTierResult {
  if (params.bucket === 'user') {
    return params.requestedTier === 'archival'
      ? { ok: false, reason: 'archival_not_allowed_for_user_bucket' }
      : { ok: true, tier: 'core' }
  }
  if (params.op === 'add') {
    return params.requestedTier === 'archival'
      ? { ok: false, reason: 'archival_not_allowed_on_add' }
      : { ok: true, tier: 'core' }
  }
  const allParentsArchival = params.parentTiers.length > 0 && params.parentTiers.every((tier) => tier === 'archival')
  if (allParentsArchival) {
    return { ok: true, tier: params.requestedTier === 'core' ? 'core' : 'archival' }
  }
  if (params.requestedTier === 'archival') {
    return params.authorKind === 'dream' && params.allowArchivalDemotion === true
      ? { ok: true, tier: 'archival' }
      : { ok: false, reason: 'archival_demotion_not_allowed' }
  }
  return { ok: true, tier: 'core' }
}

/** Computes independent Core (`user`, `memory`) and Archival (`<= 16384 B`, `<= 64` items) budgets. */
export function computePerTierBudgets(items: readonly MemoryFact[]): TieredMemoryBudgets {
  return tieredMemoryBudgets(items)
}

/** Enforces independent post-tx Core `user`, Core `memory`, and Archival byte/item budgets. */
export function checkPostTxTierBudgets(params: PostTxTierBudgetCheckParams): PostTxTierBudgetCheckResult {
  const before = tieredMemoryBudgets(params.currentRows)
  const after = tieredMemoryBudgets([...params.remaining, { ...params.candidate, tier: params.resolvedTier }])

  if (params.shrinkOnly) {
    const shrunk = params.resolvedTier === 'core' && after[params.bucket].usedBytes < before[params.bucket].usedBytes
    return shrunk
      ? { ok: true, before, after }
      : { ok: false, reason: 'shrink_blocked', before, after }
  }

  if (params.resolvedTier === 'core') {
    const prev = before[params.bucket]
    const next = after[params.bucket]
    if (next.usedBytes > prev.usedBytes && next.usedBytes > next.limitBytes) {
      return { ok: false, reason: 'core_budget_exceeded', before, after }
    }
    return { ok: true, before, after }
  }

  if (after.archival.usedBytes > before.archival.usedBytes && after.archival.usedBytes > after.archival.limitBytes) {
    return { ok: false, reason: 'archival_bytes_exceeded', before, after }
  }
  if (after.archival.usedItems > before.archival.usedItems && after.archival.usedItems > after.archival.limitItems) {
    return { ok: false, reason: 'archival_items_exceeded', before, after }
  }
  return { ok: true, before, after }
}

/** Collects clean user message source IDs from superseded parents, excluding forgotten or suppressed IDs. */
export function collectCleanInheritedParentSources(
  db: DatabaseSync,
  parentIds: readonly string[],
  sameBatchForgottenMessageIds?: ReadonlySet<string>,
): string[] {
  const uniqueParents = [...new Set(parentIds.map((id) => id.trim()).filter(Boolean))]
  if (!uniqueParents.length) return []
  const predicate = isMessageForgottenOrSuppressedSql(db, 'src.message_id')
  if (predicate === '1 = 1') return []
  const json = JSON.stringify(uniqueParents)
  const rows = db.prepare(`
    WITH parent_sources(message_id) AS (
      SELECT mis.message_id
      FROM memory_item_sources mis
      WHERE mis.item_id IN (SELECT value FROM json_each(?))
      UNION
      SELECT mi.source_user_message_id
      FROM memory_items mi
      WHERE mi.id IN (SELECT value FROM json_each(?))
        AND mi.source_user_message_id IS NOT NULL
    )
    SELECT src.message_id
    FROM parent_sources src
    JOIN messages m ON m.id = src.message_id AND m.role = 'user'
    WHERE NOT (${predicate})
    ORDER BY m.created_at_ms ASC, src.message_id ASC
  `).all(json, json) as Array<{ message_id: string }>
  return rows
    .map((row) => String(row.message_id))
    .filter((id) => !sameBatchForgottenMessageIds?.has(id))
}

export function markMemoryPressureReliefNeeded(db: DatabaseSync): void {
  saveState(db, memoryPressureReliefKey, '1')
}

export function clearMemoryPressureReliefNeeded(db: DatabaseSync): void {
  db.prepare('DELETE FROM kv_state WHERE key = ?').run(memoryPressureReliefKey)
}

export function isMemoryPressureReliefNeeded(db: DatabaseSync): boolean {
  return readState(db, memoryPressureReliefKey) === '1'
}

/** Preserves budget-blocked `add` edits as deferred provisional observations and flags Core pressure relief. */
export function preserveBudgetBlockedAddsInTx(
  db: DatabaseSync,
  params: {
    candidates: readonly DeferredBudgetAddCandidate[]
    forgetRevision: number
    now: number
    redact: (text: string) => string
    sameBatchForgottenMessageIds?: ReadonlySet<string>
    sameBatchForgetDigests?: ReadonlySet<string>
    sameBatchGuardTexts?: readonly string[]
    matchesGuardIdentity?: GuardIdentityMatcher
    deferRadarEviction?: boolean
    semanticTimeZone?: string
    telemetry?: AttemptTelemetryBuffer
  },
): { preservedCount: number; linkedObservationIdsByOpId: Map<string, string>; touchedRadarObservationIds: Set<string> } {
  const linkedObservationIdsByOpId = new Map<string, string>()
  const touchedRadarObservationIds = new Set<string>()
  if (!params.candidates.length) {
    return { preservedCount: 0, linkedObservationIdsByOpId, touchedRadarObservationIds }
  }
  markMemoryPressureReliefNeeded(db)
  if (!memoryObservationsSchemaAvailable(db)) {
    return { preservedCount: 0, linkedObservationIdsByOpId, touchedRadarObservationIds }
  }

  let preservedCount = 0
  const reviewOps = params.candidates.filter((c) => c.origin !== 'chat_radar')
  if (reviewOps.length > 0) {
    const res = applyObservationCommitOps(db, {
      ops: reviewOps.map((c) => ({
        op: 'propose' as const,
        opId: c.operationId,
        origin: c.origin === 'dream' ? 'dream' as const : 'review' as const,
        kind: c.category,
        bucket: c.bucket,
        draftFact: c.content,
        scopeNote: formatDeferredBudgetScopeNote(c.scopeNote),
        sourceMessageIds: [...c.sourceMessageIds],
        rawSourceMessageIds: [...(c.rawSourceMessageIds ?? c.sourceMessageIds)],
      })),
      dispositions: [],
      visibleObservationIds: new Set(),
      snapshotForgetRevision: params.forgetRevision,
      sameBatchForgottenMessageIds: params.sameBatchForgottenMessageIds ?? new Set(),
      sameBatchForgetDigests: params.sameBatchForgetDigests ?? new Set(),
      sameBatchGuardTexts: params.sameBatchGuardTexts,
      matchesGuardIdentity: params.matchesGuardIdentity,
      now: params.now,
      redact: params.redact,
      semanticTimeZone: params.semanticTimeZone,
      telemetry: params.telemetry,
    })
    preservedCount += res.proposed + res.corroborated
  }

  const linkedObsByCandId = new Map<string, string | null>()
  for (const cand of params.candidates) {
    if (cand.origin !== 'chat_radar' || cand.category !== 'ongoing_fact' || cand.bucket !== 'memory') continue
    const priorLinkedObsId = cand.candidateId && linkedObsByCandId.has(cand.candidateId)
      ? linkedObsByCandId.get(cand.candidateId)!
      : (cand.priorLinkedObservationId ?? null)
    const obsId = upsertChatRadarLinkedObservation(db, {
      priorLinkedObservationId: priorLinkedObsId,
      pending: {
        kind: 'ongoing_fact',
        bucket: 'memory',
        draftFact: cand.content,
        scopeNote: formatDeferredBudgetScopeNote(cand.scopeNote),
      },
      evidenceMessageIds: cand.sourceMessageIds,
      rawEvidenceMessageIds: cand.rawSourceMessageIds ?? cand.sourceMessageIds,
      episodeKeys: cand.episodeKeys ?? [],
      forgetRevision: params.forgetRevision,
      now: params.now,
      redact: params.redact,
      sameBatchForgottenMessageIds: params.sameBatchForgottenMessageIds,
      sameBatchForgetDigests: params.sameBatchForgetDigests,
      sameBatchGuardTexts: params.sameBatchGuardTexts,
      matchesGuardIdentity: params.matchesGuardIdentity,
      deferEviction: params.deferRadarEviction,
      semanticTimeZone: params.semanticTimeZone,
      telemetry: params.telemetry,
    })
    if (obsId) {
      touchedRadarObservationIds.add(obsId)
      if (cand.candidateId) linkedObsByCandId.set(cand.candidateId, obsId)
      linkedObservationIdsByOpId.set(cand.operationId, obsId)
      if (obsId !== priorLinkedObsId) {
        preservedCount++
      }
    }
  }

  return { preservedCount, linkedObservationIdsByOpId, touchedRadarObservationIds }
}
