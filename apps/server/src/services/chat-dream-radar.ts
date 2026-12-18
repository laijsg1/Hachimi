import { defaultBackgroundNeonTimeoutMs } from '../acp/model-tier-channel.ts'
import { normalizeChatSuppressionFingerprint } from '../db/ambient-watch-chat.ts'
import { cleanWatchTitle } from '../db/ambient-watch.ts'
import { getAmbientGrant, readChatRadarDecisionRevision } from '../db/ambient.ts'
import {
  chatMaxEvidencePerCandidate,
  collectChatDreamCorpus,
  commitChatFastWatches,
  commitChatRadarDream,
  computeSessionEpisodeKeys,
  expireStaleChatCandidates,
  hasChatRadarPendingCorpus,
  hasForgetSuppression,
  listActiveChatCandidates,
  listActiveMemoryItemsForChatRadar,
  listExistingWatchesForChatDream,
  listFastWindowContext,
  listRecentChatDismissals,
  passesChatPromotionBasis,
  readChatRadarResumedAtMs,
} from '../db/chat-dream-radar.ts'
import type {
  ChatCandidateCommitItem,
  ChatDismissalRecord,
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
  filterWatchPlansAgainstForgetGuards,
  sweepForgottenChatRadar,
} from './chat-dream-forget-sweep.ts'
import type { ChatDreamDeps, ChatGuardTarget } from './chat-dream-forget-sweep.ts'
import {
  chatDismissReaskPrompt,
  chatDismissReaskSchema,
  chatDreamPrompt,
  chatFastExtractPrompt,
  chatFastExtractSchema,
  chatFastGatePrompt,
  chatFastGateSchema,
  chatRadarDreamReplySchema,
} from './chat-dream-prompts.ts'
import { memoryInference, redacted } from './memory-reviewer.ts'
import type { z } from 'zod'

export { sweepForgottenChatRadar }
export type { ChatDreamDeps }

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

