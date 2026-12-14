import type { openDatabase } from '../db/database.ts'
import { modelArmStats } from '../db/model-arm-stats.ts'
import type { ModelArm } from '../db/model-arm-stats.ts'
import { isFastModelFamily, isGeminiModel, isOrchestratorModel, isStrongModelFamily, isSyntheticTestModelId } from '../model-catalog.ts'

export { isFastModelFamily, isOrchestratorModel, isStrongModelFamily }

export type RoutingContext = {
  complexityScore: number
  multimodal: boolean
  desktop: boolean
  preferredArm?: ModelArm & { recommended?: boolean }
  preferredThoughtLevel?: string
}

const effortFallbackOrder: Record<string, readonly string[]> = {
  low: ['low', 'minimal', 'medium'],
  medium: ['medium', 'high', 'low'],
  high: ['high', 'deep', 'max', 'medium'],
  max: ['max', 'xhigh', 'high', 'deep', 'medium'],
}
export type CandidateArm = ModelArm & { multimodal?: boolean; desktop?: boolean; quotaPressure?: number; costPressure?: number }

export function seededRandom(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return (state + 0.5) / 4294967296
  }
}

function gammaSample(shape: number, random: () => number): number {
  const uniform = () => Math.max(Number.EPSILON, random())
  if (shape < 1) return gammaSample(shape + 1, random) * uniform() ** (1 / shape)
  const d = shape - 1 / 3
  const c = 1 / Math.sqrt(9 * d)
  for (;;) {
    const normal = Math.sqrt(-2 * Math.log(uniform())) * Math.cos(2 * Math.PI * uniform())
    const root = 1 + c * normal
    if (root <= 0) continue
    const v = root ** 3
    const u = uniform()
    if (u < 1 - 0.0331 * normal ** 4 || Math.log(u) < 0.5 * normal ** 2 + d * (1 - v + Math.log(v))) return d * v
  }
}

export function supportsTask(arm: Pick<CandidateArm, 'multimodal' | 'desktop'>, context: RoutingContext) {
  return !(context.multimodal && arm.multimodal === false) && !(context.desktop && arm.desktop === false)
}

export function complexityTier(score: number): 'low' | 'medium' | 'high' {
  if (score < 0.35) return 'low'
  if (score >= 0.6) return 'high'
  return 'medium'
}

function isHeavyweightModel(modelId: string) {
  return /carbon/iu.test(modelId)
}

type Tier = ReturnType<typeof complexityTier>

// Each column is an independent adjustment for the same thought level.
type TierDeltas = Record<Tier, number>
const geminiThoughtPriors = new Map<string, TierDeltas>([
  ['minimal', { low: 0.75, medium: 0.40, high: -0.55 }],
  ['low',     { low: 0.75, medium: 0.40, high: -0.55 }],
  ['medium',  { low: 0.35, medium: 0.65, high: 0.85 }],
  ['high',    { low: -0.50, medium: -0.55, high: 0.35 }],
  ['deep',    { low: 0, medium: 0, high: 0.35 }],
  ['max',     { low: -0.50, medium: -0.55, high: 0.15 }],
  ['xhigh',   { low: -0.50, medium: -0.55, high: -0.45 }],
  ['none',    { low: 0, medium: 0, high: -0.55 }],
  ['off',     { low: 0, medium: 0, high: -0.55 }],
])

function geminiFamilyPrior(model: string, tier: Tier, thought: string) {
  if (isOrchestratorModel(model)) return -0.60
  if (isHeavyweightModel(model)) return tier === 'high' ? -0.45 : -0.50
  if (isFastModelFamily(model)) return tier === 'high' ? -0.35 : 0.45
  if (!isStrongModelFamily(model)) return 0
  // At high complexity the posterior draw spans up to 2.0 utility points.
  // Favor the medium pairing while preserving high/max for models without medium.
  if (tier === 'high') return thought === 'medium' ? 1.05 : 0.50
  return tier === 'low' ? -0.35 : -0.25
}

function fallbackThoughtPrior(thought: string, tier: Tier) {
  if (tier === 'high') {
    if (thought === 'medium') return 0.36
    if (thought === 'high' || thought === 'deep') return 0.14
    if (thought === 'max' || thought === 'xhigh') return 0.06
    if (['low', 'minimal', 'none', 'off'].includes(thought)) return -0.25
  } else if (tier === 'low') {
    if (thought === 'low' || thought === 'minimal') return 0.3
    if (thought === 'medium') return 0.18
    if (['high', 'max', 'xhigh'].includes(thought)) return -0.22
  } else {
    if (thought === 'medium') return 0.2
    if (thought === 'low') return 0.05
    if (thought === 'high') return 0.06
  }
  return 0
}

