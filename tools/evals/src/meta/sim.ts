import { randomUUID } from 'node:crypto'
import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Target } from '../contracts/targets.ts'
import type { Verdict } from '../contracts/types.ts'
import { l1Suites, loadL1Units } from '../core/l1-suite-registry.ts'
import type { L1Outcome, L1Suite, L1Unit } from '../core/l1-suite-registry.ts'
import { runL1Suite } from '../core/l1-suite-runner.ts'
import { aggregate, suiteRecordsSchema } from '../core/records.ts'
import { compareRuns } from '../core/reporter.ts'
import type { AdapterFactory } from '../core/runner.ts'
import { makeRun, readJSON, storageRoot } from '../core/storage.ts'
import { writeAggregate } from '../core/run-artifacts.ts'

// The meta-evaluation drives the production L1 runner, aggregator and comparator with scripted
// outcomes. Only dev units are loaded; holdout-shaped summaries are synthesized from dev records.

export type Behavior = (unit: L1Unit, context: { index: number; attempt: number; repeat: number }) => L1Outcome

export async function withSimRoot<T>(body: (root: string) => Promise<T>): Promise<T> {
  const parent = await mkdtemp(join(tmpdir(), 'hachimi-meta-'))
  try {
    return await body(await storageRoot(join(parent, 'store')))
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
}

const devUnits = new Map<L1Suite, Promise<{ units: L1Unit[]; hash: string }>>()
export function loadDevUnits(suite: L1Suite) {
  let loaded = devUnits.get(suite)
  if (!loaded) devUnits.set(suite, loaded = loadL1Units(suite, 'dev'))
  return loaded
}

function scriptedFactory(behavior: Behavior): AdapterFactory {
  return async () => ({
    target: {} as Target,
    telemetry: () => [],
    close: async () => {},
    runL1Unit: async (unit, { index, attempt, repeat }) => behavior(unit, { index, attempt, repeat }),
  })
}

const revision = { commit: 'meta-evaluation', fingerprint: 'meta-evaluation', snapshot: null }

export async function scriptedRun(root: string, suite: L1Suite, behavior: Behavior, runs = 1): Promise<string> {
  const runId = 'meta-' + randomUUID()
  await runL1Suite(root, scriptedFactory(behavior), 'meta-scripted', 'dev', runs, revision, suite, runId, 8, new Date().toISOString())
  return runId
}

// Re-score a scripted dev run and keep only the verdict summary, exactly as a holdout run persists it.
export async function asHoldoutSummary(root: string, runId: string): Promise<string> {
  const holdoutId = runId + '-h'
  // A replayed run can take part in several comparisons; its holdout summary is written once.
  if (await access(join(root, 'runs', holdoutId, 'aggregate.local.json')).then(() => true, () => false)) return holdoutId
  const directory = join(root, 'runs', runId)
  const { manifest } = await readJSON(join(directory, 'aggregate.local.json')) as { manifest: Parameters<typeof writeAggregate>[1] }
  const records = suiteRecordsSchema.parse(await readJSON(join(directory, 'records.local.json')))
  const scores = Object.fromEntries(Object.entries(records).map(([suite, rows]) =>
    [suite, aggregate(rows, l1Suites[suite as L1Suite].scorer)]))
  await writeAggregate(await makeRun(root, holdoutId), { ...manifest, runId: holdoutId, split: 'holdout' }, scores)
  return holdoutId
}

export type ComparisonView = { verdict: Verdict; reason?: string; failedGates: string[]; primaryDelta: number | null }

export async function compareSuite(root: string, suite: L1Suite, baseline: string, candidate: string,
  options: { requireImprovement?: boolean } = {}): Promise<ComparisonView> {
  const primary = l1Suites[suite].primary
  const result = (await compareRuns(root, baseline, candidate,
    options.requireImprovement ? { requireImprovement: [primary] } : {})).suites[suite]
  if (!result) throw new Error('Comparison omitted suite ' + suite)
  const delta = result.metrics[primary]
  return { verdict: result.verdict, ...(result.reason && { reason: result.reason }), failedGates: result.failedGates,
    primaryDelta: typeof delta === 'number' ? delta : null }
}

export async function primaryPoint(root: string, runId: string, suite: L1Suite): Promise<number | null> {
  const { suites } = await readJSON(join(root, 'runs', runId, 'aggregate.local.json')) as
    { suites: Record<string, { metrics?: Record<string, number | null> }> }
  return suites[suite]?.metrics?.[l1Suites[suite].primary] ?? null
}
