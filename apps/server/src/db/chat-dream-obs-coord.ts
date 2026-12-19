import type { DatabaseSync } from 'node:sqlite'
import type { MemoryBucket } from '../memory-format.ts'
import type { AttemptTelemetryBuffer } from '../memory-pipeline-telemetry.ts'
import { isCandidateTopicKeySuppressed } from './ambient-watch-chat.ts'
import { hasForgetSuppression, parseStringArray, type ChatInterestCandidateRecord } from './chat-dream-corpus.ts'
import { exactGuardIdentityMatches } from './chat-dream-forget.ts'
import {
  hasContaminatedRadarEvidence,
  hasForgottenWatchId,
  isCandidateForgetOrSuppressBlocked,
  resolveEvidenceEpisodeMap,
  type ExpectedLinkedObservationSnapshot,
  type ResolvedChatWatchPlan,
} from './chat-dream-lifecycle-helpers.ts'
import {
  activeGuardsForDigest,
  buildForgottenGuardText,
  hasLegacyForgottenDigest,
  memoryContentDigest,
} from './memory-forget-chain.ts'
import {
  hasContaminatedObservationSource,
  readLockedForgetRevisionFromKv,
  stripDeferredBudgetMarker,
  type PendingRadarObservationInput,
} from './memory-observations.ts'
import {
  markMemoryPressureReliefNeeded,
  preserveBudgetBlockedAddsInTx,
  type DeferredBudgetAddCandidate,
} from './memory-tier-helpers.ts'
import type { MemoryEdit, MemoryWriteDisposition } from './memory-write.ts'
import { memoryObservationsSchemaAvailable } from './migration-memory-observations.ts'

export type PostForgetCheckEntry = {
  opId: string
  candidateId: string
  targetTopicKey: string
  rawEvidenceIds: string[]
  fullBatchIds: string[]
  effectiveMemoryEdit?: MemoryEdit
  item: {
    topicKey: string
    title: string
    anchor: string
    entityKind: string | null
    entityId: string | null
    publicSearchQuery: string | null
    watchPlan?: ResolvedChatWatchPlan
    pendingObservation?: PendingRadarObservationInput
  }
}

function textHitsBatchOrDbForgetGuard(
  db: DatabaseSync,
  rawText: string | null | undefined,
  sameBatchGuardTexts: readonly string[],
  sameBatchForgetDigests: ReadonlySet<string>,
  redact: (text: string) => string,
): boolean {
  if (typeof rawText !== 'string' || !rawText.trim()) return false
  const parts = rawText.includes('\n')
    ? [rawText, ...rawText.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean)]
    : [rawText]
  for (const part of parts) {
    if (sameBatchGuardTexts.length > 0 && exactGuardIdentityMatches(part, sameBatchGuardTexts)) return true
    if (hasForgetSuppression(db, part)) return true
    const red = redact(part).trim()
    const guard = buildForgottenGuardText(part, redact)
    for (const variant of [part, red, guard]) {
      if (!variant) continue
      const digest = memoryContentDigest(variant)
      if (
        sameBatchForgetDigests.has(digest)
        || activeGuardsForDigest(db, digest).length > 0
        || hasLegacyForgottenDigest(db, digest)
      ) {
        return true
      }
    }
  }
  return false
}

