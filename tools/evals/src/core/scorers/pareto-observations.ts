import type { ArmAttempt, ParetoCase, ParetoResult } from '../../contracts/targets.ts'
import { mean, nonDominated, pairedInterval, ratio } from '../stats.ts'
import { proxyCost, proxyCostPerSuccess, usageCoverage } from '../usage.ts'
import type { VerifiedMetering } from '../usage.ts'
import { objectiveScore } from './routing.ts'

type Outcome = readonly [ParetoCase, ParetoResult]
const armKey = (attempt: ArmAttempt) => attempt.requested.model + '/' + attempt.requested.thought
function latency(attempt: ArmAttempt) {
  const end = attempt.telemetry[0]
  if (!end || end.promptMs === null || end.sessionSetupMs === null) return null
  return end.promptMs + end.sessionSetupMs
}

export function paretoObservations(rows: Outcome[], metering?: VerifiedMetering) {
  const questions = rows.filter(([sample]) => sample.input.kind === 'question')
  const points: string[] = []
  const attempts: { arm: string; status: string; quality: number | null; latency: number | null; cost: number | null; tools: number }[] = []
  let completeOracleCases = 0
  let oracleWins = 0
  for (const [sample, result] of questions) {
    const objective = 'objective' in sample.gold ? sample.gold.objective : undefined
    const unique = new Set<string>()
    const complete = result.attempts.flatMap((attempt) => {
      const key = armKey(attempt)
      const toolCalls = attempt.telemetry.reduce((n, event) => n + event.toolCalls, 0)
      const qualified = !unique.has(key) && attempt.status === 'completed' && attempt.ledgerMatches && toolCalls === 0
      unique.add(key)
      const quality = objective && qualified && attempt.answer !== null ? Number(objectiveScore(objective, attempt.answer)) : null
      const elapsed = latency(attempt)
      const costs = attempt.telemetry.map((row) => proxyCost(row, metering))
      const cost = costs.length && costs.every((item) => item !== null) ? costs.reduce<number>((total, item) => total + (item ?? 0), 0) : null
      attempts.push({ arm: key, status: attempt.status, quality, latency: elapsed, cost, tools: toolCalls })
      return qualified && quality !== null && elapsed !== null && cost !== null
        ? [{ arm: key, quality, latency: elapsed, cost }] : []
    })
    if (complete.length) {
      completeOracleCases++
      oracleWins += Number(complete.some((point) => point.quality === 1))
      points.push(...nonDominated(complete.filter((point) => point.quality === 1)).map((point) => point.arm))
    }
  }
  const arms = Object.fromEntries([...Map.groupBy(attempts, (attempt) => attempt.arm)].map(([arm, samples]) => [arm, {
    attempts: samples.length, missing: samples.filter(({ status }) => status === 'missing').length,
    objectivePasses: samples.filter(({ quality }) => quality === 1).length,
    evaluatedObjective: samples.filter(({ quality }) => quality !== null).length,
    toolViolations: samples.filter(({ tools }) => tools > 0).length,
    meanLatencyMs: mean(samples.flatMap(({ latency }) => latency === null ? [] : [latency])),
    frontierCases: points.filter((key) => key === arm).length,
  }]))
  const stickiness = Object.fromEntries((['warm', 'fresh'] as const).flatMap((stratum) =>
    (['model', 'thought'] as const).map((comparison) => {
      const matched = new Map<string, { time: [number, number][]; prefix: [number, number][] }>()
      for (const [sample, result] of rows) {
        if (sample.input.kind !== 'stickiness' || sample.input.stratum !== stratum || sample.input.comparison !== comparison) continue
        for (const [same, switchArm] of [['AA', 'BA'], ['BB', 'AB']] as const) {
          const one = result.sequences?.find(({ pair }) => pair === same)?.attempts[1]
          const two = result.sequences?.find(({ pair }) => pair === switchArm)?.attempts[1]
          if (one?.status !== 'completed' || two?.status !== 'completed' || !one.ledgerMatches || !two.ledgerMatches) continue
          const id = sample.caseId
          const group = matched.get(id) ?? { time: [], prefix: [] }
          const first = latency(one)
          const second = latency(two)
          if (first !== null && second !== null) group.time.push([first, second])
          if (one.prefixBytes !== null && two.prefixBytes !== null) group.prefix.push([one.prefixBytes, two.prefixBytes])
          matched.set(id, group)
        }
      }
      const pairMeans = (metric: 'time' | 'prefix') => [...matched.values()].flatMap((group) => {
        const lhs = mean(group[metric].map(([first]) => first))
        const rhs = mean(group[metric].map(([, second]) => second))
        return lhs === null || rhs === null ? [] : [[lhs, rhs] as const]
      })
      return [stratum + '/' + comparison, {
        switchMinusSameMs: pairedInterval(pairMeans('time')), switchMinusSamePrefixBytes: pairedInterval(pairMeans('prefix')),
      }] as const
    })))
  const observed = rows.flatMap(([, result]) => result.attempts.flatMap((attempt) => attempt.telemetry))
  const coverage = usageCoverage(observed)
  return { arms, stickiness, usage: coverage, meteringVerified: Boolean(metering),
    proxyCostPerSuccess: proxyCostPerSuccess(observed, attempts.filter(({ quality }) => quality === 1).length, metering),
    empiricalOracle: ratio(oracleWins, completeOracleCases), oracleCases: completeOracleCases }
}
