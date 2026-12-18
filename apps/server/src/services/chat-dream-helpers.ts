import type { MemoryCategory, MemoryItem } from '@hachimi/protocol'
import type { z } from 'zod'
import { chatDreamHumanClipBytes, computeSessionEpisodeKeys } from '../db/chat-dream-corpus.ts'
import type {
  ChatDismissalRecord,
  ChatDreamCorpusGroup,
  ChatInterestCandidateRecord,
  ExistingChatDreamWatch,
} from '../db/chat-dream-corpus.ts'
import type { ChatWatchResolution } from '../db/chat-dream-watch-write.ts'
import { limitBytes, limitBytesHeadTail } from '../db/context-text.ts'
import { watchAnchorMaxBytes } from '../db/watch-anchor-merge.ts'
import type { openDatabase } from '../db/database.ts'
import type { MemoryObservationRecord, PendingRadarObservationInput } from '../db/memory-observations.ts'
import type { MemoryEdit } from '../db/memory-write.ts'
import { memoryBucket } from '../memory-format.ts'
import type { MemoryBucket, MemoryTier } from '../memory-format.ts'
import {
  isEffectiveRedactedGuardText,
  recordClippedHumanMessages,
  recordTelemetryDrop,
} from '../memory-pipeline-telemetry.ts'
import type {
  AttemptTelemetryBuffer,
  MemoryGuardUnavailableCause,
  MemoryPipelineStopReason,
} from '../memory-pipeline-telemetry.ts'
import { formatSemanticCalendarDate } from '../observability-types.ts'
import { VaultError } from '../security/vault-store.ts'
import {
  chatDismissReaskPrompt,
  chatDismissReaskSchema,
  chatDreamCandidateUpsertSchema,
  chatRadarDreamReplySchema,
} from './chat-dream-prompts.ts'
import { formatObservationsForRadarReadOnly } from './memory-observations.ts'
import { memoryInference, redacted } from './memory-reviewer.ts'
import type { MemoryInference } from './memory-reviewer.ts'

export type ParsedCandidateUpsert = z.infer<typeof chatDreamCandidateUpsertSchema>

export function mapObservationGuardFailure(reason: MemoryGuardUnavailableCause | 'guard_forget_revision_stale'): {
  emitReason: string
  stopReason: MemoryPipelineStopReason
} {
  if (reason === 'guard_preempted') return { emitReason: 'preempted', stopReason: 'preempted' }
  if (reason === 'guard_model_unavailable') return { emitReason: 'model_unavailable', stopReason: 'unavailable' }
  if (reason === 'guard_invalid_reply') return { emitReason: 'invalid_reply', stopReason: 'deferred' }
  if (reason === 'guard_unreadable') return { emitReason: 'guards_unreadable', stopReason: 'deferred' }
  if (reason === 'guard_forget_revision_stale') return { emitReason: 'forget_revision_stale', stopReason: 'deferred' }
  return { emitReason: 'vault_locked', stopReason: 'deferred' }
}

export function resolveCandidateEpisodeMap(
  db: ReturnType<typeof openDatabase>,
  evidenceIds: readonly string[],
  msgById: ReadonlyMap<string, { episodeKey: string }>,
  priorEpisodeKeys: readonly string[],
  sessionCache: Map<string, Map<string, { episodeKey: string; date: string }>>,
  semanticTimeZone?: string,
): Map<string, string> {
  const episodeByMessageId = new Map<string, string>()
  const sessionStmt = db.prepare('SELECT session_id FROM messages WHERE id = ?')
  for (const id of evidenceIds) {
    const current = msgById.get(id)
    if (current) {
      episodeByMessageId.set(id, current.episodeKey)
      continue
    }
    const row = sessionStmt.get(id) as { session_id?: string } | undefined
    if (row?.session_id) {
      let epMap = sessionCache.get(row.session_id)
      if (!epMap) {
        epMap = computeSessionEpisodeKeys(db, row.session_id, semanticTimeZone)
        sessionCache.set(row.session_id, epMap)
      }
      const ep = epMap.get(id)
      if (ep) {
        episodeByMessageId.set(id, ep.episodeKey)
        continue
      }
    }
    if (priorEpisodeKeys.length === 1) {
      episodeByMessageId.set(id, priorEpisodeKeys[0]!)
    }
  }
  return episodeByMessageId
}

export function isVaultLockedError(error: unknown): boolean {
  return error instanceof VaultError && error.code === 'vault_locked'
}

