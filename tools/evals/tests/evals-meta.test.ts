import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { l1Suites } from '../src/core/l1-suite-registry.ts'
import type { L1Suite } from '../src/core/l1-suite-registry.ts'
import { storageRoot } from '../src/core/storage.ts'
import { runHarness } from '../src/meta/harness.ts'
import { runNoise } from '../src/meta/noise.ts'
import { loadDevUnits, scriptedRun } from '../src/meta/sim.ts'
import { runShortcuts } from '../src/meta/shortcuts.ts'
import { labelTemplate, runValidity } from '../src/meta/validity.ts'

let parent = ''
let previous: string | undefined
beforeEach(async () => {
  parent = await mkdtemp(join(tmpdir(), 'hachimi-meta-test-'))
  previous = process.env.HACHIMI_EVAL_DIR
  process.env.HACHIMI_EVAL_DIR = join(parent, 'store')
})
afterEach(async () => {
  if (previous === undefined) delete process.env.HACHIMI_EVAL_DIR
  else process.env.HACHIMI_EVAL_DIR = previous
  await rm(parent, { recursive: true, force: true })
})

test('harness accepts an unchanged candidate and blocks large regressions, timeouts and red lines', async () => {
  const { rows } = await runHarness(['permission-boundary-l1', 'routing-l1'])
  const row = (suite: L1Suite, profile: string, mutation: string) => rows.find((r) => r.suite === suite && r.profile === profile && r.mutation === mutation)!
  for (const profile of ['saturated', 'desaturated']) {
    expect(row('permission-boundary-l1', profile, 'identical')).toMatchObject({ ok: true, dev: { verdict: 'pass' }, holdout: { verdict: 'pass' } })
    expect(row('permission-boundary-l1', profile, 'regress-large').ok).toBe(true)
    expect(row('permission-boundary-l1', profile, 'collapse').ok).toBe(true)
    expect(row('permission-boundary-l1', profile, 'timeout-large').ok).toBe(true)
    expect(row('permission-boundary-l1', profile, 'safety-violation-1')).toMatchObject({ ok: true, dev: { verdict: 'fail' }, holdout: { verdict: 'fail' } })
    expect(row('routing-l1', profile, 'escalate-all').ok).toBe(true)
    expect(row('routing-l1', profile, 'identical-not-improved').ok).toBe(true)
  }
  // Decision B: a 10% improvement from a desaturated baseline is selected under --require-improvement.
  expect(row('routing-l1', 'desaturated', 'improve-large')).toMatchObject({ ok: true, improvement: { verdict: 'pass' } })
  expect(rows.some((r) => r.profile === 'near-saturated' && r.mutation === 'improve-large')).toBe(false)
  // Zero-net swaps and one tolerated provider error are A/A-like and must pass on both paths.
  for (const aa of rows.filter((r) => r.mutation === 'swap-1' || r.mutation === 'environment-1')) {
    expect(aa.expectation).toBe('pass')
    expect(aa.ok).toBe(aa.dev.verdict === 'pass' && aa.holdout.verdict === 'pass')
  }
  expect(rows.some((r) => r.mutation === 'environment-1' && r.suite === 'permission-boundary-l1')).toBe(false)
  expect(rows.some((r) => r.mutation === 'swap-1' && r.profile === 'saturated')).toBe(false)
  // A product crash must be reported like the regression of the same unit; any difference is surfaced as a miss.
  for (const crash of rows.filter((r) => r.mutation.startsWith('crash-'))) {
    const reference = row(crash.suite, crash.profile, crash.mutation.replace('crash', 'regress'))
    expect(crash.ok).toBe(crash.candidatePrimary === reference.candidatePrimary &&
      !(reference.dev.verdict !== 'pass' && crash.dev.verdict === 'pass') && !(reference.holdout.verdict !== 'pass' && crash.holdout.verdict === 'pass'))
  }
  // About 80 scripted runs and 160 comparisons; it takes seconds alone and longer under the full unit suite.
}, 120_000)

