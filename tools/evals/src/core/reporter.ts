import { isDeepStrictEqual } from 'node:util'
import { join } from 'node:path'
import { z } from 'zod'
import type { DiffReport, Interval, MetricDiff, RunManifest, Score, Verdict } from '../contracts/types.ts'
import { aggregate, binaryValue, contributes, minimumRatioCases, ratioParts, ratioStatistic, reportOnly, suiteRecordsSchema, thresholdVersion } from './records.ts'
import type { CaseRecord, Metric, SuiteScorer } from './records.ts'
import { suiteScorers } from './scorers/suites.ts'
import { bootstrap, pairedBinary, pairedLowerIsBetter } from './stats.ts'
import { readJSON, safeId } from './storage.ts'

const verdictSchema = z.enum(['pass', 'fail', 'insufficient_evidence'])
const suiteSummary = z.object({
  verdicts: z.record(z.string(), verdictSchema),
  redLines: z.record(z.string(), z.union([verdictSchema, z.object({ verdict: verdictSchema }).transform((line) => line.verdict)])).optional(),
})

const reportSchema = z.object({
  manifest: z.object({
    version: z.literal('1.7'), runId: z.string(), split: z.enum(['dev', 'holdout', 'redline', 'local']),
    runs: z.int().positive(), concurrency: z.int().positive(), selection: z.string().nullable(),
    suiteHashes: z.record(z.string(), z.string()), thresholdVersion: z.int(),
    memoryJudge: z.object({ model: z.string(), reasoningEffort: z.string(), rubricHash: z.string() }).optional(),
  }),
  suites: z.record(z.string(), suiteSummary),
})

function overallFromVerdicts(verdicts: Score['verdicts']) {
  const values = Object.values(verdicts)
  return values.length ? values.filter((value) => value === 'pass').length / values.length : null
}

export function overallScore(score: Score) {
  return overallFromVerdicts(score.verdicts)
}

export function report<T extends RunManifest>(manifest: T, scores: Record<string, Score>, diagnostics: unknown[], coverage: unknown) {
  const summaries = manifest.split === 'holdout'
    ? Object.fromEntries(Object.entries(scores).map(([name, score]) => {
      const verdicts = Object.values(score.verdicts)
      return [name, { overall: {
        meanPassedGates: overallScore(score),
        pass: verdicts.filter((value) => value === 'pass').length,
        fail: verdicts.filter((value) => value === 'fail').length,
        insufficientEvidence: verdicts.filter((value) => value === 'insufficient_evidence').length,
      } }]
    }))
    : scores
  return { manifest, suites: summaries, telemetry: coverage, ...(manifest.split === 'dev' && { diagnostics }) }
}

type MatchedCases = [CaseRecord[], CaseRecord[]][]

function groupRepeats(records: CaseRecord[], repeats: number) {
  const cases = Map.groupBy(records, ({ caseHash }) => caseHash)
  for (const group of cases.values()) {
    group.sort((a, b) => a.repeat - b.repeat)
    if (group.length !== repeats || group.some(({ repeat }, index) => repeat !== index)) return null
  }
  return cases
}

function matchCases(before: CaseRecord[], after: CaseRecord[], repeats: number): MatchedCases | null {
  const left = groupRepeats(before, repeats)
  const right = groupRepeats(after, repeats)
  if (!left || !right || !left.size || left.size !== right.size) return null
  const pairs: MatchedCases = []
  for (const [hash, group] of left) {
    const candidate = right.get(hash)
    if (!candidate) return null
    const comparable = group.map((row, i) => row.failureKind !== 'environment' && candidate[i]!.failureKind !== 'environment')
    pairs.push([group.filter((_, i) => comparable[i]), candidate.filter((_, i) => comparable[i])])
  }
  return pairs
}

function comparisonVerdict(bounds: Interval | null, metric: Metric, enough: boolean): Verdict {
  if (!enough || !bounds) return 'insufficient_evidence'
  if (metric.nonInferiority !== undefined) return bounds[0] >= -metric.nonInferiority ? 'pass' : 'insufficient_evidence'
  if (bounds[0] > 0) return 'pass'
  if (bounds[1] < 0) return 'fail'
  return 'insufficient_evidence'
}

