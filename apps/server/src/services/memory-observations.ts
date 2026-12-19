import { memoryCategorySchema } from '@hachimi/protocol'
import type { MemoryCategory, MemoryItem } from '@hachimi/protocol'
import { z } from 'zod'
import type { openDatabase } from '../db/database.ts'
import { latestForgetRevision } from '../db/memory-forget-chain.ts'
import {
  observationBucketForKind,
  readLockedForgetRevisionFromKv,
  stripDeferredBudgetMarker,
} from '../db/memory-observations.ts'
import type {
  MemoryObservationKind,
  MemoryObservationRecord,
  ObservationCommitOp,
  ObservationPromoteSnapshot,
  PendingRadarObservationInput,
} from '../db/memory-observations.ts'
import type { MemoryEdit } from '../db/memory-write.ts'
import { memoryBucket } from '../memory-format.ts'
import type { MemoryBucket } from '../memory-format.ts'
import {
  isEffectiveRedactedGuardText,
  MemoryGuardVerificationUnavailable,
  recordTelemetryDrop,
} from '../memory-pipeline-telemetry.ts'
import type { AttemptTelemetryBuffer, MemoryGuardUnavailableCause, MemoryPipelineDropReason } from '../memory-pipeline-telemetry.ts'
import { formatSemanticCalendarDate } from '../observability-types.ts'
import { VaultError } from '../security/vault-store.ts'
import type { VaultStore } from '../security/vault-store.ts'
import {
  checkTextsAgainstForgottenGuards,
  type GuardTextCandidate,
  type MemoryGuardChannel,
} from './memory-unlearn-guard.ts'
import type { ForgottenObservationDraftGuard } from './memory-unlearn-guard.ts'

export const observationKindSchema = z.enum([
  'preference',
  'user_profile',
  'response_style',
  'ongoing_fact',
  'habit',
])

export const proposeObservationSchema = z.strictObject({
  op: z.literal('propose'),
  kind: observationKindSchema,
  draftFact: z.string().trim().min(1).max(500),
  scopeNote: z.string().trim().min(1).max(240).optional(),
  sourceMessageIds: z.array(z.string().trim().min(1)).min(1).max(32),
})

export const corroborateObservationSchema = z.strictObject({
  op: z.literal('corroborate'),
  observationId: z.string().trim().min(1),
  draftFact: z.string().trim().min(1).max(500).optional(),
  scopeNote: z.string().trim().min(1).max(240).nullable().optional(),
  sourceMessageIds: z.array(z.string().trim().min(1)).min(1).max(32),
})

export const promoteObservationSchema = z.strictObject({
  op: z.literal('promote'),
  observationId: z.string().trim().min(1),
  memoryOp: z.enum(['add', 'replace', 'reinforce']).optional(),
  targets: z.array(z.string().trim().min(1)).min(1).optional(),
  content: z.string().trim().min(1).max(500).optional(),
  category: memoryCategorySchema.optional(),
  factKey: z.string().min(1).optional(),
  sourceMessageIds: z.array(z.string().trim().min(1)).max(32).optional(),
})

export const observationOpSchema = z.discriminatedUnion('op', [
  proposeObservationSchema,
  corroborateObservationSchema,
  promoteObservationSchema,
])

export type ObservationOpInput = z.infer<typeof observationOpSchema>

export const optionalObservationsField = z.array(observationOpSchema).max(16).optional().default([])

export const gateObservationRule =
  'If pendingObservations are provided, return {"decision":"distill"} when authenticated human statements in messages directly corroborate, refine, contradict, or ask to forget any pending observation; pendingObservations themselves never count as new evidence and never justify distill on pure casual chatter or one-off windows.'

export const observationEditFormat =
  'Optionally include "observations":[...] (omit or [] when unneeded) with: propose (kind: preference|user_profile|response_style|ongoing_fact|habit, draftFact, optional scopeNote, sourceMessageIds) for tentative cross-conversation candidates or single-session habits not yet ready for permanent memory; corroborate (observationId, sourceMessageIds with new human evidence, optional draftFact/scopeNote) to strengthen an existing provisionalObservation; or promote (observationId, optional memoryOp add|replace|reinforce, optional targets, optional content/category, optional sourceMessageIds) ONLY when new human evidence confirms it or distinctSessionCount >= 2 (habit promotion strictly requires distinctSessionCount >= 2).'

