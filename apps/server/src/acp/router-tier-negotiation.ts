import type { SessionRouter } from './session-config.ts'
import { autoRoutableModelIds } from '../model-catalog.ts'

export type ModelTier = 'neon' | 'hydrogen'
export type RouterFallback = 'model_unreported' | 'model_not_offered' | 'effort_not_offered'

export function routerTierPreferences(tier: ModelTier, overrides?: { model?: string; thought?: string }) {
  return {
    tier, model: overrides?.model ?? 'gemini-4-' + tier,
    thought: overrides?.thought ?? (tier === 'neon' ? 'medium' : 'low'),
  }
}

export function negotiateRouterModel(preferences: ReturnType<typeof routerTierPreferences>, fallback: RouterFallback[]): SessionRouter {
  return async ({ initial, selectModel, confirmArm }) => {
    const models = initial.modelConfig?.options ?? []
    if (!models.length && !initial.model) {
      fallback.push('model_unreported')
      return
    }
    const rawOffered = initial.modelConfig
      ? models.map(({ value }) => value)
      : [initial.model].filter((id): id is string => Boolean(id))
    const offered = autoRoutableModelIds(rawOffered)
    const preferred = offered.find((id) => id === preferences.model)
    if (!preferred) fallback.push('model_not_offered')
    if (!offered.length) throw new Error('router_config_unconfirmed')
    const family = preferences.tier === 'hydrogen' ? /(?:hydrogen|flash|lite)/iu : /(?:neon|pro|carbon)/iu
    const candidates = new Set([preferred, ...offered.filter((id) => family.test(id)), ...offered])
    for (const modelId of candidates) {
      if (!modelId) continue
      const offer = await selectModel(modelId)
      if (!offer) continue
      const effort = offer.thoughtLevelConfig?.options.find(({ value, name }) =>
        [value, name].some((label) => label.toLowerCase() === preferences.thought.toLowerCase()))?.value
      if (!await confirmArm({ modelId, thoughtLevel: effort ?? offer.thoughtLevel ?? '' })) continue
      if (!effort && offer.thoughtLevel !== preferences.thought) fallback.push('effort_not_offered')
      return
    }
    throw new Error('router_config_unconfirmed')
  }
}