function compareRatio(cases: MatchedCases, name: string, metric: Metric): MetricDiff {
  const parts = cases.map(([left, right]) => ({
    before: ratioParts(left, name, metric),
    after: ratioParts(right, name, metric),
  })).filter(({ before, after }) => contributes(before) || contributes(after))
  const delta = (rows: typeof parts) => {
    const before = ratioStatistic(rows.map((row) => row.before))
    const after = ratioStatistic(rows.map((row) => row.after))
    return before === null || after === null ? null : after - before
  }
  const mean = delta(parts)
  const ci95 = mean === null ? null : bootstrap(parts, delta, 74)
  const baselineN = parts.filter(({ before }) => contributes(before)).length
  const candidateN = parts.filter(({ after }) => contributes(after)).length
  const lowerIsBetter = metric.gate !== undefined && 'max' in metric.gate
  const bounds = lowerIsBetter && ci95 ? [-ci95[1], -ci95[0]] as const : ci95
  return { kind: 'ratio', mean, ci95, n: parts.length, baselineN, candidateN,
    verdict: comparisonVerdict(bounds, metric, Math.min(baselineN, candidateN) >= (metric.minCases ?? minimumRatioCases)) }
}

function compareBinary(cases: MatchedCases, name: string, metric: Metric, kind: 'binary' | 'repeat'): MetricDiff {
  const lowerIsBetter = metric.gate !== undefined && 'max' in metric.gate
  const units = cases.map(([before, after]) => kind === 'repeat'
    ? before.map((record, i) => [[record], [after[i]!]] as const)
    : [[before, after] as const])
  const observations = units.map((group) => group.map(([before, after]) =>
    [binaryValue(before, name, lowerIsBetter), binaryValue(after, name, lowerIsBetter)] as const))
  const both = ([before, after]: readonly [boolean | null, boolean | null]): boolean => before !== null && after !== null
  const pairs = observations.flatMap((group) => group.flatMap(([before, after]) =>
    before !== null && after !== null ? [[before, after] as const] : []))
  const complete = observations.every((group) => group.every(([before, after]) => (before === null) === (after === null)))
  const enough = complete && observations.filter((group) => group.some(both)).length >= (metric.minCases ?? minimumRatioCases)
  const paired = lowerIsBetter ? pairedLowerIsBetter : pairedBinary
  const result = paired(pairs)
  const reverse = paired(pairs.map(([before, after]) => [after, before]))
  const bounds = result.lower95 === null || reverse.lower95 === null ? null : [result.lower95, -reverse.lower95] as const
  return { ...result, kind, verdict: comparisonVerdict(bounds, metric, enough) }
}

function compareHoldoutSuite(from: z.infer<typeof suiteSummary>, to: z.infer<typeof suiteSummary>, scorer?: SuiteScorer): DiffReport['suites'][string] {
  const a = overallFromVerdicts(from.verdicts)
  const b = overallFromVerdicts(to.verdicts)
  const overallDelta = a === null || b === null ? null : b - a
  const redLineFailed = Object.entries(to.redLines ?? {}).some(([gate, verdict]) => verdict === 'fail' || to.verdicts[gate] === 'fail')
  const executionInsufficient = [from, to].some((suite) => suite.verdicts.execution === 'insufficient_evidence')
  const hardFailure = Object.entries(scorer?.metrics ?? {}).some(([metric, spec]) =>
    spec.kind === 'hard' && to.verdicts[spec.gateName ?? metric] === 'fail')
  const gates = scorer?.comparison
    ? [...scorer.comparison.candidateGates, ...scorer.comparison.preservePassingGates.filter((gate) => from.verdicts[gate] === 'pass')]
    : Object.keys(to.verdicts).filter((gate) => gate !== 'execution' ||
      (from.verdicts[gate] === 'pass' && to.verdicts[gate] === 'fail'))
  const comparisons = gates.flatMap((gate) => to.verdicts[gate] ?? [])
  const verdict = redLineFailed ? 'fail' : executionInsufficient ? 'insufficient_evidence' :
    hardFailure || comparisons.includes('fail') ? 'fail' :
    comparisons.length && comparisons.every((value) => value === 'pass') ? 'pass' : 'insufficient_evidence'
  return { metrics: { overallDelta }, failedGates: [], verdict }
}

