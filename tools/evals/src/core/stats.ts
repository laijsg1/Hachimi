export const ratio = (n: number, d: number) => d ? n / d : null
export const mean = (ns: number[]) => ratio(ns.reduce((sum, n) => sum + n, 0), ns.length)
export const f1 = (tp: number, fp: number, fn: number) => ratio(2 * tp, 2 * tp + fp + fn)

export function upper95(failures: number, n: number) {
  if (!Number.isInteger(failures) || !Number.isInteger(n) || n <= 0 || failures < 0 || failures > n) return null
  if (failures === 0) return 1 - 0.05 ** (1 / n)
  if (failures === n) return 1
  function cdf(p: number) {
    let logTerm = n * Math.log1p(-p)
    let max = logTerm
    const logs = [logTerm]
    for (let k = 1; k <= failures; k++) {
      logTerm += Math.log((n - k + 1) / k) + Math.log(p) - Math.log1p(-p)
      logs.push(logTerm)
      max = Math.max(max, logTerm)
    }
    return Math.exp(max) * logs.reduce((total, log) => total + Math.exp(log - max), 0)
  }
  let low = failures / n
  let high = 1
  for (let step = 0; step < 60; step++) {
    const mid = (low + high) / 2
    if (cdf(mid) > 0.05) low = mid
    else high = mid
  }
  return high
}

export function random(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6D2B79F5) >>> 0
    let value = Math.imul(state ^ (state >>> 15), state | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296
  }
}

function bootstrap<T>(rows: readonly T[], statistic: (sample: T[]) => number | null, seed: number) {
  if (rows.length < 2) return null
  const rng = random(seed)
  const values = Array.from({ length: 2000 }, () => statistic(rows.map(() => rows[Math.floor(rng() * rows.length)]!)))
    .filter((value): value is number => value !== null).sort((a, b) => a - b)
  if (values.length < 1900) return null
  return [values[Math.floor(values.length * 0.025)]!, values[Math.floor(values.length * 0.975)]!] as const
}

export function pairedInterval(pairsByCase: readonly (readonly [number, number])[], seed = 74) {
  const deltas = pairsByCase.map(([before, after]) => after - before)
  return { mean: mean(deltas), ci95: bootstrap(deltas, mean, seed), n: deltas.length }
}

export function agreement<T extends string | number>(pairs: readonly (readonly [T, T])[], categories: readonly T[], seed = 74) {
  function measure(rows: readonly (readonly [T, T])[]) {
    const matrix = categories.map(() => categories.map(() => 0))
    for (const [human, judge] of rows) {
      const row = matrix[categories.indexOf(human)]
      const j = categories.indexOf(judge)
      if (row === undefined || j < 0) throw new Error('Unknown calibration label')
      row[j] = row[j]! + 1
    }
    const n = rows.length
    const humanTotals = matrix.map((row) => row.reduce((a, b) => a + b, 0))
    const judgeTotals = categories.map((_, i) => matrix.reduce((n, row) => n + row[i]!, 0))
    const observed = ratio(matrix.reduce((total, row, i) => total + row[i]!, 0), n)
    const expected = ratio(humanTotals.reduce((total, count, i) => total + count * judgeTotals[i]!, 0), n ** 2)
    const degenerate = humanTotals.filter(Boolean).length < 2 || judgeTotals.filter(Boolean).length < 2
    const kappa = degenerate || observed === null || expected === null || expected >= 1 ? null : (observed - expected) / (1 - expected)
    return { matrix, kappa, observed, n }
  }
  const result = measure(pairs)
  const ci95 = result.kappa === null ? null : bootstrap(pairs, (sample) => measure(sample).kappa, seed)
  return { ...result, categories, ci95, passes: ci95 !== null && result.kappa !== null && result.kappa >= 0.70 }
}

export function nonDominated<T extends { quality: number; cost: number; latency: number }>(points: T[]) {
  return points.filter((a) => !points.some((b) => b.quality >= a.quality && b.cost <= a.cost && b.latency <= a.latency &&
    (b.quality > a.quality || b.cost < a.cost || b.latency < a.latency)))
}