function resolveCandidateEpisodeMap(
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
      opId: string
      item: ChatCandidateCommitItem
      memoryEdit?: MemoryEdit
      dismissCheck?: {
        topicKey: string
        title: string
        dismissedAtMs: number
        humanMessages: Array<{ id: string; text: string }>
      }
    }

    const sessionEpisodeCache = new Map<string, Map<string, { episodeKey: string; date: string }>>()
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
        if (upsert.shouldTrackPublicWatch && upsert.publicSearchQuery) {
          watchPlan = validatePublicWatchPlan(db, redact, {
            entityKind: upsert.entityKind ?? 'topic',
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

        const episodeByMessageId = resolveCandidateEpisodeMap(
          db,
          mergedEvidenceIds,
          msgById,
          prior?.episodeKeys ?? [],
          sessionEpisodeCache,
          deps.semanticTimeZone,
        )
        const qualifies = passesChatPromotionBasis({
          basis: upsert.basis,
          evidenceIds: mergedEvidenceIds,
          episodeKeys: mergedEpisodeKeys,
          episodeByMessageId,
          lastEvidenceAtMs,
          now,
          mergeIntoWatchId: watchPlan?.mergeIntoWatchId ?? upsert.mergeIntoWatchId,
        })

        const category = upsert.memoryCategory ?? 'ongoing_fact'
        const memoryEligible =
          qualifies
          || !upsert.shouldTrackPublicWatch
          || category === 'preference'
          || category === 'user_profile'
          || category === 'response_style'
        let memoryEdit: MemoryEdit | undefined
        if (memoryEligible && upsert.shouldSaveInterestMemory && upsert.memoryFact) {
          const cleanFact = redact(upsert.memoryFact).trim()
          if (cleanFact && !cleanFact.includes('[已隐藏]')) {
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
          opId: `op:${results.length}`,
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

    const guardTargets: ChatGuardTarget[] = prepared.map((p) => {
      const watchPlan = p.item.shouldTrackPublicWatch ? p.item.watchPlan : undefined
      return {
        key: p.opId,
        isWatch: Boolean(watchPlan),
        title: watchPlan?.title ?? p.item.title,
        anchor: watchPlan?.userContextAnchor ?? p.item.anchor,
        entityKind: watchPlan?.entityKind ?? p.item.entityKind,
        entityId: watchPlan?.entityId ?? p.item.entityId,
        publicSearchQuery: watchPlan?.publicSearchQuery ?? p.item.publicSearchQuery,
      }
    })
    const keyMemoryEdits = prepared
      .filter((p): p is typeof p & { memoryEdit: MemoryEdit } => Boolean(p.memoryEdit))
      .map((p) => ({ key: p.opId, edit: p.memoryEdit }))

    const { allowedKeys, guardedMemoryEdits } = await filterWatchPlansAgainstForgetGuards(
      db,
      deps,
      guardTargets,
      keyMemoryEdits,
      snapshot.forgetRevision,
    )

    const guardedEditByOpId = new Map(guardedMemoryEdits.map((m) => [m.key, m.edit]))
    const finalCandidates: ChatCandidateCommitItem[] = prepared
      .filter((p) => allowedKeys.has(p.opId))
      .map((p) => {
        const memoryEdit = guardedEditByOpId.get(p.opId)
        return memoryEdit ? { ...p.item, memoryEdit } : p.item
      })

    const resolutions = resolveValidResolutions(rawReply.resolutions, validMsgIds, existingWatches)

    const commitRes = redacted(deps, (redact) => commitChatRadarDream(db, snapshot, {
      candidates: finalCandidates,
      memoryEdits: [],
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

  const sessionId = window.job.session_id
  const wmRow = db.prepare('SELECT radar_dreamed_through_seq FROM memory_review_watermarks WHERE session_id = ?')
    .get(sessionId) as { radar_dreamed_through_seq?: number } | undefined
  const radarDreamedThroughSeq = Number(wmRow?.radar_dreamed_through_seq ?? 0)
  const resumedAtMs = readChatRadarResumedAtMs(db)
  const eligibleMessages = window.messages.filter(
    (m) => m.seq > radarDreamedThroughSeq && (resumedAtMs <= 0 || m.createdAtMs >= resumedAtMs),
  )
  if (eligibleMessages.length === 0) return 0

  const now = deps.now()
  const snapshot = {
    chatGrantGeneration: grant.grantGeneration,
    forgetRevision: latestForgetRevision(db),
    decisionRevision: readChatRadarDecisionRevision(db),
  }

  const fastCtx = listFastWindowContext(db, sessionId, eligibleMessages, deps.semanticTimeZone)
  const existingWatches = listExistingWatchesForChatDream(db, now)
  const recentDismissals = listRecentChatDismissals(db, now)

  const gateAndExtractInput = redacted(deps, (redact) => ({
    messages: eligibleMessages.map((m) => {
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

  const msgById = new Map(eligibleMessages.map((m) => [m.id, m]))
  const validMsgIds = new Set(msgById.keys())

  type PreparedFastWatch = {
    opId: string
    topicKey: string
    basis: 'explicit_tracking_request' | 'fast_unresolved_issue'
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
        opId: `op:${out.length}`,
        topicKey: normKey,
        basis: item.basis,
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

  const { allowedKeys } = await filterWatchPlansAgainstForgetGuards(
    db,
    deps,
    afterDismiss.map((p) => ({
      key: p.opId,
      isWatch: true,
      title: p.plan.title,
      anchor: p.plan.userContextAnchor,
      entityKind: p.plan.entityKind,
      entityId: p.plan.entityId,
      publicSearchQuery: p.plan.publicSearchQuery,
    })),
    [],
    snapshot.forgetRevision,
    sessionId,
  )

  const finalWatches = afterDismiss.filter((p) => allowedKeys.has(p.opId))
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