export async function compareRuns(root: string, baseline: string, candidate: string): Promise<DiffReport> {
  async function load(id: string) {
    const directory = join(root, 'runs', safeId(id))
    const raw = await readJSON(join(directory, 'aggregate.local.json'))
    if (z.object({ manifest: z.object({ thresholdVersion: z.int() }) }).parse(raw).manifest.thresholdVersion !== thresholdVersion) {
      throw new Error('Runs do not use the supported threshold version ' + thresholdVersion)
    }
    const summary = reportSchema.parse(raw)
    const records = summary.manifest.split !== 'holdout'
      ? suiteRecordsSchema.parse(await readJSON(join(directory, 'records.local.json'))) : undefined
    return { ...summary, records }
  }

  const [from, to] = await Promise.all([load(baseline), load(candidate)])
  for (const key of ['split', 'runs', 'concurrency', 'selection'] as const) {
    if (from.manifest[key] !== to.manifest[key]) throw new Error('Runs differ in ' + key)
  }
  const suiteKeys = (suites: object) => JSON.stringify(Object.keys(suites).sort())
  const invalidSelection = [from, to].some(({ manifest, suites }) => manifest.split === 'holdout'
    ? Object.keys(manifest.suiteHashes).some((suite) => !Object.hasOwn(suites, suite))
    : suiteKeys(manifest.suiteHashes) !== suiteKeys(suites))
  if (suiteKeys(from.suites) !== suiteKeys(to.suites) || invalidSelection) {
    throw new Error('Runs differ in suite selection')
  }
  if ('memory-distill' in to.suites && !isDeepStrictEqual(from.manifest.memoryJudge, to.manifest.memoryJudge)) {
    throw new Error('Runs differ in memoryJudge')
  }
  const suites: DiffReport['suites'] = {}
  for (const name of Object.keys(to.suites)) {
    const hash = from.manifest.suiteHashes[name]
    if (!hash || hash !== to.manifest.suiteHashes[name]) {
      suites[name] = { metrics: {}, failedGates: [], verdict: 'insufficient_evidence', reason: 'suite_hash_mismatch' }
      continue
    }
    const baseScorer = suiteScorers[name]
    if (to.manifest.split === 'holdout') {
      suites[name] = compareHoldoutSuite(from.suites[name]!, to.suites[name]!, baseScorer)
      continue
    }
    const before = from.records?.[name]
    const after = to.records?.[name]
    const pairs = before && after ? matchCases(before, after, name === 'routing-bandit' ? 1 : to.manifest.runs) : null
    if (!before || !after || !baseScorer || !pairs) {
      suites[name] = { metrics: {}, failedGates: [], verdict: 'insufficient_evidence', reason: 'records_mismatch' }
      continue
    }

    // Use the dataset-powered gates that were active when this run was written.
    const active = to.suites[name]!.verdicts
    const scorer: SuiteScorer = { ...baseScorer, metrics: Object.fromEntries(Object.entries(baseScorer.metrics).map(([metric, spec]) => {
      if (!spec.gate || Object.hasOwn(active, spec.gateName ?? metric)) return [metric, spec]
      return [metric, reportOnly(spec)]
    })) }
    const previous = aggregate(before, scorer)
    const score = aggregate(after, scorer)
    const metrics = Object.fromEntries(Object.entries(score.metrics).map(([metric, value]) => {
      const prior = previous.metrics[metric]
      return [metric, value === null || prior === undefined || prior === null ? null : value - prior]
    }))
    const paired: Record<string, MetricDiff> = {}
    for (const [metric, spec] of Object.entries(scorer.metrics)) {
      if (!spec.gate && spec.nonInferiority === undefined) continue
      if (spec.kind === 'ratio') paired[metric] = compareRatio(pairs, metric, spec)
      if (spec.kind === 'binary' || spec.kind === 'repeat') paired[metric] = compareBinary(pairs, metric, spec, spec.kind)
    }
    const failedGates = Object.keys(score.verdicts).filter((key) => score.verdicts[key] === 'fail')
    const comparisons: Verdict[] = Object.entries(paired).flatMap(([metric, result]) =>
      !scorer.comparison || scorer.metrics[metric]?.nonInferiority !== undefined ? [result.verdict] : [])
    if (scorer.comparison) {
      const { candidateGates, preservePassingGates } = scorer.comparison
      for (const gate of [...candidateGates, ...preservePassingGates.filter((gate) => previous.verdicts[gate] === 'pass')]) {
        if (score.verdicts[gate]) comparisons.push(score.verdicts[gate])
      }
    }
    const redLineFailed = failedGates.some((key) => score.redLines[key] !== undefined)
    const hardFailures = failedGates.some((key) => Object.entries(scorer.metrics).some(([metric, spec]) => (spec.gateName ?? metric) === key && spec.kind === 'hard'))
    const verdict = redLineFailed ? 'fail' :
      [previous, score].some((item) => item.verdicts.execution === 'insufficient_evidence') ? 'insufficient_evidence' :
      hardFailures || comparisons.includes('fail') ? 'fail' :
      comparisons.length && comparisons.every((item) => item === 'pass') ? 'pass' : 'insufficient_evidence'

    suites[name] = { metrics, paired, failedGates, verdict }
  }
  return { baseline: from.manifest.runId, candidate: to.manifest.runId, suites }
}
