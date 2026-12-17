import { defaultBackgroundNeonTimeoutMs } from '../acp/model-tier-channel.ts'
import { normalizeChatSuppressionFingerprint } from '../db/ambient-watch-chat.ts'
import { cleanWatchTitle } from '../db/ambient-watch.ts'
import { getAmbientGrant, readChatRadarDecisionRevision } from '../db/ambient.ts'
import {
  chatImplicitRecencyMs,
  chatMaxEvidencePerCandidate,
  collectChatDreamCorpus,
  commitChatFastWatches,
  commitChatForgetSweep,
  commitChatRadarDream,
  expireStaleChatCandidates,
  hasChatRadarPendingCorpus,
  hasForgetSuppression,
  hasPendingChatForgetSweep,
  listActiveChatCandidates,
  listActiveGuardsForChatSweep,
  listActiveMemoryItemsForChatRadar,
  listExistingWatchesForChatDream,
  listFastWindowContext,
  listRecentChatDismissals,
  readPendingChatForgetSweep,
} from '../db/chat-dream-radar.ts'
import type {
  ChatCandidateCommitItem,
  ChatDismissalRecord,
  ChatDreamBasis,
  ChatRadarSnapshot,
  ChatWatchResolution,
  ExistingChatDreamWatch,
  ResolvedChatWatchPlan,
} from '../db/chat-dream-radar.ts'
import { namesPrivateRepository } from '../db/ambient-repositories.ts'
import { limitBytes } from '../db/context-text.ts'
import type { openDatabase } from '../db/database.ts'
import { latestForgetRevision } from '../db/memory-forget-chain.ts'
import { readMemory } from '../db/memory-items.ts'
import type { Review } from '../db/memory-review.ts'
import type { MemoryEdit } from '../db/memory-write.ts'
import { CHAT_AMBIENT_GRANT_ID, chatDreamRadarSchemaAvailable } from '../db/migration-chat-dream-radar.ts'
import { readState } from '../db/runtime-state.ts'
import { memoryBucket } from '../memory-format.ts'
import { formatSemanticCalendarDate } from '../observability-types.ts'
import { projectAmbientText, safeSearchText } from './ambient-public-data.ts'
import { planPublicSearch, publicEntityKind } from './ambient-query.ts'
import {
  chatDismissReaskPrompt,
  chatDismissReaskSchema,
  chatDreamPrompt,
  chatFastExtractPrompt,
  chatFastExtractSchema,
  chatFastGatePrompt,
  chatFastGateSchema,
  chatForgetSweepPrompt,
  chatForgetSweepSchema,
  chatRadarDreamReplySchema,
} from './chat-dream-prompts.ts'
import {
  InvalidMemoryReply,
  MemoryModelUnavailable,
  MemoryPreempted,
  memoryInference,
  redacted,
} from './memory-reviewer.ts'
import type { MemoryInference } from './memory-reviewer.ts'
import { filterGuardedEdits } from './memory-unlearn-guard.ts'
import type { z } from 'zod'

export type ChatDreamDeps = MemoryInference & {
  onAmbientChanged?: () => void
  publishMemory?: (memory: ReturnType<typeof readMemory>) => void
}

function readHeldDreamLeaseToken(db: ReturnType<typeof openDatabase>, now: number): number | undefined {
  const token = Number(readState(db, 'memory_dream_lease_token') ?? 0)
  const until = Number(readState(db, 'memory_dream_lease_until_ms') ?? 0)
  return token > 0 && until > now ? token : undefined
}