function coldStartPrior(arm: CandidateArm, complexity: number, sampleCount: number) {
  const weight = 1 / (1 + sampleCount * 0.5)
  const tier = complexityTier(complexity)
  const thought = arm.thoughtLevel.trim().toLowerCase()
  const delta = /gemini/iu.test(arm.modelId)
    ? (geminiThoughtPriors.get(thought)?.[tier] ?? 0) + geminiFamilyPrior(arm.modelId, tier, thought)
    : fallbackThoughtPrior(thought, tier)
  return delta * weight
}

export class AdaptiveModelRouter {
  private readonly db: ReturnType<typeof openDatabase>
  private readonly random: () => number

  constructor(db: ReturnType<typeof openDatabase>, random: () => number = Math.random) {
    this.db = db
    this.random = random
  }

  choose(candidates: CandidateArm[], context: RoutingContext, now = Date.now()) {
    const supported = candidates.filter((arm) =>
      supportsTask(arm, context) && (arm.quotaPressure ?? 0) < 1 && !isOrchestratorModel(arm.modelId),
    )
    const gemini = supported.filter((arm) => isGeminiModel(arm.modelId))
    const pool = gemini.length ? gemini : supported.filter((arm) => isSyntheticTestModelId(arm.modelId))
    const ranked = pool.map((arm) => ({ arm, stats: modelArmStats(this.db, arm) }))
    const available = ranked.filter(({ stats }) => stats.cooldown_until_ms <= now)
    if (!available.length) {
      return ranked.reduce<typeof ranked[number] | undefined>((soonest, entry) =>
        !soonest || entry.stats.cooldown_until_ms < soonest.stats.cooldown_until_ms ? entry : soonest, undefined)?.arm
    }
    const c = Math.max(0, Math.min(1, context.complexityScore))
    const recommendedMatches = context.preferredArm?.recommended
      ? available.filter(({ arm, stats }) =>
        arm.modelId === context.preferredArm!.modelId
        && (!context.preferredArm!.thoughtLevel || arm.thoughtLevel === context.preferredArm!.thoughtLevel)
        && stats.consecutive_429 === 0
        && (arm.quotaPressure ?? 0) < 0.85,
      )
      : []
    const effortMatches = (() => {
      if (recommendedMatches.length > 0 || !context.preferredThoughtLevel) return []
      const wanted = context.preferredThoughtLevel.trim().toLowerCase()
      if (!wanted) return []
      const healthy = available.filter(({ arm, stats }) =>
        stats.consecutive_429 === 0 && (arm.quotaPressure ?? 0) < 0.85,
      )
      for (const candidate of effortFallbackOrder[wanted] ?? [wanted]) {
        const matched = healthy.filter(({ arm }) => arm.thoughtLevel.trim().toLowerCase() === candidate)
        if (matched.length > 0) return matched
      }
      return []
    })()
    const selectionPool = recommendedMatches.length > 0
      ? recommendedMatches
      : effortMatches.length > 0
        ? effortMatches
        : available
    let best: CandidateArm | undefined
    let bestUtility = -Infinity
    for (const { arm, stats } of selectionPool) {
      const a = gammaSample(stats.alpha, this.random)
      const b = gammaSample(stats.beta, this.random)
      const sticky = context.preferredArm && context.preferredArm.modelId === arm.modelId
        && (!context.preferredArm.thoughtLevel || context.preferredArm.thoughtLevel === arm.thoughtLevel)
        && stats.consecutive_429 === 0 ? 0.08 : 0
      const quota = Math.min(0.9, Math.max(0, arm.quotaPressure ?? 0))
      const cost = Math.min(0.9, Math.max(0, arm.costPressure ?? 0))
      const utility = (0.55 + 1.45 * c) * a / (a + b) - (1.15 - c) * Math.min(1, stats.latency_ema_ms / 60_000)
        - (0.65 - 0.3 * c) * quota - (0.32 - 0.14 * c) * cost + sticky + coldStartPrior(arm, c, stats.sample_count)
      if (utility > bestUtility) {
        best = arm
        bestUtility = utility
      }
    }
    return best
  }
}
