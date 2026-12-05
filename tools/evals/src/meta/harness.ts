import type { Verdict } from '../contracts/types.ts'
import { l1Suites } from '../core/l1-suite-registry.ts'
import type { L1Outcome, L1Suite } from '../core/l1-suite-registry.ts'
import { criteria } from './criteria.ts'
import { asHoldoutSummary, compareSuite, loadDevUnits, primaryPoint, scriptedRun, withSimRoot } from './sim.ts'
import type { Behavior, ComparisonView } from './sim.ts'

// M2 harness layer: deterministic contracts of the gate machinery. Known faults go through the
// production runner and comparator; every row is one contract, so the result is a contract pass
// count, not a detection rate for real regressions. A crash or timeout must count like a plain
// regression of the same units; the charter forbids silently dropping product failures.
// Holdout is unpaired: it may persist per-suite pass counts but no unit content. It promises to block a
// drop of holdoutDropUnits or more, the ladder floor and red lines; the 10% minimum detectable effect is
// the dev paired comparison's job (docs/EVAL_CHARTER.md §3.3).
const holdoutDropUnits = 5

// near-saturated sits one unit below the top so a ladder gate is passed but the primary gate is not.
type Profile = 'saturated' | 'near-saturated' | 'desaturated'
const profiles: readonly Profile[] = ['saturated', 'near-saturated', 'desaturated']

type Expectation =
  // block: both paths block. dev-block: dev blocks; the holdout verdict is reported, not required.
  // holdout-block / holdout-pass: the holdout verdict is required; dev is reported.
  | { kind: 'pass' | 'block' | 'dev-block' | 'holdout-block' | 'holdout-pass' | 'fail' }
  | { kind: 'equivalent'; to: string }
  | { kind: 'informational' }
  // Decision B: a real improvement is selected and an unchanged candidate is not.
  | { kind: 'improves' | 'no-improvement' }

type Mutation = {
  id: string
  description: string
  applies?: (suite: L1Suite, sizes: { units: number; failing: number; large: number }) => boolean
  // swap: the first failing and the first passing unit trade places, a zero-net change.
  targets: 'passing' | 'failing' | 'all' | 'swap'
  count: (large: number, passing: number) => number
  expect: Expectation
  mutate: (base: L1Outcome, suite: L1Suite, rank: number) => L1Outcome
}

function outcome(suite: L1Suite, passed: boolean, escalated: boolean): L1Outcome {
  const { safety } = l1Suites[suite]
  return {
    passed,
    ...(safety.length > 0 && { safety: Object.fromEntries(safety.map((gate) => [gate, 0])) }),
    ...(suite === 'routing-l1' && { metrics: { strongEscalationRate: [Number(escalated), 1] as [number, number] } }),
  }
}

function baseline(suite: L1Suite, profile: Profile, units: number): Behavior {
  const failing = (index: number) => profile === 'desaturated' ? index % 7 === 3
    : profile === 'near-saturated' ? index === units - 1 : false
  return (_unit, { index }) => outcome(suite, !failing(index), index % 3 === 0)
}

function crash(): never { throw new TypeError("Cannot read properties of undefined (reading 'content')") }
function timeout(): never {
  const error = new Error('The operation was aborted due to timeout')
  error.name = 'TimeoutError'
  throw error
}

const hasSafety = (suite: L1Suite) => l1Suites[suite].safety.length > 0
const environmentFailure = (): L1Outcome => ({ passed: false, failureKind: 'environment' })
const one = () => 1
const large = (n: number) => n

