import type { z } from 'zod'
import { normalizeChatSuppressionFingerprint } from '../db/ambient-watch-chat.ts'
import { cleanWatchTitle } from '../db/ambient-watch.ts'
import { namesPrivateRepository } from '../db/ambient-repositories.ts'
import type { CapturedAmbientPrivacy } from '../db/ambient-patrol-context.ts'
import { hasForgetSuppression, listChatWatchCasTargets } from '../db/chat-dream-radar.ts'
import type {
  ChatDismissalRecord,
  ChatWatchCasTarget,
  ExistingChatDreamWatch,
  ResolvedChatWatchPlan,
} from '../db/chat-dream-radar.ts'
import type { openDatabase } from '../db/database.ts'
import { buildAnchorRewriteCas, clampWatchAnchorBytes, watchAnchorMaxBytes } from '../db/watch-anchor-merge.ts'
import { projectAmbientText, safeSearchText } from './ambient-public-data.ts'
import { planPublicSearch } from './ambient-query.ts'
import type { publicEntityKind } from './ambient-query.ts'

export type PublicWatchPlanInput = {
  entityKind: z.infer<typeof publicEntityKind>
  publicSearchQuery: string
  title: string
  anchor: string
  watchKind?: ResolvedChatWatchPlan['kind']
  checkFirstPoll?: boolean
  mergeIntoWatchId?: string
  linkToWatchId?: string
  linkReason?: string
}

export type AnchorRewriteContext = {
  previewByWatchId?: ReadonlyMap<string, string>
  casTargetsByWatchId?: ReadonlyMap<string, ChatWatchCasTarget>
  privacy?: CapturedAmbientPrivacy
}

export type PublicWatchPlanValidationResult =
  | { ok: true; plan: ResolvedChatWatchPlan }
  | { ok: false; reason: 'watch_plan_invalid' }

/** Sanitizes a watch anchor per-line, collapsing horizontal whitespace while preserving line boundaries. */
export function sanitizeWatchAnchorLines(raw: string, redact: (text: string) => string): string {
  return projectAmbientText(raw, redact)
    .split(/\r?\n/u)
    .map((line) => line.replace(/[^\S\r\n]+/gu, ' ').trim())
    .filter(Boolean)
    .join('\n')
}

export function validatePublicWatchPlanWithReason(
  db: ReturnType<typeof openDatabase>,
  redact: (text: string) => string,
  input: PublicWatchPlanInput,
  existingWatches: readonly ExistingChatDreamWatch[],
  anchorRewriteContext?: AnchorRewriteContext,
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
  const cleanAnchor = sanitizeWatchAnchorLines(input.anchor, redact)
  if (!cleanAnchor) return { ok: false, reason: 'watch_plan_invalid' }

  let mergeIntoWatchId = input.mergeIntoWatchId
  let linkToWatchId = input.linkToWatchId
  let targetWatchIdentity: ResolvedChatWatchPlan['targetWatchIdentity']
  let expectedGrantGeneration: number | undefined
  let capturedPrivacy: CapturedAmbientPrivacy | undefined
  let anchorRewrite: ResolvedChatWatchPlan['anchorRewrite']
  if (mergeIntoWatchId) {
    const target = existingWatches.find((w) => w.id === mergeIntoWatchId)
    if (!target) {
      mergeIntoWatchId = undefined
    } else if (target.connectorKind !== 'chat') {
      linkToWatchId ??= target.id
      mergeIntoWatchId = undefined
    } else {
      const casTarget = anchorRewriteContext?.casTargetsByWatchId?.get(target.id)
        ?? listChatWatchCasTargets(db, [target.id]).get(target.id)
      capturedPrivacy = anchorRewriteContext?.privacy ?? casTarget?.privacy
      if (casTarget) {
        targetWatchIdentity = casTarget.identity
        expectedGrantGeneration = casTarget.grantGeneration
        const redactedPreviewAnchor = anchorRewriteContext?.previewByWatchId?.get(target.id)
        if (redactedPreviewAnchor !== undefined) {
          anchorRewrite = buildAnchorRewriteCas({
            eligible: true,
            directMergeWatchId: target.id,
            targetWatch: {
              id: casTarget.id,
              anchor: casTarget.anchor,
              identity: casTarget.identity,
              grantGeneration: casTarget.grantGeneration,
              privacy: capturedPrivacy ?? casTarget.privacy,
            },
            redactedPreviewAnchor,
          })
        }
      }
    }
  }
  if (linkToWatchId) {
    const extTarget = existingWatches.find((w) => w.id === linkToWatchId && w.connectorKind !== 'chat')
    if (!extTarget) linkToWatchId = undefined
  }
  const linkReason = linkToWatchId && input.linkReason
    ? projectAmbientText(input.linkReason, redact).replace(/\s+/gu, ' ').trim().slice(0, 240)
    : undefined
  const checkFirstPoll = input.checkFirstPoll === true && !mergeIntoWatchId

  return {
    ok: true,
    plan: {
      kind: input.watchKind ?? 'unanswered_question',
      title: cleanTitle.slice(0, 160),
      userContextAnchor: clampWatchAnchorBytes(cleanAnchor, 4096),
      entityKind: plan.entityKind,
      entityId: plan.entityId,
      queryTemplate: plan.queryTemplate,
      resolvedPublicQuery: plan.resolvedPublicQuery,
      publicSearchQuery: plan.publicSearchQuery,
      ...(checkFirstPoll && { checkFirstPoll: true }),
      ...(mergeIntoWatchId && { mergeIntoWatchId }),
      ...(targetWatchIdentity && { targetWatchIdentity }),
      ...(expectedGrantGeneration !== undefined && { expectedGrantGeneration }),
      ...(capturedPrivacy && { capturedPrivacy }),
      ...(anchorRewrite && { anchorRewrite }),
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
  anchorRewriteContext?: AnchorRewriteContext,
): ResolvedChatWatchPlan | undefined {
  const result = validatePublicWatchPlanWithReason(db, redact, input, existingWatches, anchorRewriteContext)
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