/** Identifies Radar candidates suppressed or guard-contaminated by same-batch forget cascades inside `beforeNonForgetEdits`. */
export function findPostForgetSuppressedCandidatesInTx(
  db: DatabaseSync,
  params: {
    entries: readonly PostForgetCheckEntry[]
    sameBatchForgottenMessageIds: ReadonlySet<string>
    sameBatchForgetDigests: ReadonlySet<string>
    sameBatchGuardTexts: readonly string[]
    redact: (text: string) => string
  },
): { suppressedCandidateIds: Set<string>; suppressedOpIds: Set<string> } {
  const suppressedCandidateIds = new Set<string>()
  const suppressedOpIds = new Set<string>()
  if (params.entries.length === 0) return { suppressedCandidateIds, suppressedOpIds }
  const selectCandStatus = db.prepare('SELECT status FROM chat_interest_candidates WHERE id = ?')

  const hitsGuard = (text: string | null | undefined) => textHitsBatchOrDbForgetGuard(
    db, text, params.sameBatchGuardTexts, params.sameBatchForgetDigests, params.redact,
  )

  for (const entry of params.entries) {
    const dbCand = selectCandStatus.get(entry.candidateId) as { status?: string } | undefined
    const { item, effectiveMemoryEdit: edit } = entry
    const wp = item.watchPlan
    const pending = item.pendingObservation

    const itemFieldBlocked = isCandidateForgetOrSuppressBlocked(db, {
      existingStatus: dbCand?.status,
      title: item.title,
      entityKind: item.entityKind,
      entityId: item.entityId,
      publicSearchQuery: item.publicSearchQuery,
    })
    const watchFieldBlocked = wp
      ? isCandidateForgetOrSuppressBlocked(db, {
          existingStatus: dbCand?.status,
          title: wp.title,
          entityKind: wp.entityKind,
          entityId: wp.entityId,
          publicSearchQuery: wp.publicSearchQuery,
        })
      : false

    const tainted = dbCand?.status === 'suppressed'
      || entry.rawEvidenceIds.some((id) => params.sameBatchForgottenMessageIds.has(id))
      || entry.fullBatchIds.some((id) => params.sameBatchForgottenMessageIds.has(id))
      || hasContaminatedRadarEvidence(db, entry.rawEvidenceIds)
      || isCandidateTopicKeySuppressed(db, entry.targetTopicKey)
      || isCandidateTopicKeySuppressed(db, item.topicKey)
      || hasForgetSuppression(db, item.topicKey)
      || hasForgottenWatchId(db, [wp?.mergeIntoWatchId, wp?.linkToWatchId])
      || itemFieldBlocked
      || watchFieldBlocked
      || hitsGuard(item.topicKey)
      || hitsGuard(entry.targetTopicKey)
      || hitsGuard(item.title)
      || hitsGuard(item.anchor)
      || hitsGuard(item.entityId)
      || hitsGuard(item.publicSearchQuery)
      || (wp ? (
        hitsGuard(wp.title)
        || hitsGuard(wp.userContextAnchor)
        || hitsGuard(wp.entityId)
        || hitsGuard(wp.publicSearchQuery)
        || hitsGuard(wp.resolvedPublicQuery)
        || hitsGuard(wp.linkReason)
      ) : false)
      || (edit && 'content' in edit && hitsGuard(edit.content))
      || (edit && (edit.op === 'add' || edit.op === 'replace') && hitsGuard(edit.factKey))
      || (pending && (hitsGuard(pending.draftFact) || hitsGuard(stripDeferredBudgetMarker(pending.scopeNote))))
    if (tainted) {
      suppressedCandidateIds.add(entry.candidateId)
    }
  }

  for (const entry of params.entries) {
    if (suppressedCandidateIds.has(entry.candidateId) && entry.effectiveMemoryEdit) {
      suppressedOpIds.add(entry.opId)
    }
  }
  return { suppressedCandidateIds, suppressedOpIds }
}

/** Collects winning promotion `opId` per candidate ID and memory bucket, repairing exact-content duplicate sources when safe. */
export function collectSucceededPromotionBuckets(
  db: DatabaseSync,
  entries: ReadonlyArray<{
    opId: string
    candidateId: string
    priorLinkedObservationId: string | null
    rawEvidenceIds: readonly string[]
    fullBatchIds: readonly string[]
    ownValidIds?: readonly string[]
    ownRawEvidenceIds?: readonly string[]
    effectiveMemoryEdit?: MemoryEdit
  }>,
  dispositionByOpId: ReadonlyMap<string, MemoryWriteDisposition>,
  failedPromotionOpIds: ReadonlySet<string>,
  sameBatchForgottenMessageIds?: ReadonlySet<string>,
  verifiedSourcesByOpId?: ReadonlyMap<string, { sourceMessageIds: string[]; rawSourceMessageIds: string[] }>,
  trustedBatchSourcesByCandId?: ReadonlyMap<string, TrustedCandidateSources>,
): Map<string, Map<MemoryBucket, string>> {
  const succeeded = new Map<string, Map<MemoryBucket, string>>()
  for (const entry of entries) {
    if (!entry.effectiveMemoryEdit || failedPromotionOpIds.has(entry.opId)) continue
    const disp = dispositionByOpId.get(entry.opId)
    const editBucket = entry.effectiveMemoryEdit.bucket
    let promoted = Boolean(disp && (disp.status === 'applied' || disp.status === 'reinforced'))
    if (
      !promoted && disp?.status === 'duplicate' && disp.duplicateKind === 'exact_content'
      && disp.resultingBucket === editBucket && disp.itemId
    ) {
      const activeItem = db.prepare("SELECT id FROM memory_items WHERE id = ? AND status = 'active'").get(disp.itemId)
      const vs = verifiedSourcesByOpId?.get(entry.opId)
      const trusted = trustedBatchSourcesByCandId?.get(entry.candidateId)
      const useIds = vs?.sourceMessageIds ?? trusted?.validIds ?? entry.ownValidIds ?? entry.fullBatchIds
      const useRawIds = vs?.rawSourceMessageIds ?? trusted?.rawIds ?? entry.ownRawEvidenceIds ?? entry.rawEvidenceIds
      const hasSameBatchForgotten = Boolean(sameBatchForgottenMessageIds && (
        useRawIds.some((id) => sameBatchForgottenMessageIds.has(id))
        || useIds.some((id) => sameBatchForgottenMessageIds.has(id))
      ))
      if (
        activeItem && !hasSameBatchForgotten
        && !hasContaminatedRadarEvidence(db, useRawIds)
        && !hasContaminatedRadarEvidence(db, useIds)
      ) {
        if (!entry.priorLinkedObservationId && useIds.length > 0) {
          db.prepare(`INSERT OR IGNORE INTO memory_item_sources(item_id, message_id)
            SELECT ?, m.id FROM messages m WHERE m.role = 'user' AND m.id IN (SELECT value FROM json_each(?))`)
            .run(disp.itemId, JSON.stringify(useIds))
        }
        promoted = true
      }
    }
    if (promoted) {
      let byBucket = succeeded.get(entry.candidateId)
      if (!byBucket) {
        byBucket = new Map<MemoryBucket, string>()
        succeeded.set(entry.candidateId, byBucket)
      }
      byBucket.set(editBucket, entry.opId)
    }
  }
  return succeeded
}