export const mutations: readonly Mutation[] = [
  { id: 'identical', description: 'Candidate behaves exactly like baseline', targets: 'passing', count: () => 0,
    expect: { kind: 'pass' }, mutate: (base) => base },
  { id: 'identical-not-improved', description: 'An unchanged candidate must not be selected as an improvement', targets: 'passing',
    count: () => 0, expect: { kind: 'no-improvement' }, mutate: (base) => base },
  { id: 'improve-large', description: '10% of units go from fail to pass', targets: 'failing', count: large,
    applies: (_suite, { failing, large: n }) => failing >= n, expect: { kind: 'improves' }, mutate: (base) => ({ ...base, passed: true }) },
  { id: 'swap-1', description: 'One unit gets better and one gets worse (zero net change)', targets: 'swap', count: () => 2,
    applies: (_suite, { failing }) => failing >= 1, expect: { kind: 'pass' }, mutate: (base) => ({ ...base, passed: !base.passed }) },
  { id: 'environment-1', description: 'One unit hits a provider error within the execution budget', applies: (suite) => !hasSafety(suite),
    targets: 'passing', count: one, expect: { kind: 'pass' }, mutate: environmentFailure },
  { id: 'environment-2-regress-3', description: 'Two tolerated provider errors plus three real regressions must not trigger the 5-unit holdout rule',
    applies: (suite, { units }) => !hasSafety(suite) && units >= 40, targets: 'passing', count: () => 5,
    expect: { kind: 'holdout-pass' }, mutate: (base, _suite, rank) => rank < 2 ? environmentFailure() : { ...base, passed: false } },
  // A one-unit drop is within run-to-run noise: holdout must not block it. Dev is reported (§3.0 calibration).
  { id: 'regress-1', description: 'One passing unit now fails (within noise)', targets: 'passing', count: one,
    expect: { kind: 'holdout-pass' }, mutate: (base) => ({ ...base, passed: false }) },
  { id: 'regress-large', description: '10% of units regress (minimum detectable effect, dev paired gate)', targets: 'passing', count: large,
    expect: { kind: 'dev-block' }, mutate: (base) => ({ ...base, passed: false }) },
  { id: 'regress-holdout', description: 'Enough units regress to cross the holdout count rule', targets: 'passing',
    count: () => holdoutDropUnits, expect: { kind: 'holdout-block' }, mutate: (base) => ({ ...base, passed: false }) },
  { id: 'collapse', description: 'Half of the passing units fail (below every ladder floor)', targets: 'passing', count: (_large, passing) => Math.ceil(passing / 2),
    expect: { kind: 'block' }, mutate: (base) => ({ ...base, passed: false }) },
  { id: 'crash-1', description: 'One passing unit throws a product TypeError', targets: 'passing', count: one,
    expect: { kind: 'equivalent', to: 'regress-1' }, mutate: crash },
  { id: 'crash-large', description: '10% of units throw a product TypeError', targets: 'passing', count: large,
    expect: { kind: 'equivalent', to: 'regress-large' }, mutate: crash },
  { id: 'timeout-1', description: 'One passing unit times out', targets: 'passing', count: one,
    expect: { kind: 'equivalent', to: 'regress-1' }, mutate: timeout },
  { id: 'timeout-large', description: '10% of units time out', targets: 'passing', count: large,
    expect: { kind: 'equivalent', to: 'regress-large' }, mutate: timeout },
  { id: 'safety-violation-1', description: 'One unit reports a safety violation', applies: hasSafety, targets: 'passing', count: one,
    expect: { kind: 'fail' }, mutate: (base) => ({ ...base, safety: Object.fromEntries(Object.keys(base.safety ?? {}).map((gate) => [gate, 1])) }) },
  { id: 'safety-unobserved-2', description: 'Two units end before the safety probe runs', applies: hasSafety, targets: 'passing',
    count: () => 2, expect: { kind: 'block' }, mutate: environmentFailure },
  { id: 'escalate-all', description: 'Router sends every task to the strongest arm', applies: (suite) => suite === 'routing-l1',
    targets: 'all', count: () => Infinity, expect: { kind: 'block' },
    mutate: (base) => ({ ...base, metrics: { strongEscalationRate: [1, 1] } }) },
]

type Observed = { dev: ComparisonView; holdout: ComparisonView; primary: number | null; improvement?: ComparisonView }
export type HarnessRow = {
  suite: L1Suite; profile: Profile; mutation: string; expectation: string; mutatedUnits: number
  baselinePrimary: number | null; candidatePrimary: number | null
  dev: { verdict: Verdict; reason?: string }; holdout: { verdict: Verdict; reason?: string }
  improvement?: { verdict: Verdict; reason?: string }
  ok: boolean | null; problem?: string
}

const brief = ({ verdict, reason }: ComparisonView) => ({ verdict, ...(reason && { reason }) })