export function clipRedactedHumanText(
  redactedText: string,
  buffer?: AttemptTelemetryBuffer,
): string {
  if (Buffer.byteLength(redactedText) <= chatDreamHumanClipBytes) return redactedText
  recordClippedHumanMessages(buffer, 1)
  return limitBytesHeadTail(redactedText, chatDreamHumanClipBytes, 0.5)
}

export async function confirmDismissedReasks(
  deps: MemoryInference,
  checks: readonly {
    opId: string
    topicKey: string
    title: string
    dismissedAtMs: number
    humanMessages: Array<{ id: string; text: string }>
  }[],
  productSessionId?: string,
): Promise<Set<string>> {
  if (checks.length === 0) return new Set()
  const payload = redacted(deps, (redact) => ({
    candidates: checks.map((c) => ({
      opId: c.opId,
      topicKey: c.opId,
      title: redact(c.title),
      dismissedAtMs: c.dismissedAtMs,
    })),
    humanMessages: checks.flatMap((c) =>
      c.humanMessages.map((m) => ({
        opId: c.opId,
        topicKey: c.opId,
        id: m.id,
        text: limitBytesHeadTail(redact(m.text), chatDreamHumanClipBytes, 0.5),
      }))),
  }))
  const result = await memoryInference(
    deps,
    'hydrogen',
    chatDismissReaskPrompt,
    payload,
    chatDismissReaskSchema,
    productSessionId,
    productSessionId ? 'memory_review' : 'memory_dream',
  )
  const validOpIds = new Set(checks.map((c) => c.opId))
  return new Set(result.reaskedTopics.filter((id) => validOpIds.has(id)))
}

export function resolveValidResolutions(
  rawResolutions: ReadonlyArray<z.infer<typeof chatRadarDreamReplySchema>['resolutions'][number]>,
  validMessageIds: ReadonlySet<string>,
  existingWatches: readonly ExistingChatDreamWatch[],
): ChatWatchResolution[] {
  const chatWatchIds = new Set(existingWatches.filter((w) => w.connectorKind === 'chat').map((w) => w.id))
  const resolved: ChatWatchResolution[] = []
  const seen = new Set<string>()
  for (const item of rawResolutions) {
    if (!chatWatchIds.has(item.watchId) || seen.has(item.watchId)) continue
    const evidenceMessageIds = [...new Set(item.evidenceMessageIds.filter((id) => validMessageIds.has(id)))]
    if (evidenceMessageIds.length === 0) continue
    seen.add(item.watchId)
    resolved.push({ watchId: item.watchId, basis: 'explicit_resolution', evidenceMessageIds })
  }
  return resolved
}

export type ChatRadarDreamPayloadInput = {
  deps: MemoryInference
  semanticDate: string
  nonEmptyGroups: readonly ChatDreamCorpusGroup[]
  visibleCandidates: ReadonlyArray<ChatInterestCandidateRecord & { candidateId?: string }>
  existingWatches: readonly ExistingChatDreamWatch[]
  activeMemory: readonly (MemoryItem & { tier?: MemoryTier })[]
  recentDismissals: readonly ChatDismissalRecord[]
  provisionalObservations?: readonly MemoryObservationRecord[]
  buffer?: AttemptTelemetryBuffer
}