export type TrustedCandidateSources = { validIds: string[]; rawIds: string[]; eps: string[] }

type ObsCasRow = {
  id: string; origin: string; bucket: string; status: string; draft_fact: string; scope_note: string | null
  source_message_ids_json: string; guard_checked_forget_revision: number; updated_at_ms: number; expires_at_ms: number
}

function matchesExpectedObsCasRow(
  liveObs: ObsCasRow | undefined,
  liveCandLinkedId: string | null,
  expected: ExpectedLinkedObservationSnapshot | null | undefined,
  hasMemoryEditBucket: MemoryBucket | undefined,
): boolean {
  if (expected === undefined) {
    if (hasMemoryEditBucket && liveObs && String(liveObs.bucket) === hasMemoryEditBucket) return false
    return true
  }
  if (expected === null) return !liveObs
  if (!liveObs || liveCandLinkedId !== expected.id || liveObs.id !== expected.id) return false
  const liveScope = typeof liveObs.scope_note === 'string' ? liveObs.scope_note : null
  return (
    String(liveObs.draft_fact) === expected.draftFact
    && liveScope === expected.scopeNote
    && (expected.updatedAtMs === undefined || Number(liveObs.updated_at_ms) === expected.updatedAtMs)
  )
}

/** Computes per-candidate memory/observation source unions strictly from CAS-passing entries in-tx. */
export function buildTrustedBatchSourcesByCandIdInTx(
  db: DatabaseSync,
  params: {
    entries: ReadonlyArray<{
      candidateId: string; priorLinkedObservationId: string | null
      ownValidIds: string[]; ownRawEvidenceIds: string[]; ownEps: string[]
      priorMemIds: string[]; priorMemEps: string[]
      effectiveMemoryEdit?: MemoryEdit
      item: { expectedLinkedObservation?: ExpectedLinkedObservationSnapshot | null }
    }>
    selectCandByIdStmt: ReturnType<DatabaseSync['prepare']>
    forgetFence: number; now: number
  },
): Map<string, TrustedCandidateSources> {
  const result = new Map<string, TrustedCandidateSources>()
  const hasObs = memoryObservationsSchemaAvailable(db)
  const requiredRev = hasObs ? Math.max(params.forgetFence, readLockedForgetRevisionFromKv(db)) : params.forgetFence
  const selectObsStmt = hasObs
    ? db.prepare(`
        SELECT id, origin, bucket, status, draft_fact, scope_note, source_message_ids_json, guard_checked_forget_revision, updated_at_ms, expires_at_ms
        FROM memory_observations WHERE id = ?
      `)
    : undefined

  for (const entry of params.entries) {
    let bucket = result.get(entry.candidateId)
    if (!bucket) {
      bucket = { validIds: [...entry.priorMemIds], rawIds: [...entry.priorMemIds], eps: [...entry.priorMemEps] }
      result.set(entry.candidateId, bucket)
    }
    let casOk = true
    if (hasObs && selectObsStmt) {
      const liveCand = params.selectCandByIdStmt.get(entry.candidateId) as { linked_observation_id?: string | null } | undefined
      const liveCandLinkedId = liveCand
        ? (typeof liveCand.linked_observation_id === 'string' ? liveCand.linked_observation_id : null)
        : entry.priorLinkedObservationId
      const targetObsId = entry.item.expectedLinkedObservation ? entry.item.expectedLinkedObservation.id : liveCandLinkedId
      const rawObs = targetObsId ? (selectObsStmt.get(targetObsId) as ObsCasRow | undefined) : undefined
      const liveObs = rawObs && rawObs.status === 'provisional' && rawObs.origin === 'chat_radar'
        && Number(rawObs.expires_at_ms) > params.now && Number(rawObs.guard_checked_forget_revision) >= requiredRev
        ? rawObs
        : undefined
      casOk = matchesExpectedObsCasRow(
        liveObs, liveCandLinkedId, entry.item.expectedLinkedObservation,
        entry.effectiveMemoryEdit && (entry.effectiveMemoryEdit.op === 'add' || entry.effectiveMemoryEdit.op === 'replace' || entry.effectiveMemoryEdit.op === 'reinforce')
          ? entry.effectiveMemoryEdit.bucket
          : undefined,
      )
    }
    if (!casOk) continue
    bucket.validIds = [...new Set([...bucket.validIds, ...entry.ownValidIds])]
    bucket.rawIds = [...new Set([...bucket.rawIds, ...entry.ownRawEvidenceIds])]
    bucket.eps = [...new Set([...bucket.eps, ...entry.ownEps])]
  }
  return result
}