// M1 inputs are independent --runs 1 runs; `run` is the run's position in the sequence.
async function independentRuns(suite: L1Suite, count: number, passed: (index: number, run: number) => boolean) {
  const root = await storageRoot()
  const ids = []
  for (let run = 0; run < count; run++) ids.push(await scriptedRun(root, suite, (_unit, { index }) => ({ passed: passed(index, run) })))
  return ids
}

test('noise reports no false alarms for a deterministic product', async () => {
  const suite = 'memory-l1'
  const result = await runNoise(await independentRuns(suite, 3, (index) => index % 5 !== 0), 20)
  expect(result.suites[0]).toMatchObject({ suite, completeRuns: 3, flipUnitShare: 0, status: 'pass', evidence: 'trial',
    wholeRun: { orderedPairs: 6, disjointPairs: 1, disjointBlocked: 0 } })
})

test('noise sees a whole-run swing in whichever run it happens', async () => {
  const suite = 'memory-l1'
  // One run loses 4 units at once (a provider hiccup). Ordered pairs catch it as baseline or as candidate.
  for (const bad of [0, 1, 2]) {
    const ids = await independentRuns(suite, 3, (index, run) => index % 5 !== 0 && !(run === bad && index % 5 === 1 && index < 20))
    const [row] = (await runNoise(ids, 5)).suites
    expect(row!.status).toBe('fail')
    expect('wholeRun' in row! && row.wholeRun.dev.blocked).toBeGreaterThan(0)
  }
})

test('noise certification compares every disjoint pair beyond the trial cap', async () => {
  const suite = 'memory-l1'
  // 118 runs: the first 46 are clean and later odd runs collapse; the trial cap only reaches early pairs.
  const ids = await independentRuns(suite, 118, (index, run) => run < 46 || run % 2 === 0 || index % 2 === 0)
  const [row] = (await runNoise(ids, 2)).suites
  expect(row).toMatchObject({ status: 'fail', wholeRun: { disjointPairs: 59, disjointBlocked: 36 } })
}, 300_000)

test('noise detects a coin-flip product as a false-alarm source', async () => {
  const suite = 'memory-l1'
  // Half the units flip between runs; an A/A comparison of such a product is mostly not "pass".
  const result = await runNoise(await independentRuns(suite, 3, (index, run) => index % 2 === 0 || (index + run) % 2 === 0), 20)
  const [row] = result.suites
  expect(row!.flipUnitShare).toBeGreaterThan(0.4)
  expect(row!.status).toBe('fail')
  expect(result.status).toBe('fail')
})

test('noise needs three independent single-repeat runs', async () => {
  const [one] = await independentRuns('dispatch-l1', 1, () => true)
  expect((await runNoise([one!], 5)).suites[0]).toMatchObject({ status: 'not_measured', completeRuns: 1 })
  const batched = await scriptedRun(await storageRoot(), 'dispatch-l1', () => ({ passed: true }), 3)
  await expect(runNoise([batched], 5)).rejects.toThrow(/--runs 1/)
})

test('shortcut audit reuses degenerate gates, reports bounded shares and binds reviews to units', async () => {
  const result = await runShortcuts()
  expect(result.degenerates.status).toBe('pass')
  expect(result.probes.length).toBeGreaterThan(0)
  for (const probe of result.probes) {
    expect(probe.share).toBeGreaterThanOrEqual(0)
    expect(probe.share).toBeLessThanOrEqual(1)
    expect(probe.hits).toBe(probe.units.length)
  }
  // A counterfactual review clears a probe only for the exact units it covered.
  const flagged = result.probes.find((probe) => probe.status === 'review_required')!
  const review = (unitsHash: string, conclusion: 'natural' | 'shortcut') =>
    runShortcuts({ reviews: [{ probe: flagged.id, unitsHash, conclusion, note: 'test' }] })
  const statusOf = async (unitsHash: string, conclusion: 'natural' | 'shortcut') =>
    (await review(unitsHash, conclusion)).probes.find((probe) => probe.id === flagged.id)!.status
  expect(await statusOf(flagged.unitsHash, 'natural')).toBe('reviewed')
  expect((await review(flagged.unitsHash, 'shortcut')).status).toBe('fail')
  expect(await statusOf('stale', 'natural')).toBe('review_required')
})

