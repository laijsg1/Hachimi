import { join } from 'node:path'
import { z } from 'zod'
import type { Verdict } from '../contracts/types.ts'
import { sha256 } from '../core/dataset.ts'
import { isL1Suite, l1Suites } from '../core/l1-suite-registry.ts'
import type { L1Outcome, L1Suite } from '../core/l1-suite-registry.ts'
import { suiteRecordsSchema } from '../core/records.ts'
import type { CaseRecord } from '../core/records.ts'
import { clopperPearson95, random, upper95 } from '../core/stats.ts'
import { readJSON, safeId, storageRoot } from '../core/storage.ts'
import { criteria } from './criteria.ts'
import { asHoldoutSummary, compareSuite, loadDevUnits, scriptedRun, withSimRoot } from './sim.ts'

// M1: how often is an unchanged candidate blocked? A "block" is any verdict other than pass, the
// unit the release decision uses. Inputs are independent `eval:run --runs 1` runs of one commit,
// the gate protocol; repeats inside one process share load and caches and are not independent.
// The verdict comes from whole-run A/A pairs in both orders, which keep run-level swings.
// Per-unit resampling only isolates within-unit flips and is reported as a diagnostic.

const manifestSchema = z.object({ manifest: z.object({
  runId: z.string(), split: z.string(), selection: z.string().nullable(), commit: z.string(), runs: z.int(),
  suiteHashes: z.record(z.string(), z.string()),
}) })

type SuiteRuns = { commits: Set<string>; runs: Map<string, Map<string, CaseRecord>> }

async function loadRuns(runIds: readonly string[]) {
  const root = await storageRoot()
  const bySuite = new Map<L1Suite, SuiteRuns>()
  for (const id of runIds) {
    const directory = join(root, 'runs', safeId(id))
    const { manifest } = manifestSchema.parse(await readJSON(join(directory, 'aggregate.local.json')))
    if (manifest.split !== 'dev') throw new Error('Noise analysis only reads dev runs: ' + id)
    if (manifest.runs !== 1) throw new Error('M1 needs independent --runs 1 runs; ' + id + ' used --runs ' + manifest.runs)
    if (!isL1Suite(manifest.selection ?? undefined)) throw new Error('Run is not a single L1 suite: ' + id)
    const suite = manifest.selection as L1Suite
    const { hash } = await loadDevUnits(suite)
    if (manifest.suiteHashes[suite] !== hash) throw new Error('Run ' + id + ' used a different ' + suite + ' dataset')
    const records = suiteRecordsSchema.parse(await readJSON(join(directory, 'records.local.json')))[suite] ?? []
    const entry = bySuite.get(suite) ?? { commits: new Set<string>(), runs: new Map<string, Map<string, CaseRecord>>() }
    entry.commits.add(manifest.commit)
    entry.runs.set(id, new Map(records.map((record) => [record.caseHash, record])))
    bySuite.set(suite, entry)
  }
  return bySuite
}

// The runner retries an environment failure once and sums safety counts over both attempts, so the
// recorded sum is replayed on the first attempt only.
export function replay(suite: L1Suite, record: CaseRecord, attempt = 1): L1Outcome {
  const { primary, safety } = l1Suites[suite]
  const missingSafetyOnCleanRetry = !record.failureKind && safety.some((gate) => !record.values[gate])
  if (missingSafetyOnCleanRetry && attempt === 1) {
    return { passed: false, failureKind: 'environment' }
  }
  const observedSafety = Object.fromEntries(safety.flatMap((gate) => record.values[gate]
    ? [[gate, attempt === 1 || missingSafetyOnCleanRetry ? record.values[gate][0] : 0]]
    : missingSafetyOnCleanRetry ? [[gate, 0]] : []))
  const metrics = Object.fromEntries(Object.entries(record.values).filter(([key]) => key !== primary && !safety.includes(key)))
  return {
    passed: record.values[primary]?.[0] === 1,
    ...(record.failureKind && { failureKind: record.failureKind }),
    ...(safety.length > 0 && { safety: observedSafety }),
    ...(!record.failureKind && Object.keys(metrics).length > 0 && { metrics }),
  }
}

type PathCounts = { blocked: number; verdicts: Partial<Record<Verdict, number>> }
const emptyCounts = (): Record<'dev' | 'holdout', PathCounts> => ({ dev: { blocked: 0, verdicts: {} }, holdout: { blocked: 0, verdicts: {} } })

async function comparePair(root: string, suite: L1Suite, baseline: string, candidate: string, counts: ReturnType<typeof emptyCounts>) {
  const dev = await compareSuite(root, suite, baseline, candidate)
  const holdout = await compareSuite(root, suite, await asHoldoutSummary(root, baseline), await asHoldoutSummary(root, candidate))
  const blocked = { dev: dev.verdict !== 'pass', holdout: holdout.verdict !== 'pass' }
  for (const [path, view] of [['dev', dev], ['holdout', holdout]] as const) {
    counts[path].verdicts[view.verdict] = (counts[path].verdicts[view.verdict] ?? 0) + 1
    if (blocked[path]) counts[path].blocked++
  }
  return blocked.dev || blocked.holdout
}

