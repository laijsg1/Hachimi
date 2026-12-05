import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { isL1Suite, l1Suites } from '../core/l1-suite-registry.ts'
import type { L1Suite } from '../core/l1-suite-registry.ts'
import type { CriterionStatus } from './criteria.ts'
import { runHarness } from './harness.ts'
import { runNoise } from './noise.ts'
import { runShortcuts } from './shortcuts.ts'
import { labelTemplate, runValidity } from './validity.ts'

// pnpm eval:meta <harness|shortcuts|noise|label-template|validity|scorecard>; see docs/EVAL_CHARTER.md §8.

function values(args: readonly string[], flag: string) {
  return args.flatMap((arg, index) => {
    if (arg === flag) {
      const value = args[index + 1]
      if (!value || value.startsWith('--')) throw new Error('Missing value for ' + flag)
      return [value]
    }
    return arg.startsWith(flag + '=') ? [arg.slice(flag.length + 1)] : []
  })
}
function single(args: readonly string[], flag: string) {
  const found = values(args, flag)
  if (found.length > 1) throw new Error('Duplicate option ' + flag)
  return found[0]
}
function positive(args: readonly string[], flag: string, fallback: number) {
  const raw = single(args, flag)
  const value = raw === undefined ? fallback : Number(raw)
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(flag + ' must be a positive integer')
  return value
}
function suites(args: readonly string[]): L1Suite[] {
  const selected = values(args, '--suite')
  for (const suite of selected) if (!isL1Suite(suite)) throw new Error('Unknown L1 suite: ' + suite)
  return selected.length ? selected as L1Suite[] : Object.keys(l1Suites) as L1Suite[]
}
const readJSONFile = async (path: string) => JSON.parse(await readFile(path, 'utf8')) as unknown

// Product mutants (docs/EVAL_CHARTER.md §3.1) run against the real product; their outcome is recorded here.
const productMutantSchema = z.object({ mutants: z.array(z.strictObject({
  id: z.string(), suite: z.string(), runId: z.string(), caught: z.boolean(),
})).min(1) })

async function scorecard(args: readonly string[]) {
  const runs = values(args, '--run')
  const labels = single(args, '--labels')
  const mutantsPath = single(args, '--product-mutants')
  const reviewsPath = single(args, '--reviews')
  const [harness, shortcuts] = await Promise.all([runHarness(), runShortcuts(reviewsPath ? await readJSONFile(reviewsPath) : undefined)])
  const mutants = mutantsPath ? productMutantSchema.parse(await readJSONFile(mutantsPath)).mutants : null
  const missed = mutants?.filter((mutant) => !mutant.caught) ?? []
  const noise = runs.length ? await runNoise(runs, positive(args, '--trials', 200)) : null
  const validity = labels ? await runValidity(await readJSONFile(labels)) : null
  const allSuites = Object.keys(l1Suites)
  const noiseCovered = noise !== null && allSuites.every((suite) => noise.suites.some((row) => row.suite === suite))
  const metrics: Record<string, { status: CriterionStatus; summary: unknown }> = {
    M1_noise: {
      status: !noise ? 'not_measured' : noise.status === 'fail' ? 'fail' : noiseCovered ? noise.status : 'not_measured',
      summary: noise ? noise.suites.map(({ suite, status, ...rest }) => ({ suite, status,
        evidence: 'evidence' in rest ? rest.evidence : null,
        wholeRunPairs: 'wholeRun' in rest ? { orderedPairs: rest.wholeRun.orderedPairs, devBlocked: rest.wholeRun.dev.blocked,
          holdoutBlocked: rest.wholeRun.holdout.blocked, disjointPairs: rest.wholeRun.disjointPairs,
          disjointBlocked: rest.wholeRun.disjointBlocked, blockRateUpper95: rest.wholeRun.blockRateUpper95 } : null,
        resampledBlockRate: 'resampledDiagnostic' in rest
          ? { dev: rest.resampledDiagnostic.dev.rate, holdout: rest.resampledDiagnostic.holdout.rate } : null,
        flipUnitShare: rest.flipUnitShare, ...('note' in rest && rest.note && { note: rest.note }) }))
        : 'pass --run <dev runId> for >= 3 independent same-commit --runs 1 runs of every L1 suite',
    },
    M2_sensitivity: {
      status: harness.status === 'fail' || missed.length ? 'fail' : !mutants ? 'not_measured' : harness.status,
      summary: { contractPassRate: harness.contractPassRate, passed: harness.passed, contracts: harness.contracts, misses: harness.misses,
        productMutants: mutants ? { recorded: mutants.length, missed }
          : 'not_measured: run the product faults in docs/EVAL_CHARTER.md §3.1 and pass --product-mutants <file>' },
    },
    M3_validity: {
      status: validity?.status ?? 'not_measured',
      summary: validity ? validity.suites.map(({ suite, status, n, ...rest }) => ({ suite, status, n,
        agreement: 'agreement' in rest ? rest.agreement : null, kappa: 'kappa' in rest ? rest.kappa : null }))
        : 'pass --labels <file> produced by label-template and filled by a human',
    },
    M4_discrimination: {
      status: shortcuts.status,
      summary: { degenerates: shortcuts.degenerates, cuePolicies: shortcuts.cuePolicies, probes: shortcuts.probes.map(({ units: _units, ...probe }) => probe) },
    },
  }
  const statuses = Object.values(metrics).map(({ status }) => status)
  return { complete: statuses.every((status) => status === 'pass'), failed: statuses.filter((status) => status === 'fail').length, metrics }
}

export async function metaCli(args: readonly string[]) {
  const [command, ...options] = args
  switch (command) {
    case 'harness': return runHarness(suites(options))
    case 'shortcuts': {
      const reviews = single(options, '--reviews')
      return runShortcuts(reviews ? await readJSONFile(reviews) : undefined)
    }
    case 'noise': return runNoise(values(options, '--run'), positive(options, '--trials', 200))
    case 'label-template': return labelTemplate(values(options, '--run'), positive(options, '--per-suite', 30))
    case 'validity': {
      const path = single(options, '--labels')
      if (!path) throw new Error('Missing option --labels')
      return runValidity(await readJSONFile(path))
    }
    case 'scorecard': return scorecard(options)
    default: throw new Error('Expected harness, shortcuts, noise, label-template, validity, or scorecard')
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const output = await metaCli(process.argv.slice(2))
    console.log(JSON.stringify(output, null, 2))
    // The scorecard is the charter's stop criterion: anything short of complete exits non-zero.
    if (output && typeof output === 'object' && (('complete' in output && !output.complete) ||
      ('status' in output && output.status === 'fail'))) process.exitCode = 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Meta-evaluation failed')
    process.exitCode = 1
  }
}