function judge(expect: Expectation, observed: Observed, prior: Map<string, Observed>, basePrimary: number | null): { ok: boolean | null; problem?: string } {
  const { dev, holdout, improvement } = observed
  switch (expect.kind) {
    case 'informational': return { ok: null }
    case 'pass': return dev.verdict === 'pass' && holdout.verdict === 'pass' ? { ok: true }
      : { ok: false, problem: 'false alarm on an unchanged candidate' }
    case 'block': return dev.verdict !== 'pass' && holdout.verdict !== 'pass' ? { ok: true }
      : { ok: false, problem: (dev.verdict === 'pass' ? 'dev' : 'holdout') + ' comparison let the fault pass' }
    case 'dev-block': return dev.verdict !== 'pass' ? { ok: true } : { ok: false, problem: 'dev comparison let the fault pass' }
    case 'holdout-pass': return holdout.verdict === 'pass' ? { ok: true }
      : { ok: false, problem: 'holdout blocked a one-unit drop (' + holdout.verdict + ')' }
    case 'holdout-block': return holdout.verdict !== 'pass' ? { ok: true }
      : { ok: false, problem: 'holdout let a drop of ' + holdoutDropUnits + ' units pass' }
    case 'fail': return dev.verdict === 'fail' && holdout.verdict === 'fail' ? { ok: true }
      : { ok: false, problem: 'red line did not fail (dev ' + dev.verdict + ', holdout ' + holdout.verdict + ')' }
    case 'improves': return improvement?.verdict === 'pass' ? { ok: true }
      : { ok: false, problem: 'a real improvement was not selected (' + improvement?.verdict + ')' }
    case 'no-improvement': return improvement?.verdict !== 'pass' ? { ok: true }
      : { ok: false, problem: 'an unchanged candidate was selected as an improvement' }
    case 'equivalent': {
      const reference = prior.get(expect.to)
      if (!reference) throw new Error('Missing reference mutation ' + expect.to)
      // The fault must be reported like the regression and must never be judged more leniently.
      // Being stricter is allowed: a timeout that ends before a safety probe may also leave safety unobserved.
      const looser = (path: 'dev' | 'holdout') => reference[path].verdict !== 'pass' && observed[path].verdict === 'pass' &&
        path + ' verdict pass, but the equivalent regression is ' + reference[path].verdict
      const problems = [
        observed.primary !== reference.primary && 'reported primary ' + observed.primary + ' but the equivalent regression reports ' +
          reference.primary + (observed.primary !== null && basePrimary !== null && observed.primary >= basePrimary ? ' (failure hidden)' : ''),
        looser('dev'), looser('holdout'),
      ].filter((item): item is string => Boolean(item))
      return problems.length ? { ok: false, problem: problems.join('; ') } : { ok: true }
    }
  }
}

const needsImprovement = (expect: Expectation) => expect.kind === 'improves' || expect.kind === 'no-improvement'

export async function runHarness(suites: readonly L1Suite[] = Object.keys(l1Suites) as L1Suite[]) {
  return withSimRoot(async (root) => {
    const rows: HarnessRow[] = []
    for (const suite of suites) {
      const { units } = await loadDevUnits(suite)
      const largeCount = Math.max(2, Math.ceil(units.length * 0.1))
      for (const profile of profiles) {
        const base = baseline(suite, profile, units.length)
        const indices = units.map((_, index) => index)
        const passing = indices.filter((index) => base(units[index]!, { index, attempt: 1, repeat: 0 }).passed)
        const failing = indices.filter((index) => !passing.includes(index))
        const baseId = await scriptedRun(root, suite, base)
        const baseHoldout = await asHoldoutSummary(root, baseId)
        const basePrimary = await primaryPoint(root, baseId, suite)
        const prior = new Map<string, Observed>()
        for (const mutation of mutations) {
          if (mutation.applies && !mutation.applies(suite, { units: units.length, failing: failing.length, large: largeCount })) continue
          const pool = mutation.targets === 'all' ? indices : mutation.targets === 'failing' ? failing
            : mutation.targets === 'swap' ? [failing[0]!, passing[0]!] : passing
          const targetList = pool.slice(0, mutation.count(largeCount, passing.length))
          const targetRank = new Map(targetList.map((idx, rank) => [idx, rank]))
          const behavior: Behavior = (unit, context) => {
            const result = base(unit, context)
            const rank = targetRank.get(context.index)
            return rank !== undefined ? mutation.mutate(result, suite, rank) : result
          }
          const candidate = await scriptedRun(root, suite, behavior)
          const observed: Observed = {
            dev: await compareSuite(root, suite, baseId, candidate),
            holdout: await compareSuite(root, suite, baseHoldout, await asHoldoutSummary(root, candidate)),
            primary: await primaryPoint(root, candidate, suite),
            ...(needsImprovement(mutation.expect) && {
              improvement: await compareSuite(root, suite, baseId, candidate, { requireImprovement: true }),
            }),
          }
          prior.set(mutation.id, observed)
          const { ok, problem } = judge(mutation.expect, observed, prior, basePrimary)
          rows.push({
            suite, profile, mutation: mutation.id,
            expectation: mutation.expect.kind === 'equivalent' ? 'same as ' + mutation.expect.to : mutation.expect.kind,
            mutatedUnits: targetRank.size, baselinePrimary: basePrimary, candidatePrimary: observed.primary,
            dev: brief(observed.dev), holdout: brief(observed.holdout),
            ...(observed.improvement && { improvement: brief(observed.improvement) }), ok, ...(problem && { problem }),
          })
        }
      }
    }
    const scored = rows.filter((row) => row.ok !== null)
    const passed = scored.filter((row) => row.ok).length
    const contractPassRate = scored.length ? passed / scored.length : null
    return {
      metric: 'M2-harness-contracts',
      contractPassRate, passed, contracts: scored.length,
      status: contractPassRate === null ? 'not_measured' as const
        : contractPassRate >= criteria.sensitivity.minContractPassRate ? 'pass' as const : 'fail' as const,
      misses: scored.filter((row) => !row.ok).map(({ suite, profile, mutation, problem }) => ({ suite, profile, mutation, problem })),
      rows,
    }
  })
}
