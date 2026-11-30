import type { Telemetry, Usage } from '../contracts/types.ts'

// Each notification is a potentially cumulative frame. Keep the most recent
// reported value for a field and prefer the explicit final prompt value.
export function attemptUsage(attempt: Telemetry) {
  return Object.assign({}, ...attempt.frames.map(({ wire }) => wire), attempt.promptUsage ?? {}) as Usage
}

export function usageCoverage(attempts: readonly Telemetry[]) {
  const usages = attempts.map(attemptUsage)
  const tokenPairs = usages.flatMap((usage) => {
    const cached = usage.cachedReadTokens ?? usage.cachedInputTokens
    return usage.inputTokens !== undefined && cached !== undefined && cached <= usage.inputTokens
      ? [[usage.inputTokens, cached] as const] : []
  })
  const input = tokenPairs.reduce((sum, [value]) => sum + value, 0)
  return {
    attempts: attempts.length,
    notifications: attempts.filter((attempt) => attempt.frames.length).length,
    emptyNotifications: attempts.flatMap((attempt) => attempt.frames).filter((frame) => !Object.keys(frame.wire).length).length,
    finalUsage: attempts.filter((attempt) => attempt.promptUsage !== null).length,
    tokenUsage: usages.filter((usage) => usage.inputTokens !== undefined && usage.outputTokens !== undefined).length,
    cacheFields: tokenPairs.length,
    cacheShare: input > 0 ? tokenPairs.reduce((sum, [, value]) => sum + value, 0) / input : null,
    cacheCostAvailable: false as const,
  }
}

export type VerifiedMetering = {
  providerVersion: string
  includedCachedReads: true
  includedThoughtTokens: true
  separatelyChargedWrites: false
  weights: { input: number; cachedRead: number; output: number; thought: number }
}

export function proxyCost(attempt: Telemetry, contract?: VerifiedMetering) {
  if (!contract || attempt.providerVersion !== contract.providerVersion ||
    Object.values(contract.weights).some((value) => !Number.isFinite(value) || value < 0)) return null
  const { inputTokens: input, outputTokens: output, cachedReadTokens, cachedInputTokens, cachedWriteTokens, thoughtTokens: thought } =
    attemptUsage(attempt)
  const cached = cachedReadTokens ?? cachedInputTokens
  if (input === undefined || output === undefined || cached === undefined || thought === undefined || cachedWriteTokens !== 0 ||
    cached > input || thought > output) return null
  const w = contract.weights
  return (input - cached) * w.input + cached * w.cachedRead + (output - thought) * w.output + thought * w.thought
}

export function proxyCostPerSuccess(attempts: Telemetry[], successfulTasks: number, contract?: VerifiedMetering) {
  if (!attempts.length || !successfulTasks) return null
  const cost = attempts.map((attempt) => proxyCost(attempt, contract))
  if (cost.some((amount) => amount === null)) return null
  return cost.reduce<number>((sum, amount) => sum + (amount ?? 0), 0) / successfulTasks
}
