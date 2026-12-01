import type { TaskBucket } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { modelArmStats } from '../db/model-arm-stats.ts'
import type { ModelArm } from '../db/model-arm-stats.ts'

export type RoutingContext = { taskBucket: TaskBucket; complexityScore: number; multimodal: boolean; desktop: boolean; preferredArm?: ModelArm }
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

const highComplexityBuckets = new Set<TaskBucket>(['web_research', 'deep_synthesis', 'multimodal_task', 'code_verify'])

export function complexityTier(score: number): 'low' | 'medium' | 'high' {
  if (score < 0.35) return 'low'
  if (score >= 0.6) return 'high'
  return 'medium'
}

export function isOrchestratorModel(modelId: string) {
  return /orchestrator/u.test(modelId.toLowerCase())
}

export function isStrongModelFamily(modelId: string) {
  return /(?:neon|carbon|\bpro\b)/u.test(modelId.toLowerCase()) && !isOrchestratorModel(modelId)
}

export function isFastModelFamily(modelId: string) {
  return /(?:hydrogen|flash|lite)/u.test(modelId.toLowerCase()) && !isOrchestratorModel(modelId)
}

function coldStartPrior(arm: CandidateArm, context: RoutingContext, complexity: number, sampleCount: number) {
  const weight = 1 / (1 + sampleCount * 0.5)
  const thought = arm.thoughtLevel.trim().toLowerCase()
  const model = arm.modelId.toLowerCase()
  const orchestrator = isOrchestratorModel(model)
  const strongFamily = isStrongModelFamily(model)
  const fastFamily = isFastModelFamily(model)
  const highComplexity = complexity >= 0.6 || highComplexityBuckets.has(context.taskBucket)
  let delta = 0
  if (highComplexity) {
    if (thought === 'medium') delta += 0.36
    else if (thought === 'high' || thought === 'deep') delta += 0.14
    else if (thought === 'max' || thought === 'xhigh') delta += 0.06
    else if (thought === 'low' || thought === 'minimal' || thought === 'none' || thought === 'off') delta -= 0.25
    if (/gemini/u.test(model)) {
      if (strongFamily) delta += 0.18
      else if (orchestrator) delta -= 0.22
      else if (fastFamily) delta -= 0.12
    }
  } else if (complexity < 0.35 && context.taskBucket === 'quick_lookup') {
    if (thought === 'low' || thought === 'minimal') delta += 0.3
    else if (thought === 'medium') delta += 0.18
    else if (thought === 'high' || thought === 'max' || thought === 'xhigh') delta -= 0.22
    if (/gemini/u.test(model)) {
      if (fastFamily) delta += 0.16
      else if (orchestrator) delta -= 0.15
    }
  } else {
    if (thought === 'medium') delta += 0.2
    else if (thought === 'low') delta += 0.05
    else if (thought === 'high') delta += 0.06
    if (/gemini/u.test(model) && orchestrator) delta -= 0.12
  }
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
    const supported = candidates.filter((arm) => supportsTask(arm, context) && (arm.quotaPressure ?? 0) < 1)
    const gemini = supported.filter((arm) => /gemini/iu.test(arm.modelId))
    const pool = gemini.length ? gemini : supported
    const ranked = pool.map((arm) => ({ arm, stats: modelArmStats(this.db, { ...arm, taskBucket: context.taskBucket }) }))
    const available = ranked.filter(({ stats }) => stats.cooldown_until_ms <= now)
    if (!available.length) {
      return ranked.reduce<typeof ranked[number] | undefined>((soonest, entry) =>
        !soonest || entry.stats.cooldown_until_ms < soonest.stats.cooldown_until_ms ? entry : soonest, undefined)?.arm
    }
    const c = Math.max(0, Math.min(1, context.complexityScore))
    let best: CandidateArm | undefined
    let bestUtility = -Infinity
    for (const { arm, stats } of available) {
      const a = gammaSample(stats.alpha, this.random)
      const b = gammaSample(stats.beta, this.random)
      const sticky = context.preferredArm && context.preferredArm.modelId === arm.modelId
        && context.preferredArm.thoughtLevel === arm.thoughtLevel && stats.consecutive_429 === 0 ? 0.08 : 0
      const quota = Math.min(0.9, Math.max(0, arm.quotaPressure ?? 0))
      const cost = Math.min(0.9, Math.max(0, arm.costPressure ?? 0))
      const utility = (0.55 + 1.45 * c) * a / (a + b) - (1.15 - c) * Math.min(1, stats.latency_ema_ms / 60_000)
        - (0.65 - 0.3 * c) * quota - (0.32 - 0.14 * c) * cost + sticky + coldStartPrior(arm, context, c, stats.sample_count)
      if (utility > bestUtility) {
        best = arm
        bestUtility = utility
      }
    }
    return best
  }
}