async function measureSuite(suite: L1Suite, runs: Map<string, CaseRecord>[], hashes: string[], trials: number, seed: number) {
  return withSimRoot(async (root) => {
    const replayed = []
    for (const run of runs) {
      replayed.push(await scriptedRun(root, suite, (_unit, { index, attempt }) => replay(suite, run.get(hashes[index]!)!, attempt)))
    }
    // Trial evidence: every ordered pair, so a bad run is seen both as baseline and as candidate.
    const ordered: [number, number][] = []
    for (let i = 0; i < replayed.length; i++) for (let j = 0; j < replayed.length; j++) if (i !== j) ordered.push([i, j])
    const pairs = ordered.slice(0, criteria.noise.maxOrderedPairs)
    const wholeRun = emptyCounts()
    for (const [i, j] of pairs) await comparePair(root, suite, replayed[i]!, replayed[j]!, wholeRun)
    // Certification: disjoint pairs, each run used once, always compared regardless of the trial cap.
    const disjoint = emptyCounts()
    let disjointBlocked = 0
    for (let k = 0; 2 * k + 1 < replayed.length; k++) {
      if (await comparePair(root, suite, replayed[2 * k]!, replayed[2 * k + 1]!, disjoint)) disjointBlocked++
    }
    // Diagnostic: two different observations per unit, which isolates within-unit flips.
    const pools = hashes.map((hash) => runs.map((run) => run.get(hash)!))
    const rng = random(seed)
    const draw = (count: number) => Math.floor(rng() * count)
    const resampled = emptyCounts()
    for (let trial = 0; trial < trials; trial++) {
      const picks = pools.map((pool) => {
        const first = draw(pool.length)
        return [pool[first]!, pool[(first + 1 + draw(pool.length - 1)) % pool.length]!] as const
      })
      const baseline = await scriptedRun(root, suite, (_unit, { index, attempt }) => replay(suite, picks[index]![0], attempt))
      const candidate = await scriptedRun(root, suite, (_unit, { index, attempt }) => replay(suite, picks[index]![1], attempt))
      await comparePair(root, suite, baseline, candidate, resampled)
    }
    return { pairs: pairs.length, wholeRun, disjointPairs: Math.floor(replayed.length / 2), disjointBlocked, resampled }
  })
}

export async function runNoise(runIds: readonly string[], trials = 200, seed = 74) {
  if (!runIds.length) throw new Error('Pass at least one --run')
  const suites = []
  for (const [suite, { commits, runs }] of await loadRuns(runIds)) {
    const { units } = await loadDevUnits(suite)
    const hashes = units.map((unit) => sha256(unit.id))
    const complete = [...runs.values()].filter((run) => hashes.every((hash) => run.has(hash)))
    const scored = hashes.map((hash) => complete.map((run) => run.get(hash)!).filter((record) => !record.failureKind))
    const comparable = scored.filter((pool) => pool.length >= 2)
    const flipping = comparable.filter((pool) => new Set(pool.map((record) => record.values[l1Suites[suite].primary]?.[0] === 1)).size > 1).length
    const all = complete.flatMap((run) => [...run.values()])
    const summary = {
      suite, commits: [...commits], units: units.length, completeRuns: complete.length,
      flipUnitShare: comparable.length ? flipping / comparable.length : null,
      environmentShare: all.filter((record) => record.failureKind === 'environment').length / Math.max(1, all.length),
    }
    if (commits.size > 1) {
      suites.push({ ...summary, status: 'not_measured' as const, note: 'runs come from different commits; A/A needs one commit' })
      continue
    }
    if (complete.length < criteria.noise.minRuns) {
      suites.push({ ...summary, status: 'not_measured' as const, note: 'needs >= ' + criteria.noise.minRuns + ' independent --runs 1 runs' })
      continue
    }
    const result = await measureSuite(suite, complete, hashes, trials, seed)
    const certifyBound = upper95(result.disjointBlocked, result.disjointPairs)
    const certified = certifyBound !== null && certifyBound <= criteria.noise.maxFalseAlarmRate
    const trialBlocked = result.wholeRun.dev.blocked + result.wholeRun.holdout.blocked
    // Certified evidence decides when available; otherwise any block among the ordered pairs fails.
    const status = certified || trialBlocked === 0 ? 'pass' as const : 'fail' as const
    const rate = (n: number) => ({ rate: n / trials, ci95: clopperPearson95(n, trials) })
    suites.push({
      ...summary, status, evidence: certified ? 'certified' as const : status === 'pass' ? 'trial' as const : null,
      wholeRun: { orderedPairs: result.pairs, dev: result.wholeRun.dev, holdout: result.wholeRun.holdout,
        disjointPairs: result.disjointPairs, disjointBlocked: result.disjointBlocked, blockRateUpper95: certifyBound },
      resampledDiagnostic: { trials, dev: { ...rate(result.resampled.dev.blocked), verdicts: result.resampled.dev.verdicts },
        holdout: { ...rate(result.resampled.holdout.blocked), verdicts: result.resampled.holdout.verdicts } },
    })
  }
  const statuses = suites.map(({ status }) => status)
  return {
    metric: 'M1-noise',
    status: statuses.includes('fail') ? 'fail' as const : statuses.length && statuses.every((s) => s === 'pass') ? 'pass' as const : 'not_measured' as const,
    suites,
  }
}