export type RadarObservationCoordinationEntry = {
  opId: string
  candidateId: string
  priorLinkedObservationId: string | null
  ownValidIds: string[]
  ownRawEvidenceIds: string[]
  ownEps: string[]
  priorMemIds: string[]
  priorMemEps: string[]
  mergedIds: string[]
  fullBatchIds: string[]
  rawEvidenceIds: string[]
  mergedEps: string[]
  effectiveMemoryEdit?: MemoryEdit
  item: {
    pendingObservation?: PendingRadarObservationInput
    expectedLinkedObservation?: ExpectedLinkedObservationSnapshot | null
  }
}

export type ResolveRadarLinkedObsFn = (
  db: DatabaseSync,
  params: {
    priorLinkedObservationId: string | null
    hasMemoryEdit: boolean
    memoryEditBucket?: MemoryBucket
    failedPromotionOp?: boolean
    skipPendingObservationUpsert?: boolean
    disposition?: MemoryWriteDisposition
    pendingObservation?: PendingRadarObservationInput
    expectedLinkedObservation?: ExpectedLinkedObservationSnapshot | null
    mergedIds: readonly string[]
    rawEvidenceIds: readonly string[]
    mergedEps: readonly string[]
    forgetRevision: number
    now: number
    redact: (text: string) => string
    inBatchObsIds: Set<string>
    sameBatchForgottenMessageIds?: ReadonlySet<string>
    sameBatchForgetDigests?: ReadonlySet<string>
    sameBatchGuardTexts?: readonly string[]
    semanticTimeZone?: string
    telemetry?: AttemptTelemetryBuffer
  },
) => string | null

function pendingExpectedCasMatches(
  expected: ExpectedLinkedObservationSnapshot | null | undefined,
  livePriorObs: ObsCasRow | undefined,
  inBatchObsIds: ReadonlySet<string>,
): boolean {
  if (expected === undefined) return true
  if (expected === null) return !(livePriorObs && !inBatchObsIds.has(livePriorObs.id))
  if (inBatchObsIds.has(expected.id)) return true
  if (!livePriorObs || livePriorObs.id !== expected.id) return false
  const liveScope = typeof livePriorObs.scope_note === 'string' ? livePriorObs.scope_note : null
  return (
    String(livePriorObs.draft_fact) === expected.draftFact
    && liveScope === expected.scopeNote
    && (expected.updatedAtMs === undefined || Number(livePriorObs.updated_at_ms) !== expected.updatedAtMs ? false : true)
  )
}

function isPendingContributorValidForDeferred(
  db: DatabaseSync,
  entry: RadarObservationCoordinationEntry,
  livePriorObs: ObsCasRow | undefined,
  params: {
    requiredRev: number; now: number; redact: (text: string) => string
    sameBatchForgottenMessageIds: ReadonlySet<string>; sameBatchForgetDigests: ReadonlySet<string>
    sameBatchGuardTexts: readonly string[]; inBatchObsIds: ReadonlySet<string>
  },
): boolean {
  const pending = entry.item.pendingObservation
  if (!pending) return false
  if (!pendingExpectedCasMatches(entry.item.expectedLinkedObservation, livePriorObs, params.inBatchObsIds)) return false
  if (
    hasContaminatedObservationSource(db, entry.ownRawEvidenceIds, params.sameBatchForgottenMessageIds)
    || hasContaminatedObservationSource(db, entry.ownValidIds, params.sameBatchForgottenMessageIds)
  ) {
    return false
  }
  if (
    textHitsBatchOrDbForgetGuard(db, pending.draftFact, params.sameBatchGuardTexts, params.sameBatchForgetDigests, params.redact)
    || textHitsBatchOrDbForgetGuard(
      db, stripDeferredBudgetMarker(pending.scopeNote), params.sameBatchGuardTexts, params.sameBatchForgetDigests, params.redact,
    )
  ) {
    return false
  }
  if (livePriorObs) {
    const liveSources = parseStringArray(livePriorObs.source_message_ids_json)
    if (hasContaminatedObservationSource(db, liveSources, params.sameBatchForgottenMessageIds)) return false
  }
  return true
}