function validatePublicWatchPlan(
  db: ReturnType<typeof openDatabase>,
  redact: (text: string) => string,
  input: {
    entityKind: z.infer<typeof publicEntityKind>
    publicSearchQuery: string
    title: string
    anchor: string
    watchKind?: ResolvedChatWatchPlan['kind']
    mergeIntoWatchId?: string
    linkToWatchId?: string
    linkReason?: string
  },
  existingWatches: readonly ExistingChatDreamWatch[],
): ResolvedChatWatchPlan | undefined {
  const query = input.publicSearchQuery.trim()
  if (!query || redact(query) !== query || !safeSearchText(query) || namesPrivateRepository(db, query)) {
    return undefined
  }
  const plan = planPublicSearch(input.entityKind, query)
  if (!plan?.publicSearchQuery) return undefined
  if (
    redact(plan.publicSearchQuery) !== plan.publicSearchQuery
    || redact(plan.resolvedPublicQuery) !== plan.resolvedPublicQuery
    || !safeSearchText(plan.entityId)
    || namesPrivateRepository(db, plan.entityId)
  ) {
    return undefined
  }
  const cleanTitle = cleanWatchTitle(projectAmbientText(input.title, redact))
  if (!cleanTitle || cleanTitle.includes('[已隐藏]') || cleanTitle.includes('[链接已隐藏]')) {
    return undefined
  }
  const cleanAnchor = projectAmbientText(input.anchor, redact).replace(/\s+/gu, ' ').trim()
  if (!cleanAnchor) return undefined

  let mergeIntoWatchId = input.mergeIntoWatchId
  let linkToWatchId = input.linkToWatchId
  if (mergeIntoWatchId) {
    const target = existingWatches.find((w) => w.id === mergeIntoWatchId)
    if (!target) {
      mergeIntoWatchId = undefined
    } else if (target.connectorKind !== 'chat') {
      linkToWatchId ??= target.id
      mergeIntoWatchId = undefined
    }
  }
  if (linkToWatchId) {
    const extTarget = existingWatches.find((w) => w.id === linkToWatchId && w.connectorKind !== 'chat')
    if (!extTarget) linkToWatchId = undefined
  }
  const linkReason = linkToWatchId && input.linkReason
    ? projectAmbientText(input.linkReason, redact).replace(/\s+/gu, ' ').trim().slice(0, 240)
    : undefined

  return {
    kind: input.watchKind ?? 'unanswered_question',
    title: cleanTitle.slice(0, 160),
    userContextAnchor: cleanAnchor.slice(0, 1200),
    entityKind: plan.entityKind,
    entityId: plan.entityId,
    queryTemplate: plan.queryTemplate,
    resolvedPublicQuery: plan.resolvedPublicQuery,
    publicSearchQuery: plan.publicSearchQuery,
    ...(mergeIntoWatchId && { mergeIntoWatchId }),
    ...(linkToWatchId && { linkToWatchId }),
    ...(linkReason && { linkReason }),
  }
}

function findMatchingDismissal(
  plan: ResolvedChatWatchPlan,
  dismissals: readonly ChatDismissalRecord[],
): ChatDismissalRecord | undefined {
  const normQuery = normalizeChatSuppressionFingerprint(plan.publicSearchQuery ?? plan.entityId)
  const normEntityId = normalizeChatSuppressionFingerprint(plan.entityId)
  const normEntityKey = normalizeChatSuppressionFingerprint(`${plan.entityKind}:${normEntityId}`)
  const normTitle = normalizeChatSuppressionFingerprint(plan.title)
  return dismissals.find((d) => {
    if (normQuery && (d.fingerprint === normQuery || d.entityKey === normQuery)) return true
    if (normEntityId && d.fingerprint === normEntityId) return true
    if (normEntityKey && d.entityKey === normEntityKey) return true
    if (normTitle && d.titleHint && normalizeChatSuppressionFingerprint(d.titleHint) === normTitle) return true
    return false
  })
}

function watchHitsForgetSuppression(db: ReturnType<typeof openDatabase>, plan: ResolvedChatWatchPlan): boolean {
  const entityKey = `${plan.entityKind}:${normalizeChatSuppressionFingerprint(plan.entityId)}`
  return hasForgetSuppression(db, plan.publicSearchQuery ?? plan.entityId, entityKey)
    || hasForgetSuppression(db, plan.title, null)
}