export const reviewObservationForgetRule =
  'If the user explicitly asks to forget an unpromoted entry from provisionalObservations, emit { "op": "forget", "targets": ["<observationId>"] } in "operations".'

export const radarObservationRule =
  'provisionalObservations (if present) are strictly read-only context to avoid duplicating already-pending facts; never emit any observation mutation fields.'

/** Projects provisional observations for Neon Reviewer/Dream without `sourceMessageIds`. */
export function formatObservationsForNeon(
  observations: readonly MemoryObservationRecord[],
  redact: (text: string) => string,
  semanticTimeZone?: string,
) {
  return observations.flatMap((obs) => {
    const draftFact = redact(obs.draftFact).trim()
    if (!draftFact || !isEffectiveRedactedGuardText(draftFact)) return []
    const scopeNote = obs.scopeNote ? redact(obs.scopeNote).trim() : ''
    return [{
      id: obs.id,
      origin: obs.origin,
      kind: obs.kind,
      bucket: obs.bucket,
      draftFact,
      ...(scopeNote ? { scopeNote } : {}),
      evidenceCount: obs.sourceMessageIds.length,
      distinctSessionCount: obs.sessionIds.length,
      distinctEpisodeCount: obs.episodeKeys.length,
      firstSeenDate: formatSemanticCalendarDate(obs.createdAtMs, semanticTimeZone),
      lastUpdatedDate: formatSemanticCalendarDate(obs.updatedAtMs, semanticTimeZone),
    }]
  })
}

/** Projects provisional observations for Chat Dream Radar in strict read-only form (no `id`). */
export function formatObservationsForRadarReadOnly(
  observations: readonly MemoryObservationRecord[],
  redact: (text: string) => string,
) {
  return observations.flatMap((obs) => {
    const draftFact = redact(obs.draftFact).trim()
    if (!draftFact || !isEffectiveRedactedGuardText(draftFact)) return []
    const scopeNote = obs.scopeNote ? redact(obs.scopeNote).trim() : ''
    return [{
      kind: obs.kind,
      bucket: obs.bucket,
      draftFact,
      ...(scopeNote ? { scopeNote } : {}),
      evidenceCount: obs.sourceMessageIds.length,
      distinctSessionCount: obs.sessionIds.length,
    }]
  })
}

type ReviewerOpLike =
  | { op: 'forget'; bucket?: MemoryBucket; targets: readonly string[] }
  | { op: 'add' | 'replace' | 'reinforce' | 'retire'; bucket?: MemoryBucket; targets?: readonly string[] }