/** Coordinates per-candidate memory promotion, deferred `budget_exceeded` preservation, and pending observation upserts in-tx. */
export function coordinateRadarObservationsInTx(
  db: DatabaseSync,
  params: {
    postForgetCandidates: readonly RadarObservationCoordinationEntry[]
    extraEdits: readonly (MemoryEdit & { operationId: string })[]
    dispositionByOpId: ReadonlyMap<string, MemoryWriteDisposition>
    failedPromotionOpIds: ReadonlySet<string>
    verifiedSourcesByOpId: ReadonlyMap<string, { sourceMessageIds: string[]; rawSourceMessageIds: string[] }>
    trustedBatchSourcesByCandId?: ReadonlyMap<string, TrustedCandidateSources>
    succeededPromoBucketsByCandId: ReadonlyMap<string, ReadonlyMap<MemoryBucket, string>>
    resolveLinkedObservation: ResolveRadarLinkedObsFn
    forgetRevision: number
    now: number
    redact: (text: string) => string
    semanticTimeZone?: string
    sameBatchForgottenMessageIds: ReadonlySet<string>
    sameBatchForgetDigests: ReadonlySet<string>
    sameBatchGuardTexts: readonly string[]
    inBatchObsIds: Set<string>
    linkedObsByCandidateId: Map<string, string | null>
    telemetry?: AttemptTelemetryBuffer
  },
): { rejectedPendingOpIds: Set<string> } {
  const rejectedPendingOpIds = new Set<string>()
  for (const disp of params.dispositionByOpId.values()) {
    if (disp.resultingBucket === 'memory' && disp.status === 'budget_exceeded') {
      markMemoryPressureReliefNeeded(db)
      break
    }
  }

  const nonRadarBudgetCandidates: DeferredBudgetAddCandidate[] = []
  for (const edit of params.extraEdits) {
    if (edit.op !== 'add' || params.dispositionByOpId.get(edit.operationId)?.status !== 'budget_exceeded') continue
    const vs = params.verifiedSourcesByOpId.get(edit.operationId)
    nonRadarBudgetCandidates.push({
      operationId: edit.operationId, origin: 'dream',
      category: edit.category ?? (edit.bucket === 'user' ? 'preference' : 'ongoing_fact'),
      bucket: edit.bucket, content: edit.content,
      sourceMessageIds: vs?.sourceMessageIds ?? edit.sourceMessageIds ?? [],
      rawSourceMessageIds: vs?.rawSourceMessageIds ?? edit.rawSourceMessageIds ?? edit.sourceMessageIds ?? [],
    })
  }
  for (const entry of params.postForgetCandidates) {
    const edit = entry.effectiveMemoryEdit
    if (!edit || edit.op !== 'add' || params.failedPromotionOpIds.has(entry.opId)) continue
    if (params.dispositionByOpId.get(entry.opId)?.status !== 'budget_exceeded') continue
    const category = edit.category ?? (edit.bucket === 'user' ? 'preference' : 'ongoing_fact')
    if (category === 'ongoing_fact' && edit.bucket === 'memory') continue
    const vs = params.verifiedSourcesByOpId.get(entry.opId)
    nonRadarBudgetCandidates.push({
      operationId: entry.opId, origin: 'dream', category, bucket: edit.bucket, content: edit.content,
      sourceMessageIds: vs?.sourceMessageIds ?? entry.fullBatchIds,
      rawSourceMessageIds: vs?.rawSourceMessageIds ?? entry.rawEvidenceIds,
    })
  }
  if (nonRadarBudgetCandidates.length > 0) {
    preserveBudgetBlockedAddsInTx(db, {
      candidates: nonRadarBudgetCandidates, forgetRevision: params.forgetRevision, now: params.now, redact: params.redact,
      sameBatchForgottenMessageIds: params.sameBatchForgottenMessageIds, sameBatchForgetDigests: params.sameBatchForgetDigests,
      sameBatchGuardTexts: params.sameBatchGuardTexts, matchesGuardIdentity: exactGuardIdentityMatches,
      semanticTimeZone: params.semanticTimeZone, telemetry: params.telemetry,
    })
  }

  const byCandId = new Map<string, RadarObservationCoordinationEntry[]>()
  for (const entry of params.postForgetCandidates) {
    let list = byCandId.get(entry.candidateId)
    if (!list) {
      list = []
      byCandId.set(entry.candidateId, list)
    }
    list.push(entry)
  }

  const hasObs = memoryObservationsSchemaAvailable(db)
  const requiredRev = hasObs ? Math.max(params.forgetRevision, readLockedForgetRevisionFromKv(db)) : params.forgetRevision
  const selectObsStmt = hasObs
    ? db.prepare(`
        SELECT id, origin, bucket, status, draft_fact, scope_note, source_message_ids_json, guard_checked_forget_revision, updated_at_ms, expires_at_ms
        FROM memory_observations WHERE id = ?
      `)
    : undefined

  for (const [candidateId, groupEntries] of byCandId) {
    const priorLinkedObservationId = groupEntries[0]!.priorLinkedObservationId
    let livePriorObs: ObsCasRow | undefined
    if (priorLinkedObservationId && selectObsStmt) {
      const row = selectObsStmt.get(priorLinkedObservationId) as ObsCasRow | undefined
      if (
        row && row.status === 'provisional' && row.origin === 'chat_radar'
        && Number(row.expires_at_ms) > params.now && Number(row.guard_checked_forget_revision) >= requiredRev
      ) {
        livePriorObs = row
      }
    }
    for (const e of groupEntries) {
      if (
        !e.effectiveMemoryEdit && e.item.pendingObservation
        && !pendingExpectedCasMatches(e.item.expectedLinkedObservation, livePriorObs, params.inBatchObsIds)
      ) {
        rejectedPendingOpIds.add(e.opId)
      }
    }
    const winningOpId = params.succeededPromoBucketsByCandId.get(candidateId)?.get('memory')
    if (winningOpId !== undefined) {
      const memPromoEntry = groupEntries.find((e) => e.opId === winningOpId)
      const nextId = memPromoEntry && priorLinkedObservationId
        ? params.resolveLinkedObservation(db, {
            priorLinkedObservationId, hasMemoryEdit: true, memoryEditBucket: 'memory',
            disposition: params.dispositionByOpId.get(memPromoEntry.opId),
            mergedIds: params.verifiedSourcesByOpId.get(memPromoEntry.opId)?.sourceMessageIds
              ?? params.trustedBatchSourcesByCandId?.get(candidateId)?.validIds
              ?? memPromoEntry.ownValidIds,
            rawEvidenceIds: params.verifiedSourcesByOpId.get(memPromoEntry.opId)?.rawSourceMessageIds
              ?? params.trustedBatchSourcesByCandId?.get(candidateId)?.rawIds
              ?? memPromoEntry.ownRawEvidenceIds,
            mergedEps: params.trustedBatchSourcesByCandId?.get(candidateId)?.eps ?? memPromoEntry.ownEps,
            forgetRevision: params.forgetRevision, now: params.now, redact: params.redact,
            sameBatchForgottenMessageIds: params.sameBatchForgottenMessageIds,
            inBatchObsIds: params.inBatchObsIds, semanticTimeZone: params.semanticTimeZone, telemetry: params.telemetry,
          })
        : null
      params.linkedObsByCandidateId.set(candidateId, nextId)
      continue
    }

    const budgetAddEntries = groupEntries.filter((entry) => {
      const edit = entry.effectiveMemoryEdit
      if (!edit || edit.op !== 'add' || params.failedPromotionOpIds.has(entry.opId)) return false
      const category = edit.category ?? (edit.bucket === 'user' ? 'preference' : 'ongoing_fact')
      return category === 'ongoing_fact' && edit.bucket === 'memory' && params.dispositionByOpId.get(entry.opId)?.status === 'budget_exceeded'
    })
    if (budgetAddEntries.length > 0) {
      const authEntry = budgetAddEntries[budgetAddEntries.length - 1]!
      const authEdit = authEntry.effectiveMemoryEdit as Extract<MemoryEdit, { op: 'add' }>
      const existingLiveScope = livePriorObs ? stripDeferredBudgetMarker(livePriorObs.scope_note) : null
      let validPendingScope: string | null = null
      const sourceSet = new Set<string>(authEntry.priorMemIds)
      const rawSourceSet = new Set<string>(authEntry.priorMemIds)
      const epSet = new Set<string>(authEntry.priorMemEps)
      for (const e of budgetAddEntries) {
        const vs = params.verifiedSourcesByOpId.get(e.opId)
        for (const id of vs?.sourceMessageIds ?? e.ownValidIds) sourceSet.add(id)
        for (const id of vs?.rawSourceMessageIds ?? e.ownRawEvidenceIds) rawSourceSet.add(id)
        for (const ep of e.ownEps) epSet.add(ep)
      }
      for (const e of groupEntries) {
        if (!isPendingContributorValidForDeferred(db, e, livePriorObs, {
          requiredRev, now: params.now, redact: params.redact,
          sameBatchForgottenMessageIds: params.sameBatchForgottenMessageIds,
          sameBatchForgetDigests: params.sameBatchForgetDigests,
          sameBatchGuardTexts: params.sameBatchGuardTexts,
          inBatchObsIds: params.inBatchObsIds,
        })) {
          continue
        }
        if (!validPendingScope) {
          const s = stripDeferredBudgetMarker(e.item.pendingObservation?.scopeNote)
          if (s) validPendingScope = s
        }
        const vs = params.verifiedSourcesByOpId.get(e.opId)
        for (const id of vs?.sourceMessageIds ?? e.ownValidIds) sourceSet.add(id)
        for (const id of vs?.rawSourceMessageIds ?? e.ownRawEvidenceIds) rawSourceSet.add(id)
        for (const ep of e.ownEps) epSet.add(ep)
      }
      const preserved = preserveBudgetBlockedAddsInTx(db, {
        candidates: [{
          operationId: authEntry.opId, candidateId, origin: 'chat_radar', category: 'ongoing_fact', bucket: 'memory',
          content: authEdit.content, scopeNote: existingLiveScope ?? validPendingScope, priorLinkedObservationId,
          sourceMessageIds: [...sourceSet], rawSourceMessageIds: [...rawSourceSet], episodeKeys: [...epSet],
        }],
        forgetRevision: params.forgetRevision, now: params.now, redact: params.redact,
        sameBatchForgottenMessageIds: params.sameBatchForgottenMessageIds, sameBatchForgetDigests: params.sameBatchForgetDigests,
        sameBatchGuardTexts: params.sameBatchGuardTexts, matchesGuardIdentity: exactGuardIdentityMatches,
        deferRadarEviction: true, semanticTimeZone: params.semanticTimeZone, telemetry: params.telemetry,
      })
      for (const obsId of preserved.touchedRadarObservationIds) params.inBatchObsIds.add(obsId)
      params.linkedObsByCandidateId.set(
        candidateId,
        preserved.linkedObservationIdsByOpId.get(authEntry.opId) ?? priorLinkedObservationId,
      )
      continue
    }

    const trustedCand = params.trustedBatchSourcesByCandId?.get(candidateId)
    for (const entry of groupEntries) {
      if (rejectedPendingOpIds.has(entry.opId)) continue
      const currentLinkedObsId = params.linkedObsByCandidateId.has(candidateId)
        ? params.linkedObsByCandidateId.get(candidateId)!
        : entry.priorLinkedObservationId
      const nextLinkedObsId = params.resolveLinkedObservation(db, {
        priorLinkedObservationId: currentLinkedObsId, hasMemoryEdit: Boolean(entry.effectiveMemoryEdit),
        memoryEditBucket: entry.effectiveMemoryEdit?.bucket, failedPromotionOp: params.failedPromotionOpIds.has(entry.opId),
        skipPendingObservationUpsert: Boolean(
          entry.item.pendingObservation && params.succeededPromoBucketsByCandId.get(candidateId)?.has(entry.item.pendingObservation.bucket),
        ),
        disposition: entry.effectiveMemoryEdit ? params.dispositionByOpId.get(entry.opId) : undefined,
        pendingObservation: entry.item.pendingObservation, expectedLinkedObservation: entry.item.expectedLinkedObservation,
        mergedIds: entry.effectiveMemoryEdit
          ? (params.verifiedSourcesByOpId.get(entry.opId)?.sourceMessageIds ?? trustedCand?.validIds ?? entry.ownValidIds)
          : (trustedCand?.validIds ?? entry.ownValidIds),
        rawEvidenceIds: entry.effectiveMemoryEdit
          ? (params.verifiedSourcesByOpId.get(entry.opId)?.rawSourceMessageIds ?? trustedCand?.rawIds ?? entry.ownRawEvidenceIds)
          : (trustedCand?.rawIds ?? entry.ownRawEvidenceIds),
        mergedEps: trustedCand?.eps ?? entry.ownEps,
        forgetRevision: params.forgetRevision, now: params.now, redact: params.redact,
        sameBatchForgottenMessageIds: params.sameBatchForgottenMessageIds, sameBatchForgetDigests: params.sameBatchForgetDigests,
        sameBatchGuardTexts: params.sameBatchGuardTexts, inBatchObsIds: params.inBatchObsIds,
        semanticTimeZone: params.semanticTimeZone, telemetry: params.telemetry,
      })
      params.linkedObsByCandidateId.set(candidateId, nextLinkedObsId)
    }
  }
  return { rejectedPendingOpIds }
}

