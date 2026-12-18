import type { z } from 'zod'
import { normalizeChatSuppressionFingerprint } from '../db/ambient-watch-chat.ts'
import { cleanWatchTitle } from '../db/ambient-watch.ts'
import { namesPrivateRepository } from '../db/ambient-repositories.ts'
import { hasForgetSuppression } from '../db/chat-dream-radar.ts'
import type {
  ChatDismissalRecord,
  ExistingChatDreamWatch,
  ResolvedChatWatchPlan,
} from '../db/chat-dream-radar.ts'
import type { openDatabase } from '../db/database.ts'
import { projectAmbientText, safeSearchText } from './ambient-public-data.ts'
import { planPublicSearch } from './ambient-query.ts'
import type { publicEntityKind } from './ambient-query.ts'

export type PublicWatchPlanInput = {
  entityKind: z.infer<typeof publicEntityKind>
  publicSearchQuery: string
  title: string
  anchor: string
  watchKind?: ResolvedChatWatchPlan['kind']
  mergeIntoWatchId?: string
  linkToWatchId?: string
  linkReason?: string
}

export type PublicWatchPlanValidationResult =
  | { ok: true; plan: ResolvedChatWatchPlan }
  | { ok: false; reason: 'watch_plan_invalid' }

export function validatePublicWatchPlanWithReason(
  db: ReturnType<typeof openDatabase>,
  redact: (text: string) => string,
  input: PublicWatchPlanInput,
  existingWatches: readonly ExistingChatDreamWatch[],
): PublicWatchPlanValidationResult {
  const query = input.publicSearchQuery.trim()
  if (!query || redact(query) !== query || !safeSearchText(query) || namesPrivateRepository(db, query)) {
    return { ok: false, reason: 'watch_plan_invalid' }
  }
  const plan = planPublicSearch(input.entityKind, query)
  if (!plan?.publicSearchQuery) return { ok: false, reason: 'watch_plan_invalid' }
  if (
    redact(plan.publicSearchQuery) !== plan.publicSearchQuery
    || redact(plan.resolvedPublicQuery) !== plan.resolvedPublicQuery
    || !safeSearchText(plan.entityId)
    || namesPrivateRepository(db, plan.entityId)
  ) {
    return { ok: false, reason: 'watch_plan_invalid' }
  }
  const cleanTitle = cleanWatchTitle(projectAmbientText(input.title, redact))
  if (!cleanTitle || cleanTitle.includes('[已隐藏]') || cleanTitle.includes('[链接已隐藏]')) {
    return { ok: false, reason: 'watch_plan_invalid' }
  }
  const cleanAnchor = projectAmbientText(input.anchor, redact).replace(/\s+/gu, ' ').trim()
  if (!cleanAnchor) return { ok: false, reason: 'watch_plan_invalid' }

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
    ok: true,
    plan: {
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
    },
  }
}

export function validatePublicWatchPlan(
  db: ReturnType<typeof openDatabase>,
  redact: (text: string) => string,
  input: PublicWatchPlanInput,
  existingWatches: readonly ExistingChatDreamWatch[],
): ResolvedChatWatchPlan | undefined {
  const result = validatePublicWatchPlanWithReason(db, redact, input, existingWatches)
  return result.ok ? result.plan : undefined
}

export function findMatchingDismissal(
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

export function watchHitsForgetSuppression(
  db: ReturnType<typeof openDatabase>,
  plan: ResolvedChatWatchPlan,
): boolean {
  const entityKey = `${plan.entityKind}:${normalizeChatSuppressionFingerprint(plan.entityId)}`
  return hasForgetSuppression(db, plan.publicSearchQuery ?? plan.entityId, entityKey)
    || hasForgetSuppression(db, plan.title, null)
}