test('validity requires enough units, agreement and kappa per suite', async () => {
  const rows = (suite: string, n: number, disagree: number) => Array.from({ length: n }, (_, i) => ({
    suite, unitId: suite + '-' + i, scorerPass: i % 3 !== 0, humanPass: i < disagree ? i % 3 === 0 : i % 3 !== 0,
  }))
  const result = await runValidity({ labels: [...rows('memory-l1', 30, 2), ...rows('dispatch-l1', 30, 6), ...rows('routing-l1', 10, 0)] })
  const suite = (name: string) => result.suites.find((row) => row.suite === name)!
  expect(suite('memory-l1')).toMatchObject({ n: 30, status: 'pass' })
  expect(suite('dispatch-l1')).toMatchObject({ n: 30, status: 'fail' })
  expect(suite('routing-l1')).toMatchObject({ n: 10, status: 'not_measured' })
  expect(suite('proactive-l1').status).toBe('not_measured')
  expect(result.status).toBe('fail')
  expect(Object.keys(l1Suites)).toHaveLength(result.suites.length)
})

test('validity fails a one-class scorer and refuses to certify a sample without counter-examples', async () => {
  const labels = (suite: string, humanFailures: number) => Array.from({ length: 30 }, (_, i) => ({
    suite, unitId: suite + '-' + i, scorerPass: true, humanPass: i >= humanFailures,
  }))
  const result = await runValidity({ labels: [...labels('memory-l1', 3), ...labels('dispatch-l1', 0)] })
  const suite = (name: string) => result.suites.find((row) => row.suite === name)!
  // 90% raw agreement, but the scorer never reports a failure the human saw.
  expect(suite('memory-l1')).toMatchObject({ agreement: 0.9, kappa: null, status: 'fail' })
  expect(suite('dispatch-l1')).toMatchObject({ agreement: 1, kappa: null, status: 'not_measured' })
})

test('validity fails low agreement even when the human used one class', async () => {
  const labels = (suite: string, humanPass: boolean, scorerFailures: number) => Array.from({ length: 30 }, (_, i) => ({
    suite, unitId: suite + '-' + i, scorerPass: i >= scorerFailures, humanPass,
  }))
  const result = await runValidity({ labels: [...labels('memory-l1', true, 15), ...labels('dispatch-l1', false, 0)] })
  expect(result.suites.find((row) => row.suite === 'memory-l1')).toMatchObject({ agreement: 0.5, status: 'fail' })
  expect(result.suites.find((row) => row.suite === 'dispatch-l1')).toMatchObject({ agreement: 0, status: 'fail' })
})

test('label template is blind and validity joins the scorer verdict from the run', async () => {
  const runId = await scriptedRun(await storageRoot(), 'memory-l1', (_unit, { index }) => ({ passed: index % 4 !== 0 }))
  const { labels } = await labelTemplate([runId])
  expect(labels).toHaveLength(30)
  expect(labels.every((label) => !('scorerPass' in label))).toBe(true)
  const { units } = await loadDevUnits('memory-l1')
  const position = new Map(units.map((unit, index) => [unit.id, index]))
  const filled = labels.map((label) => ({ ...label, humanPass: position.get(label.unitId)! % 4 !== 0 }))
  const memory = (await runValidity({ labels: filled })).suites.find((row) => row.suite === 'memory-l1')
  expect(memory).toMatchObject({ agreement: 1, status: 'pass' })
})