/** Splits `forget` operations into regular `memory_items` forgets and unpromoted observation forgets. */
export function splitReviewerForgetTargets<TOp extends ReviewerOpLike>(
  operations: readonly TOp[],
  activeItems: readonly MemoryItem[],
  visibleObservations: readonly MemoryObservationRecord[],
  telemetry?: AttemptTelemetryBuffer,
): {
  memoryItemOps: TOp[]
  forgetObservationIds: string[]
  forgottenObservationDrafts: ForgottenObservationDraftGuard[]
} {
  const itemByRef = new Map<string, MemoryItem>()
  for (const item of activeItems) {
    itemByRef.set(item.id, item)
    if (item.handle) itemByRef.set(item.handle, item)
  }
  const obsById = new Map(visibleObservations.map((obs) => [obs.id, obs]))

  const memoryItemOps: TOp[] = []
  const forgetObsSet = new Set<string>()
  const forgottenObservationDrafts: ForgottenObservationDraftGuard[] = []

  for (const op of operations) {
    if (op.op !== 'forget') {
      memoryItemOps.push(op)
      continue
    }
    const itemsByBucket: Record<MemoryBucket, string[]> = { user: [], memory: [] }
    for (const rawRef of new Set(op.targets)) {
      const ref = rawRef.trim()
      const item = itemByRef.get(ref)
      if (item) {
        const itemBucket = item.bucket ?? memoryBucket(item.category)
        if (!op.bucket || op.bucket === itemBucket) {
          itemsByBucket[itemBucket].push(ref)
          continue
        }
      }
      const obs = obsById.get(ref)
      if (obs && (!op.bucket || op.bucket === obs.bucket)) {
        if (!forgetObsSet.has(obs.id)) {
          forgetObsSet.add(obs.id)
          forgottenObservationDrafts.push({
            bucket: obs.bucket,
            draftFact: obs.draftFact,
            scopeNote: obs.scopeNote,
          })
        }
        continue
      }
      recordTelemetryDrop(telemetry, 'review_invalid_target')
    }
    for (const bucket of ['user', 'memory'] as const) {
      if (itemsByBucket[bucket].length > 0) {
        memoryItemOps.push({ op: 'forget', bucket, targets: itemsByBucket[bucket] } as unknown as TOp)
      }
    }
  }

  return {
    memoryItemOps,
    forgetObservationIds: [...forgetObsSet],
    forgottenObservationDrafts,
  }
}

export type ResolvedObservationOpsResult = {
  observationOps: ObservationCommitOp[]
  promoteMemoryEdits: MemoryEdit[]
  promoteSnapshots: Map<string, ObservationPromoteSnapshot>
}

function normalizeAndFilterMessageIds(
  ids: readonly string[] | undefined,
  validMessageIds: ReadonlySet<string>,
): { rawIds: string[]; validIds: string[] } {
  const rawIds = [...new Set((ids ?? []).map((id) => id.trim()).filter(Boolean))]
  const validIds = rawIds.filter((id) => validMessageIds.has(id))
  return { rawIds, validIds }
}