async function confirmDismissedReasks(
  deps: ChatDreamDeps,
  checks: readonly {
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
      topicKey: c.topicKey,
      title: redact(c.title),
      dismissedAtMs: c.dismissedAtMs,
    })),
    humanMessages: checks.flatMap((c) =>
      c.humanMessages.map((m) => ({
        topicKey: c.topicKey,
        id: m.id,
        text: redact(m.text),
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
  return new Set(result.reaskedTopics)
}

async function filterWatchPlansAgainstForgetGuards(
  db: ReturnType<typeof openDatabase>,
  deps: ChatDreamDeps,
  plans: readonly { key: string; plan: ResolvedChatWatchPlan }[],
  memoryEdits: readonly MemoryEdit[],
  snapshotForgetRevision: number,
  productSessionId?: string,
): Promise<{
  allowedWatchKeys: Set<string>
  guardedMemoryEdits: MemoryEdit[]
}> {
  const watchKeyByFactKey = new Map<string, string>()
  const syntheticEdits: MemoryEdit[] = plans.map((item, idx) => {
    const factKey = `__chat_watch_guard_${idx}`
    watchKeyByFactKey.set(factKey, item.key)
    return {
      op: 'add',
      bucket: 'memory',
      category: 'ongoing_fact',
      factKey,
      content: `${item.plan.title} — ${item.plan.publicSearchQuery ?? item.plan.entityId}`,
    }
  })
  const allEdits = [...memoryEdits, ...syntheticEdits]
  if (allEdits.length === 0) {
    return { allowedWatchKeys: new Set(plans.map((p) => p.key)), guardedMemoryEdits: [] }
  }
  if (latestForgetRevision(db) > snapshotForgetRevision) {
    return { allowedWatchKeys: new Set(), guardedMemoryEdits: [] }
  }
  const surviving = await filterGuardedEdits(db, allEdits, deps, {
    redact: (text) => redacted(deps, (r) => r(text)),
    productSessionId,
  })
  const allowedWatchKeys = new Set<string>()
  const guardedMemoryEdits: MemoryEdit[] = []
  for (const edit of surviving) {
    if ('factKey' in edit && edit.factKey && watchKeyByFactKey.has(edit.factKey)) {
      allowedWatchKeys.add(watchKeyByFactKey.get(edit.factKey)!)
    } else {
      guardedMemoryEdits.push(edit)
    }
  }
  return { allowedWatchKeys, guardedMemoryEdits }
}

function resolveValidResolutions(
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

function mergedCandidateQualifies(params: {
  basis: ChatDreamBasis
  mergedEvidenceIds: readonly string[]
  mergedEpisodeKeys: readonly string[]
  lastEvidenceAtMs: number
  now: number
  mergeIntoWatchId?: string
}): boolean {
  switch (params.basis) {
    case 'explicit_tracking_request':
    case 'fast_unresolved_issue':
      return params.mergedEvidenceIds.length >= 1
    case 'deep_single_episode_investigation':
      return params.mergedEvidenceIds.length >= 3
    case 'independent_recurring_interest':
      return params.mergedEpisodeKeys.length >= 2 && params.lastEvidenceAtMs >= params.now - chatImplicitRecencyMs
    case 'existing_watch_reinforcement':
      return Boolean(params.mergeIntoWatchId) && params.mergedEvidenceIds.length >= 1
  }
}

export async function sweepForgottenChatRadar(
  db: ReturnType<typeof openDatabase>,
  deps: ChatDreamDeps,
): Promise<'clean' | 'deferred' | 'swept'> {
  if (!chatDreamRadarSchemaAvailable(db) || !hasPendingChatForgetSweep(db)) return 'clean'
  const pending = readPendingChatForgetSweep(db)
  if (!pending || (pending.watches.length === 0 && pending.candidates.length === 0)) return 'clean'
  if (deps.vault.status().status === 'locked') return 'deferred'

  const guards = listActiveGuardsForChatSweep(db)
  if (guards.length === 0) {
    const safeWatches = pending.watches.filter((w) => w.guardCheckedForgetRevision >= pending.lockedForgetRevision)
    const safeCandidates = pending.candidates.filter((c) => c.guardCheckedForgetRevision >= pending.lockedForgetRevision)
    if (safeWatches.length === 0 && safeCandidates.length === 0) return 'deferred'
    const committed = commitChatForgetSweep(db, {
      expectedForgetRevision: pending.forgetRevision,
      matchedWatchIds: [],
      matchedCandidateIds: [],
      checkedWatchIds: safeWatches.map((w) => w.id),
      checkedCandidateIds: safeCandidates.map((c) => c.id),
      now: deps.now(),
    })
    if (committed === 'stale') return 'deferred'
    deps.onAmbientChanged?.()
    return 'swept'
  }

  const payload = redacted(deps, (redact) => ({
    guards: guards
      .map((g) => ({ id: g.id, text: redact(g.redactedGuardText).trim() }))
      .filter((g) => Boolean(g.text)),
    watches: pending.watches.map((w) => ({
      id: w.id,
      title: redact(w.title),
      anchor: redact(w.anchor),
      entityKind: w.entityKind,
      entityId: redact(w.entityId),
      ...(w.publicSearchQuery && { publicSearchQuery: redact(w.publicSearchQuery) }),
    })),
    candidates: pending.candidates.map((c) => ({
      id: c.id,
      title: redact(c.title),
      anchor: redact(c.anchor),
      ...(c.entityId && { entityId: redact(c.entityId) }),
      ...(c.publicSearchQuery && { publicSearchQuery: redact(c.publicSearchQuery) }),
    })),
  }))
  if (payload.guards.length === 0) return 'deferred'

  let reply: z.infer<typeof chatForgetSweepSchema>
  try {
    reply = await memoryInference(
      deps,
      'hydrogen',
      chatForgetSweepPrompt,
      payload,
      chatForgetSweepSchema,
      undefined,
      'memory_dream',
    )
  } catch (error) {
    if (error instanceof MemoryPreempted || error instanceof MemoryModelUnavailable || error instanceof InvalidMemoryReply) {
      return 'deferred'
    }
    throw error
  }

  const validWatchIds = new Set(pending.watches.map((w) => w.id))
  const validCandidateIds = new Set(pending.candidates.map((c) => c.id))
  const matchedWatchIds = [...new Set(reply.matchedWatchIds.filter((id) => validWatchIds.has(id)))]
  const matchedCandidateIds = [...new Set(reply.matchedCandidateIds.filter((id) => validCandidateIds.has(id)))]
  const committed = commitChatForgetSweep(db, {
    expectedForgetRevision: pending.forgetRevision,
    matchedWatchIds,
    matchedCandidateIds,
    checkedWatchIds: pending.watches.map((w) => w.id),
    checkedCandidateIds: pending.candidates.map((c) => c.id),
    now: deps.now(),
  })
  if (committed === 'stale') return 'deferred'
  deps.onAmbientChanged?.()
  return 'swept'
}

export async function runChatRadarDream(
  db: ReturnType<typeof openDatabase>,
  deps: ChatDreamDeps,
): Promise<number> {
  if (!chatDreamRadarSchemaAvailable(db)) return 0
  for (let attempt = 0; attempt < 2; attempt++) {
    const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)
    if (!grant?.enabled) return 0

    const now = deps.now()
    if (!hasChatRadarPendingCorpus(db)) {
      expireStaleChatCandidates(db, now)
      return 0
    }

    const groups = collectChatDreamCorpus(db, now, deps.semanticTimeZone)
    if (groups.length === 0) return 0

    const snapshot: ChatRadarSnapshot = {
      chatGrantGeneration: grant.grantGeneration,
      forgetRevision: latestForgetRevision(db),
      decisionRevision: readChatRadarDecisionRevision(db),
      memoryRevision: listActiveMemoryItemsForChatRadar(db).revision,
      dreamLeaseToken: readHeldDreamLeaseToken(db, now),
      groups,
    }

    const nonEmptyGroups = groups.filter((g) => g.messages.length > 0)
    if (nonEmptyGroups.length === 0) {
      commitChatRadarDream(db, snapshot, {
        candidates: [],
        memoryEdits: [],
        resolutions: [],
        now,
        redact: (t) => t,
      })
      return 0
    }

    const activeCandidates = listActiveChatCandidates(db, now)
    const existingWatches = listExistingWatchesForChatDream(db, now)
    const recentDismissals = listRecentChatDismissals(db, now)
    const activeMemory = listActiveMemoryItemsForChatRadar(db).items
    const semanticDate = formatSemanticCalendarDate((deps.semanticNow ?? deps.now)(), deps.semanticTimeZone)

    const payload = redacted(deps, (redact) => ({
      date: semanticDate,
      sessions: nonEmptyGroups.map((g) => ({
        sessionId: g.sessionId,
        kind: g.title === null ? 'primary' : 'thread',
        title: redact(g.title ?? ''),
        messages: g.messages.map((m) => ({
          id: m.id,
          date: m.date,
          episodeKey: m.episodeKey,
          human: redact(m.human),
          ...(m.precedingAssistant && { precedingAssistant: limitBytes(redact(m.precedingAssistant), 800) }),
          ...(m.replyAssistant && { replyAssistant: limitBytes(redact(m.replyAssistant), 400) }),
        })),
      })),
      activeCandidates: activeCandidates.map((c) => ({
        topicKey: c.topicKey,
        title: redact(c.title),
        anchor: redact(c.anchor),
        entityKind: c.entityKind,
        entityId: c.entityId ? redact(c.entityId) : null,
        publicSearchQuery: c.publicSearchQuery ? redact(c.publicSearchQuery) : null,
        evidenceCount: c.evidenceMessageIds.length,
        episodeCount: c.episodeKeys.length,
      })),
      existingWatches: existingWatches.map((w) => ({
        id: w.id,
        connectorKind: w.connectorKind,
        origin: w.origin,
        title: redact(w.title),
        entityKind: w.entityKind,
        entityId: redact(w.entityId),
        ...(w.publicSearchQuery && { publicSearchQuery: redact(w.publicSearchQuery) }),
        anchor: limitBytes(redact(w.anchor), 320),
      })),
      activeMemory: activeMemory.map((m) => ({
        category: m.category,
        content: redact(m.content),
      })),
      recentDismissals: recentDismissals.map((d) => ({
        title: redact(d.titleHint || d.fingerprint),
        dismissedAtDate: formatSemanticCalendarDate(d.createdAtMs, deps.semanticTimeZone),
      })),
    }))

    const rawReply = await memoryInference(
      deps,
      'neon',
      chatDreamPrompt,
      payload,
      chatRadarDreamReplySchema,
      undefined,
      'memory_dream',
      { timeoutMs: defaultBackgroundNeonTimeoutMs },
    )

    const msgById = new Map(nonEmptyGroups.flatMap((g) => g.messages.map((m) => [m.id, m])))
    const validMsgIds = new Set(msgById.keys())
    const activeCandByKey = new Map(activeCandidates.map((c) => [normalizeChatSuppressionFingerprint(c.topicKey), c]))

    type PreparedCandidate = {
      item: ChatCandidateCommitItem
      memoryEdit?: MemoryEdit
      dismissCheck?: {
        topicKey: string
        title: string
        dismissedAtMs: number
        humanMessages: Array<{ id: string; text: string }>
      }
    }

    const prepared = redacted(deps, (redact): PreparedCandidate[] => {
      const results: PreparedCandidate[] = []
      for (const upsert of rawReply.candidateUpserts) {
        const evidenceIds = [...new Set(upsert.evidenceMessageIds.filter((id) => validMsgIds.has(id)))]
          .slice(0, chatMaxEvidencePerCandidate)
        if (evidenceIds.length === 0) continue

        const normKey = normalizeChatSuppressionFingerprint(upsert.topicKey)
        const prior = activeCandByKey.get(normKey)
        const mergedEvidenceIds = [...new Set([...(prior?.evidenceMessageIds ?? []), ...evidenceIds])]
          .slice(-chatMaxEvidencePerCandidate)
        const newEpisodeKeys = evidenceIds.map((id) => msgById.get(id)!.episodeKey)
        const mergedEpisodeKeys = [...new Set([...(prior?.episodeKeys ?? []), ...newEpisodeKeys])]
        const lastEvidenceAtMs = Math.max(
          prior?.lastEvidenceAtMs ?? 0,
          ...evidenceIds.map((id) => msgById.get(id)!.createdAtMs),
        )

        const cleanTitle = cleanWatchTitle(projectAmbientText(upsert.title, redact))
        const cleanAnchor = projectAmbientText(upsert.anchor, redact).replace(/\s+/gu, ' ').trim()
        if (!cleanTitle || !cleanAnchor) continue
        if (hasForgetSuppression(db, cleanTitle, upsert.entityId ? `${upsert.entityKind ?? 'topic'}:${upsert.entityId}` : null)) {
          continue
        }

        let watchPlan: ResolvedChatWatchPlan | undefined
        if (upsert.shouldTrackPublicWatch && upsert.entityKind && upsert.publicSearchQuery) {
          watchPlan = validatePublicWatchPlan(db, redact, {
            entityKind: upsert.entityKind,
            publicSearchQuery: upsert.publicSearchQuery,
            title: cleanTitle,
            anchor: cleanAnchor,
            watchKind: upsert.watchKind,
            mergeIntoWatchId: upsert.mergeIntoWatchId,
            linkToWatchId: upsert.linkToWatchId,
            linkReason: upsert.linkReason,
          }, existingWatches)
        }

        if (watchPlan && watchHitsForgetSuppression(db, watchPlan)) {
          watchPlan = undefined
        }

        let dismissCheck: PreparedCandidate['dismissCheck']
        if (watchPlan) {
          const matchedDismiss = findMatchingDismissal(watchPlan, recentDismissals)
          if (matchedDismiss) {
            const newerMessages = evidenceIds
              .map((id) => msgById.get(id)!)
              .filter((m) => m.createdAtMs > matchedDismiss.createdAtMs)
              .map((m) => ({ id: m.id, text: m.human }))
            if (upsert.basis === 'explicit_tracking_request' && newerMessages.length > 0) {
              dismissCheck = {
                topicKey: normKey,
                title: watchPlan.title,
                dismissedAtMs: matchedDismiss.createdAtMs,
                humanMessages: newerMessages,
              }
            } else {
              watchPlan = undefined
            }
          }
        }

        const qualifies = mergedCandidateQualifies({
          basis: upsert.basis,
          mergedEvidenceIds,
          mergedEpisodeKeys,
          lastEvidenceAtMs,
          now,
          mergeIntoWatchId: watchPlan?.mergeIntoWatchId ?? upsert.mergeIntoWatchId,
        })

        let memoryEdit: MemoryEdit | undefined
        if (qualifies && upsert.shouldSaveInterestMemory && upsert.memoryFact) {
          const cleanFact = redact(upsert.memoryFact).trim()
          if (cleanFact && !cleanFact.includes('[已隐藏]')) {
            const category = upsert.memoryCategory ?? 'ongoing_fact'
            const bucket = upsert.memoryBucket ?? memoryBucket(category)
            memoryEdit = {
              op: 'add',
              bucket,
              category,
              content: cleanFact.slice(0, 500),
              sourceMessageIds: mergedEvidenceIds,
            }
          }
        }

        results.push({
          item: {
            topicKey: normKey,
            title: cleanTitle.slice(0, 160),
            anchor: cleanAnchor.slice(0, 1200),
            entityKind: watchPlan?.entityKind ?? upsert.entityKind,
            entityId: watchPlan?.entityId ?? (upsert.entityId ? redact(upsert.entityId) : null),
            publicSearchQuery: watchPlan?.publicSearchQuery ?? null,
            basis: upsert.basis,
            evidenceMessageIds: evidenceIds,
            shouldSaveInterestMemory: upsert.shouldSaveInterestMemory,
            shouldTrackPublicWatch: Boolean(watchPlan) && upsert.shouldTrackPublicWatch,
            watchPlan,
          },
          memoryEdit,
          dismissCheck,
        })
      }
      return results
    })

    const dismissChecks = prepared.map((p) => p.dismissCheck).filter((c): c is NonNullable<typeof c> => Boolean(c))
    const reasked = await confirmDismissedReasks(deps, dismissChecks)
    for (const entry of prepared) {
      if (entry.dismissCheck && !reasked.has(entry.dismissCheck.topicKey)) {
        entry.item.shouldTrackPublicWatch = false
        entry.item.watchPlan = undefined
      }
    }

    const watchPlansToGuard = prepared
      .filter((p) => p.item.shouldTrackPublicWatch && p.item.watchPlan)
      .map((p) => ({ key: p.item.topicKey, plan: p.item.watchPlan! }))
    const rawMemoryEdits = prepared
      .map((p) => p.memoryEdit)
      .filter((e): e is MemoryEdit => Boolean(e))

    const { allowedWatchKeys, guardedMemoryEdits } = await filterWatchPlansAgainstForgetGuards(
      db,
      deps,
      watchPlansToGuard,
      rawMemoryEdits,
      snapshot.forgetRevision,
    )

    const finalCandidates = prepared
      .filter((p) => {
        if (p.item.shouldTrackPublicWatch && !allowedWatchKeys.has(p.item.topicKey)) {
          return false
        }
        return true
      })
      .map((p) => p.item)

    const resolutions = resolveValidResolutions(rawReply.resolutions, validMsgIds, existingWatches)

    const commitRes = redacted(deps, (redact) => commitChatRadarDream(db, snapshot, {
      candidates: finalCandidates,
      memoryEdits: guardedMemoryEdits,
      resolutions,
      now: deps.now(),
      redact,
    }))

    if (commitRes.status === 'stale') {
      const liveGrant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)
      if (attempt === 0 && liveGrant?.enabled && latestForgetRevision(db) === snapshot.forgetRevision) {
        continue
      }
      return 0
    }

    if (commitRes.watchesCreated + commitRes.watchesMerged + commitRes.watchesResolved > 0) {
      deps.onAmbientChanged?.()
    }
    if (commitRes.memoriesApplied > 0) {
      deps.publishMemory?.(readMemory(db))
    }
    return commitRes.watchesCreated + commitRes.watchesMerged + commitRes.watchesResolved + commitRes.memoriesApplied
  }
  return 0
}

export async function runChatFastReview(
  db: ReturnType<typeof openDatabase>,
  window: Review,
  deps: ChatDreamDeps,
): Promise<number> {
  if (!chatDreamRadarSchemaAvailable(db) || window.messages.length === 0) return 0
  const grant = getAmbientGrant(db, CHAT_AMBIENT_GRANT_ID)
  if (!grant?.enabled) return 0

  const now = deps.now()
  const snapshot = {
    chatGrantGeneration: grant.grantGeneration,
    forgetRevision: latestForgetRevision(db),
    decisionRevision: readChatRadarDecisionRevision(db),
  }

  const sessionId = window.job.session_id
  const fastCtx = listFastWindowContext(db, sessionId, window.messages, deps.semanticTimeZone)
  const existingWatches = listExistingWatchesForChatDream(db, now)
  const recentDismissals = listRecentChatDismissals(db, now)

  const gateAndExtractInput = redacted(deps, (redact) => ({
    messages: window.messages.map((m) => {
      const ctx = fastCtx.get(m.id)
      return {
        id: m.id,
        date: ctx?.date ?? formatSemanticCalendarDate(m.createdAtMs, deps.semanticTimeZone),
        episodeKey: ctx?.episodeKey ?? sessionId,
        human: redact(m.text),
        ...(ctx?.precedingAssistant && { precedingAssistant: limitBytes(redact(ctx.precedingAssistant), 800) }),
        ...(m.reply && { reply: limitBytes(redact(m.reply), 400) }),
      }
    }),
    existingWatches: existingWatches.map((w) => ({
      id: w.id,
      connectorKind: w.connectorKind,
      origin: w.origin,
      title: redact(w.title),
      entityKind: w.entityKind,
      entityId: redact(w.entityId),
      ...(w.publicSearchQuery && { publicSearchQuery: redact(w.publicSearchQuery) }),
      anchor: limitBytes(redact(w.anchor), 320),
    })),
    recentDismissals: recentDismissals.map((d) => ({
      title: redact(d.titleHint || d.fingerprint),
      dismissedAtDate: formatSemanticCalendarDate(d.createdAtMs, deps.semanticTimeZone),
    })),
  }))

  const gateRes = await memoryInference(
    deps,
    'hydrogen',
    chatFastGatePrompt,
    gateAndExtractInput,
    chatFastGateSchema,
    sessionId,
    'memory_review',
  )
  if (gateRes.decision === 'skip') return 0

  const extractRes = await memoryInference(
    deps,
    'neon',
    chatFastExtractPrompt,
    gateAndExtractInput,
    chatFastExtractSchema,
    sessionId,
    'memory_review',
    { timeoutMs: defaultBackgroundNeonTimeoutMs },
  )

  const msgById = new Map(window.messages.map((m) => [m.id, m]))
  const validMsgIds = new Set(msgById.keys())

  type PreparedFastWatch = {
    topicKey: string
    plan: ResolvedChatWatchPlan
    evidenceMessageIds: string[]
    lastEvidenceAtMs: number
    episodeKeys: string[]
    dismissCheck?: {
      topicKey: string
      title: string
      dismissedAtMs: number
      humanMessages: Array<{ id: string; text: string }>
    }
  }

  const prepared = redacted(deps, (redact): PreparedFastWatch[] => {
    const out: PreparedFastWatch[] = []
    for (const item of extractRes.watches) {
      const evidenceIds = [...new Set(item.evidenceMessageIds.filter((id) => validMsgIds.has(id)))]
        .slice(0, chatMaxEvidencePerCandidate)
      if (evidenceIds.length === 0) continue
      const plan = validatePublicWatchPlan(db, redact, item, existingWatches)
      if (!plan || watchHitsForgetSuppression(db, plan)) continue

      const normKey = normalizeChatSuppressionFingerprint(item.topicKey)
      const matchedDismiss = findMatchingDismissal(plan, recentDismissals)
      let dismissCheck: PreparedFastWatch['dismissCheck']
      if (matchedDismiss) {
        const newer = evidenceIds
          .map((id) => msgById.get(id)!)
          .filter((m) => m.createdAtMs > matchedDismiss.createdAtMs)
          .map((m) => ({ id: m.id, text: m.text }))
        if (item.basis === 'explicit_tracking_request' && newer.length > 0) {
          dismissCheck = {
            topicKey: normKey,
            title: plan.title,
            dismissedAtMs: matchedDismiss.createdAtMs,
            humanMessages: newer,
          }
        } else {
          continue
        }
      }

      const lastEvidenceAtMs = Math.max(...evidenceIds.map((id) => msgById.get(id)!.createdAtMs))
      const episodeKeys = [...new Set(evidenceIds.map((id) => fastCtx.get(id)?.episodeKey ?? sessionId))]
      out.push({
        topicKey: normKey,
        plan,
        evidenceMessageIds: evidenceIds,
        lastEvidenceAtMs,
        episodeKeys,
        dismissCheck,
      })
    }
    return out
  })

  const dismissChecks = prepared.map((p) => p.dismissCheck).filter((c): c is NonNullable<typeof c> => Boolean(c))
  const reasked = await confirmDismissedReasks(deps, dismissChecks, sessionId)
  const afterDismiss = prepared.filter((p) => !p.dismissCheck || reasked.has(p.dismissCheck.topicKey))

  const { allowedWatchKeys } = await filterWatchPlansAgainstForgetGuards(
    db,
    deps,
    afterDismiss.map((p) => ({ key: p.topicKey, plan: p.plan })),
    [],
    snapshot.forgetRevision,
    sessionId,
  )

  const finalWatches = afterDismiss.filter((p) => allowedWatchKeys.has(p.topicKey))
  const resolutions = resolveValidResolutions(extractRes.resolutions, validMsgIds, existingWatches)
  if (finalWatches.length === 0 && resolutions.length === 0) return 0

  const commitRes = commitChatFastWatches(db, snapshot, {
    watches: finalWatches,
    resolutions,
    now: deps.now(),
  })
  if (commitRes.status === 'committed' && (commitRes.watchesCreated + commitRes.watchesMerged + commitRes.watchesResolved > 0)) {
    deps.onAmbientChanged?.()
    return commitRes.watchesCreated + commitRes.watchesMerged + commitRes.watchesResolved
  }
  return 0
}