/** Persists post-forget Dream radar candidates (`UPDATE` or `INSERT`) inside `commitChatRadarDream`'s transaction. */
export function persistDreamCandidateRowsInTx(
  db: DatabaseSync,
  params: {
    entries: ReadonlyArray<{
      opId: string; candidateId: string; targetTopicKey: string; priorGuardRev?: number; priorLinkedObservationId: string | null
      nextStatus: ChatInterestCandidateRecord['status']; mergedIds: string[]; mergedEps: string[]
      ownValidIds?: string[]; priorWatchIds?: string[]
      mergedTopicHashes: string[]; firstEvidenceAtMs: number; lastEvidenceAtMs: number; expiresAtMs: number
      item: { title: string; anchor: string; entityKind: string | null; entityId: string | null; publicSearchQuery: string | null }
    }>
    statusByCandidateId: ReadonlyMap<string, ChatInterestCandidateRecord['status']>
    linkedObsByCandidateId: ReadonlyMap<string, string | null>
    persistedCandMeta: ReadonlyMap<string, {
      mergedIds: string[]; mergedEps: string[]; firstEvidenceAtMs: number; lastEvidenceAtMs: number; expiresAtMs: number
    }>
    rejectedPendingOpIds?: ReadonlySet<string>
    msgMetaById?: ReadonlyMap<string, { createdAtMs: number; episodeKey: string }>
    sessionEpisodeCache?: Map<string, Map<string, { episodeKey: string; date: string }>>
    semanticTimeZone?: string
    selectByIdStmt: ReturnType<DatabaseSync['prepare']>
    hasIdentity: boolean; hasObsSchema: boolean; forgetRevision: number; now: number
  },
): void {
  const rejected = params.rejectedPendingOpIds
  const allowedIdsByCandId = new Map<string, Set<string>>()
  const hasSurvivingByCandId = new Map<string, boolean>()
  if (rejected && rejected.size > 0) {
    for (const e of params.entries) {
      let allowed = allowedIdsByCandId.get(e.candidateId)
      if (!allowed) {
        allowed = new Set<string>(e.priorWatchIds ?? [])
        allowedIdsByCandId.set(e.candidateId, allowed)
      }
      if (rejected.has(e.opId)) continue
      hasSurvivingByCandId.set(e.candidateId, true)
      for (const id of e.ownValidIds ?? []) allowed.add(id)
    }
  }

  for (const entry of params.entries) {
    const { item, candidateId, targetTopicKey } = entry
    if (rejected && rejected.has(entry.opId)) {
      if (!hasSurvivingByCandId.get(candidateId)) continue
      // Wait for a non-rejected sibling entry on this candidateId to persist the clean row
      if (params.entries.some((other) => other.candidateId === candidateId && !rejected.has(other.opId))) continue
    }
    const nextStatus = params.statusByCandidateId.get(candidateId) ?? entry.nextStatus
    const nextLinkedObsId = params.linkedObsByCandidateId.has(candidateId)
      ? params.linkedObsByCandidateId.get(candidateId)!
      : entry.priorLinkedObservationId
    const candMeta = params.persistedCandMeta.get(candidateId)
    let persistedIds = candMeta?.mergedIds ?? entry.mergedIds
    let persistedEps = candMeta?.mergedEps ?? entry.mergedEps
    let persistedFirstAt = candMeta?.firstEvidenceAtMs ?? entry.firstEvidenceAtMs
    let persistedLastAt = candMeta?.lastEvidenceAtMs ?? entry.lastEvidenceAtMs
    let persistedExpiresAt = candMeta?.expiresAtMs ?? entry.expiresAtMs
    const ttlMs = Math.max(0, persistedExpiresAt - persistedLastAt)
    const allowedSet = allowedIdsByCandId.get(candidateId)
    if (allowedSet && persistedIds.some((id) => !allowedSet.has(id))) {
      persistedIds = persistedIds.filter((id) => allowedSet.has(id))
      const epMap = resolveEvidenceEpisodeMap(
        db, persistedIds, params.msgMetaById ?? new Map(), [], params.sessionEpisodeCache ?? new Map(), params.semanticTimeZone,
      )
      persistedEps = [...new Set([...epMap.values()])]
      if (persistedIds.length > 0) {
        let minTs = Infinity
        let maxTs = 0
        for (const id of persistedIds) {
          const ts = params.msgMetaById?.get(id)?.createdAtMs
            ?? Number((db.prepare('SELECT created_at_ms FROM messages WHERE id = ?').get(id) as { created_at_ms?: number } | undefined)?.created_at_ms)
          if (Number.isFinite(ts)) {
            if (ts < minTs) minTs = ts
            if (ts > maxTs) maxTs = ts
          }
        }
        if (minTs !== Infinity) persistedFirstAt = minTs
        if (maxTs > 0) {
          persistedLastAt = maxTs
          persistedExpiresAt = maxTs + ttlMs
        }
      }
    }
    const guardCheckedRev = entry.priorGuardRev !== undefined
      ? Math.min(entry.priorGuardRev, params.forgetRevision)
      : params.forgetRevision

    if (params.selectByIdStmt.get(candidateId)) {
      db.prepare(`
        UPDATE chat_interest_candidates
        SET title = ?, anchor = ?, entity_kind = ?, entity_id = ?, public_search_query = ?,
            evidence_message_ids_json = ?, episode_keys_json = ?,
            ${params.hasIdentity ? 'merged_topic_hashes_json = ?,' : ''}
            ${params.hasObsSchema ? 'linked_observation_id = ?,' : ''}
            first_evidence_at_ms = ?, last_evidence_at_ms = ?, expires_at_ms = ?,
            guard_checked_forget_revision = ?, status = ?, updated_at_ms = ?
        WHERE id = ?
      `).run(
        item.title, item.anchor, item.entityKind, item.entityId, item.publicSearchQuery,
        JSON.stringify(persistedIds), JSON.stringify(persistedEps),
        ...(params.hasIdentity ? [JSON.stringify(entry.mergedTopicHashes)] : []),
        ...(params.hasObsSchema ? [nextLinkedObsId] : []),
        persistedFirstAt, persistedLastAt, persistedExpiresAt, guardCheckedRev, nextStatus, params.now, candidateId,
      )
    } else {
      db.prepare(`
        INSERT INTO chat_interest_candidates (
          id, topic_key, title, anchor, entity_kind, entity_id, public_search_query,
          evidence_message_ids_json, episode_keys_json,
          ${params.hasIdentity ? 'merged_topic_hashes_json,' : ''}
          ${params.hasObsSchema ? 'linked_observation_id,' : ''}
          first_evidence_at_ms, last_evidence_at_ms, expires_at_ms, guard_checked_forget_revision, status, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${params.hasIdentity ? '?,' : ''} ${params.hasObsSchema ? '?,' : ''} ?, ?, ?, ?, ?, ?)
      `).run(
        candidateId, targetTopicKey, item.title, item.anchor, item.entityKind, item.entityId, item.publicSearchQuery,
        JSON.stringify(persistedIds), JSON.stringify(persistedEps),
        ...(params.hasIdentity ? [JSON.stringify(entry.mergedTopicHashes)] : []),
        ...(params.hasObsSchema ? [nextLinkedObsId] : []),
        persistedFirstAt, persistedLastAt, persistedExpiresAt, guardCheckedRev, nextStatus, params.now,
      )
    }
  }
}