/** Validates and resolves raw model `observations` into commit ops, synthesized promote `MemoryEdit`s, and CAS snapshots. */
export function resolveObservationOps(
  rawOps: readonly ObservationOpInput[],
  params: {
    origin: 'review' | 'dream'
    visibleObservations: readonly MemoryObservationRecord[]
    activeItems: readonly MemoryItem[]
    validMessageIds: ReadonlySet<string>
    messageSessionById: ReadonlyMap<string, string>
    forgetObservationIds?: readonly string[]
    redact: (text: string) => string
    telemetry?: AttemptTelemetryBuffer
  },
): ResolvedObservationOpsResult {
  if (!rawOps.length) {
    return { observationOps: [], promoteMemoryEdits: [], promoteSnapshots: new Map() }
  }

  const forgottenSet = new Set(params.forgetObservationIds ?? [])
  const visibleById = new Map(params.visibleObservations.map((obs) => [obs.id, obs]))
  const activeByRef = new Map<string, MemoryItem>()
  for (const item of params.activeItems) {
    activeByRef.set(item.id, item)
    if (item.handle) activeByRef.set(item.handle, item)
  }

  // Merge duplicate corroborate/promote on the same observationId (corroborate + promote -> promote with combined new evidence).
  const mergedCorroborateById = new Map<string, Extract<ObservationOpInput, { op: 'corroborate' }>>()
  const mergedPromoteById = new Map<string, Extract<ObservationOpInput, { op: 'promote' }>>()
  const orderedOps: ObservationOpInput[] = []
  const seenPromoteIds = new Set<string>()
  const seenCorroborateIds = new Set<string>()

  for (const raw of rawOps) {
    if (raw.op === 'propose') {
      orderedOps.push(raw)
      continue
    }
    if (forgottenSet.has(raw.observationId)) continue
    if (raw.op === 'corroborate') {
      const priorPromote = mergedPromoteById.get(raw.observationId)
      if (priorPromote) {
        priorPromote.sourceMessageIds = [...new Set([...(priorPromote.sourceMessageIds ?? []), ...raw.sourceMessageIds])]
        if (!priorPromote.content && raw.draftFact) priorPromote.content = raw.draftFact
        continue
      }
      const priorCorr = mergedCorroborateById.get(raw.observationId)
      if (priorCorr) {
        priorCorr.sourceMessageIds = [...new Set([...priorCorr.sourceMessageIds, ...raw.sourceMessageIds])]
        if (raw.draftFact) priorCorr.draftFact = raw.draftFact
        if (raw.scopeNote !== undefined) priorCorr.scopeNote = raw.scopeNote
      } else {
        const clone = { ...raw, sourceMessageIds: [...raw.sourceMessageIds] }
        mergedCorroborateById.set(raw.observationId, clone)
        if (!seenCorroborateIds.has(raw.observationId)) {
          seenCorroborateIds.add(raw.observationId)
          orderedOps.push(clone)
        }
      }
      continue
    }
    // raw.op === 'promote'
    const clone = { ...raw, sourceMessageIds: raw.sourceMessageIds ? [...raw.sourceMessageIds] : undefined }
    const priorCorr = mergedCorroborateById.get(raw.observationId)
    if (priorCorr) {
      clone.sourceMessageIds = [...new Set([...(clone.sourceMessageIds ?? []), ...priorCorr.sourceMessageIds])]
      if (!clone.content && priorCorr.draftFact) clone.content = priorCorr.draftFact
      mergedCorroborateById.delete(raw.observationId)
    }
    if (!seenPromoteIds.has(raw.observationId)) {
      seenPromoteIds.add(raw.observationId)
      mergedPromoteById.set(raw.observationId, clone)
      orderedOps.push(clone)
    } else {
      const prev = mergedPromoteById.get(raw.observationId)!
      prev.sourceMessageIds = [...new Set([...(prev.sourceMessageIds ?? []), ...(clone.sourceMessageIds ?? [])])]
      if (!prev.content && clone.content) prev.content = clone.content
    }
  }

  const observationOps: ObservationCommitOp[] = []
  const promoteMemoryEdits: MemoryEdit[] = []
  const promoteSnapshots = new Map<string, ObservationPromoteSnapshot>()

  for (const [idx, raw] of orderedOps.entries()) {
    if (raw.op === 'propose') {
      const cleanDraft = params.redact(raw.draftFact).trim()
      if (!cleanDraft || Array.from(cleanDraft).length > 500 || !isEffectiveRedactedGuardText(cleanDraft)) {
        recordTelemetryDrop(params.telemetry, 'memory_fact_empty_or_redacted')
        continue
      }
      const { rawIds, validIds } = normalizeAndFilterMessageIds(raw.sourceMessageIds, params.validMessageIds)
      if (!validIds.length) {
        recordTelemetryDrop(params.telemetry, 'review_invalid_source_ids')
        continue
      }
      observationOps.push({
        op: 'propose',
        opId: `obs_propose:${idx}`,
        origin: params.origin,
        kind: raw.kind,
        bucket: observationBucketForKind(raw.kind),
        draftFact: raw.draftFact.trim(),
        scopeNote: raw.scopeNote?.trim() || null,
        sourceMessageIds: validIds,
        rawSourceMessageIds: rawIds,
      })
      continue
    }

    if (raw.op === 'corroborate') {
      if (!mergedCorroborateById.has(raw.observationId)) continue
      const obs = visibleById.get(raw.observationId)
      if (!obs) {
        recordTelemetryDrop(params.telemetry, 'review_invalid_target')
        continue
      }
      const { rawIds, validIds } = normalizeAndFilterMessageIds(raw.sourceMessageIds, params.validMessageIds)
      const existingSet = new Set(obs.sourceMessageIds)
      const newFreshIds = validIds.filter((id) => !existingSet.has(id))
      if (!newFreshIds.length) {
        recordTelemetryDrop(params.telemetry, 'review_invalid_source_ids')
        continue
      }
      if (raw.draftFact !== undefined) {
        const cleanDraft = params.redact(raw.draftFact).trim()
        if (!cleanDraft || Array.from(cleanDraft).length > 500 || !isEffectiveRedactedGuardText(cleanDraft)) {
          recordTelemetryDrop(params.telemetry, 'memory_fact_empty_or_redacted')
          continue
        }
      }
      observationOps.push({
        op: 'corroborate',
        opId: `obs_corroborate:${obs.id}`,
        observationId: obs.id,
        ...(raw.draftFact !== undefined && { draftFact: raw.draftFact.trim() }),
        ...(raw.scopeNote !== undefined && { scopeNote: raw.scopeNote === null ? null : raw.scopeNote.trim() || null }),
        sourceMessageIds: newFreshIds,
        rawSourceMessageIds: rawIds,
        expectedSnapshot: {
          draftFact: obs.draftFact,
          scopeNote: obs.scopeNote,
          updatedAtMs: obs.updatedAtMs,
        },
      })
      continue
    }

    // promote
    const obs = visibleById.get(raw.observationId)
    if (!obs) {
      recordTelemetryDrop(params.telemetry, 'review_invalid_target')
      continue
    }
    const { rawIds, validIds } = normalizeAndFilterMessageIds(raw.sourceMessageIds, params.validMessageIds)
    if (rawIds.length > 0 && validIds.length === 0) {
      recordTelemetryDrop(params.telemetry, 'review_invalid_source_ids')
      continue
    }
    const existingSet = new Set(obs.sourceMessageIds)
    const newFreshIds = validIds.filter((id) => !existingSet.has(id))
    const combinedSources = [...obs.sourceMessageIds, ...newFreshIds]
    const combinedSessions = new Set(obs.sessionIds)
    for (const id of newFreshIds) {
      const s = params.messageSessionById.get(id)
      if (s) combinedSessions.add(s)
    }

    if (obs.kind === 'habit' && combinedSessions.size < 2) {
      recordTelemetryDrop(params.telemetry, 'review_invalid_source_ids')
      continue
    }
    if (newFreshIds.length === 0 && combinedSessions.size < 2) {
      recordTelemetryDrop(params.telemetry, 'review_invalid_source_ids')
      continue
    }

    const memoryOp = raw.memoryOp ?? 'add'
    const memoryOperationId = `obs_promote:${obs.id}`
    const defaultCategory: MemoryCategory = obs.kind === 'habit' ? 'preference' : obs.kind
    let builtEdit: MemoryEdit | undefined

    if (memoryOp === 'add') {
      const category = raw.category ?? defaultCategory
      const content = (raw.content ?? obs.draftFact).trim()
      const clean = params.redact(content).trim()
      if (memoryBucket(category) !== obs.bucket || !clean || Array.from(clean).length > 500 || !isEffectiveRedactedGuardText(clean)) {
        recordTelemetryDrop(params.telemetry, 'memory_write_invalid_content_or_category')
        continue
      }
      builtEdit = {
        op: 'add',
        operationId: memoryOperationId,
        bucket: obs.bucket,
        category,
        ...(raw.factKey && { factKey: raw.factKey }),
        content,
        sourceMessageIds: combinedSources,
        ...(rawIds.length > 0 && { rawSourceMessageIds: [...new Set([...combinedSources, ...rawIds])] }),
        trustedFullSources: true,
      }
    } else if (memoryOp === 'replace') {
      const targetRefs = [...new Set(raw.targets ?? [])]
      const resolvedTargets = targetRefs.map((ref) => activeByRef.get(ref)).filter((t): t is MemoryItem => Boolean(t))
      if (
        !targetRefs.length
        || resolvedTargets.length !== targetRefs.length
        || resolvedTargets.some((t) => (t.bucket ?? memoryBucket(t.category)) !== obs.bucket)
      ) {
        recordTelemetryDrop(params.telemetry, 'review_invalid_target')
        continue
      }
      const category = raw.category ?? resolvedTargets[0]!.category
      const content = (raw.content ?? obs.draftFact).trim()
      const clean = params.redact(content).trim()
      if (memoryBucket(category) !== obs.bucket || !clean || Array.from(clean).length > 500 || !isEffectiveRedactedGuardText(clean)) {
        recordTelemetryDrop(params.telemetry, 'memory_write_invalid_content_or_category')
        continue
      }
      builtEdit = {
        op: 'replace',
        operationId: memoryOperationId,
        bucket: obs.bucket,
        targets: targetRefs,
        category,
        ...(raw.factKey && { factKey: raw.factKey }),
        content,
        sourceMessageIds: combinedSources,
        ...(rawIds.length > 0 && { rawSourceMessageIds: [...new Set([...combinedSources, ...rawIds])] }),
        trustedFullSources: true,
      }
    } else {
      const targetRefs = [...new Set(raw.targets ?? [])]
      const resolvedTarget = targetRefs.length === 1 ? activeByRef.get(targetRefs[0]!) : undefined
      if (!resolvedTarget || (resolvedTarget.bucket ?? memoryBucket(resolvedTarget.category)) !== obs.bucket) {
        recordTelemetryDrop(params.telemetry, 'review_invalid_target')
        continue
      }
      if (!combinedSources.length) {
        recordTelemetryDrop(params.telemetry, 'review_invalid_source_ids')
        continue
      }
      builtEdit = {
        op: 'reinforce',
        operationId: memoryOperationId,
        bucket: obs.bucket,
        targets: targetRefs,
        sourceMessageIds: combinedSources,
        ...(rawIds.length > 0 && { rawSourceMessageIds: [...new Set([...combinedSources, ...rawIds])] }),
        trustedFullSources: true,
      }
    }

    promoteMemoryEdits.push(builtEdit)
    promoteSnapshots.set(memoryOperationId, {
      observationId: obs.id,
      expectedDraftFact: obs.draftFact,
      expectedScopeNote: obs.scopeNote,
      expectedUpdatedAtMs: obs.updatedAtMs,
      newSourceMessageIds: newFreshIds,
      rawNewSourceMessageIds: rawIds,
    })
    observationOps.push({
      op: 'promote',
      opId: `obs_promote_op:${obs.id}`,
      observationId: obs.id,
      memoryOperationId,
      combinedSourceMessageIds: combinedSources,
      rawSourceMessageIds: [...new Set([...combinedSources, ...rawIds])],
    })
  }

  return { observationOps, promoteMemoryEdits, promoteSnapshots }
}