export function buildChatRadarDreamPayload(input: ChatRadarDreamPayloadInput) {
  return redacted(input.deps, (redact) => {
    const provisionalObservations = input.provisionalObservations?.length
      ? formatObservationsForRadarReadOnly(input.provisionalObservations, redact)
      : []
    return {
      date: input.semanticDate,
      sessions: input.nonEmptyGroups.map((g) => ({
        sessionId: g.sessionId,
        kind: g.title === null ? 'primary' : 'thread',
        title: redact(g.title ?? ''),
        messages: g.messages.map((m) => ({
          id: m.id,
          date: m.date,
          episodeKey: m.episodeKey,
          human: clipRedactedHumanText(redact(m.human), input.buffer),
          ...(m.precedingAssistant && { precedingAssistant: limitBytes(redact(m.precedingAssistant), 800) }),
          ...(m.replyAssistant && { replyAssistant: limitBytes(redact(m.replyAssistant), 400) }),
        })),
      })),
      activeCandidates: input.visibleCandidates.map((c) => ({
        candidateId: c.candidateId ?? c.id,
        topicKey: c.topicKey,
        status: c.status,
        title: redact(c.title),
        anchor: redact(c.anchor),
        entityKind: c.entityKind,
        entityId: c.entityId ? redact(c.entityId) : null,
        publicSearchQuery: c.publicSearchQuery ? redact(c.publicSearchQuery) : null,
        evidenceCount: c.evidenceMessageIds.length,
        episodeCount: c.episodeKeys.length,
      })),
      existingWatches: input.existingWatches.map((w) => ({
        id: w.id,
        connectorKind: w.connectorKind,
        origin: w.origin,
        title: redact(w.title),
        entityKind: w.entityKind,
        entityId: redact(w.entityId),
        ...(w.publicSearchQuery && { publicSearchQuery: redact(w.publicSearchQuery) }),
        anchor: limitBytes(redact(w.anchor), watchAnchorMaxBytes),
      })),
      activeMemory: input.activeMemory.map((m) => ({
        handle: m.handle ?? m.id,
        bucket: m.bucket ?? memoryBucket(m.category),
        category: m.category,
        ...(m.tier === 'archival' && { tier: 'archival' as const }),
        content: redact(m.content),
      })),
      recentDismissals: input.recentDismissals.map((d) => ({
        title: redact(d.titleHint || d.fingerprint),
        dismissedAtDate: formatSemanticCalendarDate(d.createdAtMs, input.deps.semanticTimeZone),
      })),
      ...(provisionalObservations.length > 0 && { provisionalObservations }),
    }
  })
}

