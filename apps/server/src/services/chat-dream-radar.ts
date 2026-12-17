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
  directGuardTextMatches,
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
  readChatRadarResumedAtMs,
  readLockedForgetRevision,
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

type ChatGuardTarget = {
  key: string
  isWatch: boolean
  title: string
  anchor: string
  entityKind?: string | null
  entityId?: string | null
  publicSearchQuery?: string | null
}

function targetHitsDirectGuard(target: ChatGuardTarget, guardTexts: readonly string[]): boolean {
  return directGuardTextMatches(target.title, guardTexts)
    || directGuardTextMatches(target.entityId, guardTexts)
    || directGuardTextMatches(target.publicSearchQuery, guardTexts)
    || directGuardTextMatches(target.anchor, guardTexts)
}

async function filterWatchPlansAgainstForgetGuards(
  db: ReturnType<typeof openDatabase>,
  deps: ChatDreamDeps,
  targets: readonly ChatGuardTarget[],
  memoryEdits: readonly { key: string; edit: MemoryEdit }[],
  snapshotForgetRevision: number,
  productSessionId?: string,
): Promise<{
  allowedKeys: Set<string>
  guardedMemoryEdits: MemoryEdit[]
}> {
  if (targets.length === 0 && memoryEdits.length === 0) {
    return { allowedKeys: new Set(), guardedMemoryEdits: [] }
  }
  if (latestForgetRevision(db) > snapshotForgetRevision) {
    return { allowedKeys: new Set(), guardedMemoryEdits: [] }
  }
  const guards = listActiveGuardsForChatSweep(db)
  const lockedForgetRevision = readLockedForgetRevision(db)
  if (deps.vault.status().status === 'locked' && (lockedForgetRevision > 0 || guards.length > 0)) {
    return { allowedKeys: new Set(), guardedMemoryEdits: [] }
  }

  let guardedByKey = memoryEdits.slice()
  if (memoryEdits.length > 0) {
    try {
      const surviving = await filterGuardedEdits(db, memoryEdits.map((m) => m.edit), deps, {
        redact: (text) => redacted(deps, (r) => r(text)),
        productSessionId,
      })
      const survivingSet = new Set(surviving)
      guardedByKey = memoryEdits.filter((m) => survivingSet.has(m.edit))
    } catch (error) {
      if (deps.shutdown.aborted) throw error
      guardedByKey = []
    }
  }

  if (targets.length === 0) {
    return { allowedKeys: new Set(), guardedMemoryEdits: guardedByKey.map((m) => m.edit) }
  }
  if (guards.length === 0) {
    return {
      allowedKeys: new Set(targets.map((t) => t.key)),
      guardedMemoryEdits: guardedByKey.map((m) => m.edit),
    }
  }

  const guardTexts = guards.map((g) => g.redactedGuardText)
  const remaining = targets.filter((t) => !targetHitsDirectGuard(t, guardTexts))
  if (remaining.length === 0) {
    return { allowedKeys: new Set(), guardedMemoryEdits: [] }
  }

  const payload = redacted(deps, (redact) => ({
    guards: guards
      .map((g) => ({ id: g.id, text: redact(g.redactedGuardText).trim() }))
      .filter((g) => Boolean(g.text)),
    watches: remaining.filter((t) => t.isWatch).map((w) => ({
      id: w.key,
      title: redact(w.title),
      anchor: redact(w.anchor),
      ...(w.entityKind && { entityKind: w.entityKind }),
      ...(w.entityId && { entityId: redact(w.entityId) }),
      ...(w.publicSearchQuery && { publicSearchQuery: redact(w.publicSearchQuery) }),
    })),
    candidates: remaining.filter((t) => !t.isWatch).map((c) => ({
      id: c.key,
      title: redact(c.title),
      anchor: redact(c.anchor),
      ...(c.entityId && { entityId: redact(c.entityId) }),
      ...(c.publicSearchQuery && { publicSearchQuery: redact(c.publicSearchQuery) }),
    })),
    exchanges: [],
  }))
  if (payload.guards.length === 0) {
    return { allowedKeys: new Set(), guardedMemoryEdits: [] }
  }

  let reply: z.infer<typeof chatForgetSweepSchema>
  try {
    reply = await memoryInference(
      deps,
      'hydrogen',
      chatForgetSweepPrompt,
      payload,
      chatForgetSweepSchema,
      productSessionId,
      productSessionId ? 'memory_review' : 'memory_dream',
    )
  } catch (error) {
    if (deps.shutdown.aborted) throw error
    return { allowedKeys: new Set(), guardedMemoryEdits: [] }
  }

  const blocked = new Set([...reply.matchedWatchIds, ...reply.matchedCandidateIds])
  const allowedKeys = new Set(remaining.filter((t) => !blocked.has(t.key)).map((t) => t.key))
  return {
    allowedKeys,
    guardedMemoryEdits: guardedByKey.filter((m) => allowedKeys.has(m.key)).map((m) => m.edit),
  }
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
  if (!pending || (pending.watches.length === 0 && pending.candidates.length === 0 && pending.exchanges.length === 0)) return 'clean'
  if (deps.vault.status().status === 'locked') return 'deferred'

  const guards = listActiveGuardsForChatSweep(db)
  if (guards.length === 0) {
    const safeWatches = pending.watches.filter((w) => w.guardCheckedForgetRevision >= pending.lockedForgetRevision)
    const safeCandidates = pending.candidates.filter((c) => c.guardCheckedForgetRevision >= pending.lockedForgetRevision)
    const recallSafe = pending.recallSweepRevision >= pending.lockedForgetRevision
    if (safeWatches.length === 0 && safeCandidates.length === 0 && (!recallSafe || pending.exchanges.length === 0)) {
      return 'deferred'
    }
    const committed = commitChatForgetSweep(db, {
      expectedForgetRevision: pending.forgetRevision,
      matchedWatchIds: [],
      matchedCandidateIds: [],
      matchedExchangeIds: [],
      checkedWatchIds: safeWatches.map((w) => w.id),
      checkedCandidateIds: safeCandidates.map((c) => c.id),
      checkedExchanges: recallSafe,
      forgetEventAtMs: pending.forgetEventAtMs,
      now: deps.now(),
    })
    if (committed === 'stale') return 'deferred'
    deps.onAmbientChanged?.()
    return 'swept'
  }

  const guardTexts = guards.map((g) => g.redactedGuardText)
  const directWatchMatches = new Set(
    pending.watches
      .filter((w) => directGuardTextMatches(w.title, guardTexts) || directGuardTextMatches(w.entityId, guardTexts)
        || directGuardTextMatches(w.publicSearchQuery, guardTexts) || directGuardTextMatches(w.anchor, guardTexts))
      .map((w) => w.id),
  )
  const directCandMatches = new Set(
    pending.candidates
      .filter((c) => directGuardTextMatches(c.title, guardTexts) || directGuardTextMatches(c.entityId, guardTexts)
        || directGuardTextMatches(c.publicSearchQuery, guardTexts) || directGuardTextMatches(c.anchor, guardTexts))
      .map((c) => c.id),
  )
  const directExchangeMatches = new Set(
    pending.exchanges
      .filter((e) => directGuardTextMatches(e.userExcerpt, guardTexts) || directGuardTextMatches(e.assistantExcerpt, guardTexts))
      .map((e) => e.userMessageId),
  )

  const uncheckedWatches = pending.watches.filter((w) => !directWatchMatches.has(w.id))
  const uncheckedCandidates = pending.candidates.filter((c) => !directCandMatches.has(c.id))
  const uncheckedExchanges = pending.exchanges.filter((e) => !directExchangeMatches.has(e.userMessageId))

  let modelWatchMatches: string[] = []
  let modelCandMatches: string[] = []
  let modelExchangeMatches: string[] = []
  if (uncheckedWatches.length > 0 || uncheckedCandidates.length > 0 || uncheckedExchanges.length > 0) {
    const payload = redacted(deps, (redact) => ({
      guards: guards
        .map((g) => ({ id: g.id, text: redact(g.redactedGuardText).trim() }))
        .filter((g) => Boolean(g.text)),
      watches: uncheckedWatches.map((w) => ({
        id: w.id,
        title: redact(w.title),
        anchor: redact(w.anchor),
        entityKind: w.entityKind,
        entityId: redact(w.entityId),
        ...(w.publicSearchQuery && { publicSearchQuery: redact(w.publicSearchQuery) }),
      })),
      candidates: uncheckedCandidates.map((c) => ({
        id: c.id,
        title: redact(c.title),
        anchor: redact(c.anchor),
        ...(c.entityId && { entityId: redact(c.entityId) }),
        ...(c.publicSearchQuery && { publicSearchQuery: redact(c.publicSearchQuery) }),
      })),
      exchanges: uncheckedExchanges.map((e) => ({
        id: e.userMessageId,
        user: limitBytes(redact(e.userExcerpt), 600),
        assistant: limitBytes(redact(e.assistantExcerpt), 600),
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
    modelWatchMatches = reply.matchedWatchIds
    modelCandMatches = reply.matchedCandidateIds
    modelExchangeMatches = reply.matchedExchangeIds
  }

  const validWatchIds = new Set(pending.watches.map((w) => w.id))
  const validCandidateIds = new Set(pending.candidates.map((c) => c.id))
  const validExchangeIds = new Set(pending.exchanges.map((e) => e.userMessageId))
  const matchedWatchIds = [...new Set([...directWatchMatches, ...modelWatchMatches.filter((id) => validWatchIds.has(id))])]
  const matchedCandidateIds = [...new Set([...directCandMatches, ...modelCandMatches.filter((id) => validCandidateIds.has(id))])]
  const matchedExchangeIds = [...new Set([...directExchangeMatches, ...modelExchangeMatches.filter((id) => validExchangeIds.has(id))])]
  const committed = commitChatForgetSweep(db, {
    expectedForgetRevision: pending.forgetRevision,
    matchedWatchIds,
    matchedCandidateIds,
    matchedExchangeIds,
    checkedWatchIds: pending.watches.map((w) => w.id),
    checkedCandidateIds: pending.candidates.map((c) => c.id),
    checkedExchanges: true,
    forgetEventAtMs: pending.forgetEventAtMs,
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

        const qualifies = mergedCandidateQualifies({
          basis: upsert.basis,
          mergedEvidenceIds,
          mergedEpisodeKeys,
          lastEvidenceAtMs,
          now,
          mergeIntoWatchId: watchPlan?.mergeIntoWatchId ?? upsert.mergeIntoWatchId,
        })

        const category = upsert.memoryCategory ?? 'ongoing_fact'
        const memoryEligible = qualifies || category === 'preference' || category === 'user_profile'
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
        key: p.item.topicKey,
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
      .map((p) => ({ key: p.item.topicKey, edit: p.memoryEdit }))

    const { allowedKeys, guardedMemoryEdits } = await filterWatchPlansAgainstForgetGuards(
      db,
      deps,
      guardTargets,
      keyMemoryEdits,
      snapshot.forgetRevision,
    )

    const finalCandidates = prepared
      .filter((p) => allowedKeys.has(p.item.topicKey))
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
      key: p.topicKey,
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

  const finalWatches = afterDismiss.filter((p) => allowedKeys.has(p.topicKey))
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
