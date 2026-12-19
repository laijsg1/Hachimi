export const chatImplicitRecencyMs = 14 * 86_400_000

export type ChatDreamBasis =
  | 'explicit_tracking_request'
  | 'fast_unresolved_issue'
  | 'deep_single_episode_investigation'
  | 'independent_recurring_interest'
  | 'existing_watch_reinforcement'

export function maxMessagesInSingleEpisode(
  evidenceIds: readonly string[],
  episodeByMessageId: ReadonlyMap<string, string>,
): number {
  const counts = new Map<string, number>()
  let maxCount = 0
  for (const id of evidenceIds) {
    const ep = episodeByMessageId.get(id)
    if (!ep) continue
    const next = (counts.get(ep) ?? 0) + 1
    counts.set(ep, next)
    if (next > maxCount) maxCount = next
  }
  return maxCount
}

export function passesChatPromotionBasis(params: {
  basis: ChatDreamBasis
  evidenceIds: readonly string[]
  episodeKeys: readonly string[]
  episodeByMessageId?: ReadonlyMap<string, string>
  lastEvidenceAtMs: number
  now: number
  mergeIntoWatchId?: string
}): boolean {
  switch (params.basis) {
    case 'explicit_tracking_request':
    case 'fast_unresolved_issue':
      return params.evidenceIds.length >= 1
    case 'deep_single_episode_investigation':
      return params.episodeByMessageId
        ? maxMessagesInSingleEpisode(params.evidenceIds, params.episodeByMessageId) >= 3
        : params.episodeKeys.length === 1 && params.evidenceIds.length >= 3
    case 'independent_recurring_interest':
      return params.episodeKeys.length >= 2 && params.lastEvidenceAtMs >= params.now - chatImplicitRecencyMs
    case 'existing_watch_reinforcement':
      return Boolean(params.mergeIntoWatchId) && params.evidenceIds.length >= 1
  }
}