/** Resolves a Radar candidate's memory intent into either a formal `MemoryEdit` or a provisional `PendingRadarObservationInput`. */
export function resolveRadarMemoryAction(params: {
  opId: string
  upsert: ParsedCandidateUpsert & { memoryTier?: MemoryTier }
  activeMemByRef: ReadonlyMap<string, MemoryItem & { tier?: MemoryTier }>
  mergedEvidenceIds: string[]
  rawEvidenceIds: string[]
  qualifies: boolean
  hasValidOrDismissedWatchIntent: boolean
  linkedObservation?: Pick<MemoryObservationRecord, 'bucket' | 'sourceMessageIds'> | null
  cleanAnchor?: string
  redact: (text: string) => string
  buffer: AttemptTelemetryBuffer
}): { memoryEdit?: MemoryEdit; pendingObservation?: PendingRadarObservationInput } {
  const {
    opId, upsert, activeMemByRef, mergedEvidenceIds, rawEvidenceIds,
    qualifies, hasValidOrDismissedWatchIntent, linkedObservation, cleanAnchor, redact, buffer,
  } = params
  if (upsert.memoryOpInvalid) {
    recordTelemetryDrop(buffer, 'memory_write_invalid_content_or_category')
    return {}
  }
  if (upsert.memoryTargetsInvalid) {
    recordTelemetryDrop(buffer, 'memory_write_invalid_or_stale_target')
    return {}
  }
  const op = upsert.memoryOp ?? 'add'
  if (upsert.memoryTier === 'archival') {
    recordTelemetryDrop(buffer, 'memory_write_invalid_content_or_category')
    return {}
  }
  let targetBucket: MemoryBucket
  let targetCategory: MemoryCategory
  let targetHandles: string[] = []
  let promotesArchival = false

  if (op === 'add') {
    if (upsert.memoryTargets && upsert.memoryTargets.length > 0) {
      recordTelemetryDrop(buffer, 'memory_write_invalid_or_stale_target')
      return {}
    }
    targetCategory = upsert.memoryCategory ?? 'ongoing_fact'
    targetBucket = upsert.memoryBucket ?? memoryBucket(targetCategory)
    if (memoryBucket(targetCategory) !== targetBucket) {
      recordTelemetryDrop(buffer, 'memory_write_invalid_content_or_category')
      return {}
    }
  } else {
    const targets = upsert.memoryTargets ?? []
    if (op === 'reinforce' ? targets.length !== 1 : targets.length < 1 || targets.length > 4) {
      recordTelemetryDrop(buffer, 'memory_write_invalid_or_stale_target')
      return {}
    }
    const uniqueTargets = [...new Set(targets)]
    const matchedItems: Array<MemoryItem & { tier?: MemoryTier }> = []
    for (const ref of uniqueTargets) {
      const item = activeMemByRef.get(ref)
      if (!item) {
        recordTelemetryDrop(buffer, 'memory_write_invalid_or_stale_target')
        return {}
      }
      matchedItems.push(item)
    }
    const matchedBuckets = new Set(matchedItems.map((m) => m.bucket ?? memoryBucket(m.category)))
    if (matchedBuckets.size !== 1) {
      recordTelemetryDrop(buffer, 'memory_write_invalid_or_stale_target')
      return {}
    }
    targetBucket = [...matchedBuckets][0]!
    if (upsert.memoryBucket && upsert.memoryBucket !== targetBucket) {
      recordTelemetryDrop(buffer, 'memory_write_invalid_content_or_category')
      return {}
    }
    targetCategory = op === 'reinforce'
      ? matchedItems[0]!.category
      : (upsert.memoryCategory ?? matchedItems[0]!.category)
    if (memoryBucket(targetCategory) !== targetBucket) {
      recordTelemetryDrop(buffer, 'memory_write_invalid_content_or_category')
      return {}
    }
    targetHandles = matchedItems.map((m) => m.handle ?? m.id)
    promotesArchival = op === 'replace' && (
      upsert.memoryTier === 'core'
      || matchedItems.some((m) => m.tier === 'archival')
    )
  }

  const memoryEligible =
    qualifies
    || !hasValidOrDismissedWatchIntent
    || targetCategory === 'preference'
    || targetCategory === 'user_profile'
    || targetCategory === 'response_style'

  if (!memoryEligible) {
    if (op === 'add' && targetCategory === 'ongoing_fact') {
      const cleanFact = upsert.memoryFact ? redact(upsert.memoryFact).trim() : ''
      if (
        !cleanFact
        || cleanFact === '[forgotten]'
        || cleanFact.includes('[已隐藏]')
        || Array.from(cleanFact).length > 500
        || !isEffectiveRedactedGuardText(cleanFact)
      ) {
        recordTelemetryDrop(buffer, 'memory_fact_empty_or_redacted')
        return {}
      }
      const rawScope = (cleanAnchor ?? (upsert.anchor ? redact(upsert.anchor) : '')).replace(/\s+/gu, ' ').trim()
      const scopeNote = rawScope ? Array.from(rawScope).slice(0, 240).join('') : null
      return {
        pendingObservation: {
          kind: 'ongoing_fact',
          bucket: 'memory',
          draftFact: cleanFact,
          scopeNote,
        },
      }
    }
    recordTelemetryDrop(buffer, 'memory_ineligible_unqualified_watch')
    return {}
  }

  const matchingLinkedObs = linkedObservation && linkedObservation.bucket === targetBucket
    ? linkedObservation
    : null
  const hasLinkedObs = Boolean(matchingLinkedObs && matchingLinkedObs.sourceMessageIds.length > 0)
  const effectiveSources = hasLinkedObs
    ? [...new Set([...matchingLinkedObs!.sourceMessageIds, ...mergedEvidenceIds])]
    : mergedEvidenceIds
  const effectiveRawSources = hasLinkedObs
    ? [...new Set([...matchingLinkedObs!.sourceMessageIds, ...rawEvidenceIds])]
    : rawEvidenceIds

  if (op === 'reinforce') {
    return {
      memoryEdit: {
        op: 'reinforce',
        operationId: opId,
        bucket: targetBucket,
        targets: [targetHandles[0]!],
        sourceMessageIds: effectiveSources,
        rawSourceMessageIds: effectiveRawSources,
        ...(hasLinkedObs && { trustedFullSources: true }),
      },
    }
  }

  const cleanFact = upsert.memoryFact ? redact(upsert.memoryFact).trim() : ''
  if (!cleanFact || cleanFact.includes('[已隐藏]')) {
    recordTelemetryDrop(buffer, 'memory_fact_empty_or_redacted')
    return {}
  }
  return {
    memoryEdit: op === 'replace'
      ? {
          op: 'replace',
          operationId: opId,
          bucket: targetBucket,
          category: targetCategory,
          targets: targetHandles,
          content: cleanFact.slice(0, 500),
          ...(promotesArchival && { tier: 'core' as const }),
          sourceMessageIds: effectiveSources,
          rawSourceMessageIds: effectiveRawSources,
          ...(hasLinkedObs && { trustedFullSources: true }),
        }
      : {
          op: 'add',
          operationId: opId,
          bucket: targetBucket,
          category: targetCategory,
          content: cleanFact.slice(0, 500),
          sourceMessageIds: effectiveSources,
          rawSourceMessageIds: effectiveRawSources,
          ...(hasLinkedObs && { trustedFullSources: true }),
        },
  }
}