/** Verifies `propose`, `corroborate`, and `promote` observation ops against active + same-batch forgotten guards. */
export async function filterGuardedObservationOps(
  db: ReturnType<typeof openDatabase>,
  ops: readonly ObservationCommitOp[],
  visibleObservations: readonly MemoryObservationRecord[],
  deps: { channel: MemoryGuardChannel; shutdown: AbortSignal; vault?: Pick<VaultStore, 'status'> },
  options: {
    redact: (text: string) => string
    productSessionId?: string
    sameBatchGuards?: ReadonlyArray<{ id: string; text: string }>
    sameBatchDigests?: ReadonlySet<string>
    sameBatchGuardTexts?: readonly string[]
    onDrop?: (reason: MemoryPipelineDropReason, count?: number) => void
  },
): Promise<{ ops: ObservationCommitOp[]; blockedObservationIds: Set<string>; blockedPromoteOperationIds: Set<string> }> {
  if (!ops.length) {
    return { ops: [], blockedObservationIds: new Set(), blockedPromoteOperationIds: new Set() }
  }
  const visibleById = new Map(visibleObservations.map((obs) => [obs.id, obs]))
  const candidates: GuardTextCandidate[] = []

  for (const op of ops) {
    if (op.op === 'propose') {
      const scope = stripDeferredBudgetMarker(op.scopeNote)
      candidates.push({
        id: op.opId,
        bucket: op.bucket,
        text: op.draftFact,
        ...(scope ? { extraTexts: [scope] } : {}),
      })
      continue
    }
    const existing = visibleById.get(op.observationId)
    if (!existing) continue
    if (op.op === 'corroborate') {
      const extraTexts: string[] = []
      const existingScope = stripDeferredBudgetMarker(existing.scopeNote)
      if (existingScope) extraTexts.push(existingScope)
      if (op.draftFact) extraTexts.push(op.draftFact)
      const opScope = stripDeferredBudgetMarker(op.scopeNote)
      if (opScope) extraTexts.push(opScope)
      candidates.push({
        id: op.opId,
        bucket: existing.bucket,
        text: existing.draftFact,
        ...(extraTexts.length > 0 && { extraTexts }),
      })
      continue
    }
    // promote
    const existingScope = stripDeferredBudgetMarker(existing.scopeNote)
    candidates.push({
      id: op.opId,
      bucket: existing.bucket,
      text: existing.draftFact,
      ...(existingScope ? { extraTexts: [existingScope] } : {}),
    })
  }

  const res = await checkTextsAgainstForgottenGuards(db, candidates, deps, options)
  const blockedObservationIds = new Set<string>()
  const blockedPromoteOperationIds = new Set<string>()
  const surviving: ObservationCommitOp[] = []

  for (const op of ops) {
    if (res.blockedIds.has(op.opId)) {
      if (op.op !== 'propose') blockedObservationIds.add(op.observationId)
      if (op.op === 'promote') blockedPromoteOperationIds.add(op.memoryOperationId)
    } else {
      surviving.push(op)
    }
  }
  return { ops: surviving, blockedObservationIds, blockedPromoteOperationIds }
}

/** Fail-closed guard verification for Radar `pendingObservation` writes (including any linked prior observation text). */
export async function verifyPendingRadarObservations(
  db: ReturnType<typeof openDatabase>,
  pendingList: ReadonlyArray<{
    key: string
    pending: PendingRadarObservationInput
    existingObservation?: Pick<MemoryObservationRecord, 'draftFact' | 'scopeNote'> | null
  }>,
  deps: { channel: MemoryGuardChannel; shutdown: AbortSignal; vault?: Pick<VaultStore, 'status'> },
  options: {
    redact: (text: string) => string
    snapshotForgetRevision: number
    onDrop?: (reason: MemoryPipelineDropReason, count?: number) => void
  },
): Promise<
  | { status: 'ok'; allowedKeys: Set<string> }
  | { status: 'verification_unavailable'; reason: MemoryGuardUnavailableCause | 'guard_forget_revision_stale' }
> {
  if (!pendingList.length) return { status: 'ok', allowedKeys: new Set() }
  if (deps.vault?.status().status === 'locked') {
    return { status: 'verification_unavailable', reason: 'vault_locked' }
  }
  const latestRev = latestForgetRevision(db)
  const lockedRev = readLockedForgetRevisionFromKv(db)
  if (latestRev > options.snapshotForgetRevision || options.snapshotForgetRevision < lockedRev) {
    return { status: 'verification_unavailable', reason: 'guard_forget_revision_stale' }
  }

  const candidates: GuardTextCandidate[] = pendingList.map((item) => {
    const extraTexts: string[] = []
    const pendingScope = stripDeferredBudgetMarker(item.pending.scopeNote)
    if (pendingScope) extraTexts.push(pendingScope)
    if (item.existingObservation?.draftFact) extraTexts.push(item.existingObservation.draftFact)
    const existingScope = stripDeferredBudgetMarker(item.existingObservation?.scopeNote)
    if (existingScope) extraTexts.push(existingScope)
    return {
      id: item.key,
      bucket: item.pending.bucket,
      text: item.pending.draftFact,
      ...(extraTexts.length > 0 && { extraTexts }),
    }
  })

  try {
    const res = await checkTextsAgainstForgottenGuards(db, candidates, deps, {
      redact: options.redact,
      onDrop: options.onDrop,
    })
    const allowedKeys = new Set(
      pendingList.filter((item) => !res.blockedIds.has(item.key)).map((item) => item.key),
    )
    return { status: 'ok', allowedKeys }
  } catch (error) {
    if (error instanceof MemoryGuardVerificationUnavailable) {
      return { status: 'verification_unavailable', reason: error.causeKind }
    }
    if (error instanceof VaultError && error.code === 'vault_locked') {
      return { status: 'verification_unavailable', reason: 'vault_locked' }
    }
    throw error
  }
}
