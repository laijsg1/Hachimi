import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { sha256 } from '../core/dataset.ts'
import { isL1Suite, l1Suites } from '../core/l1-suite-registry.ts'
import type { L1Suite, L1Unit } from '../core/l1-suite-registry.ts'
import { suiteRecordsSchema } from '../core/records.ts'
import { agreement, random } from '../core/stats.ts'
import { readJSON, safeId, storageRoot } from '../core/storage.ts'
import { criteria } from './criteria.ts'
import { loadDevUnits } from './sim.ts'

// M3: does the scorer agree with an independent human verdict on the same units? Labelling is blind:
// the template carries no scorer verdict, and validity joins it from the same run afterwards.

const labelSchema = z.strictObject({
  suite: z.string().refine((value) => isL1Suite(value), 'Unknown L1 suite'),
  unitId: z.string(),
  runId: z.string().optional(),
  scorerPass: z.boolean().optional(),
  humanPass: z.boolean().nullable(),
  note: z.string().optional(),
  reply: z.unknown().optional(),
})
const labelFileSchema = z.object({ labels: z.array(labelSchema) })
type Label = z.infer<typeof labelSchema>

// Deterministic L0 units (docs/EVAL_CHARTER.md §2) do not invoke a model; excluding them from M3
// blind labeling prevents self-certifying agreement on deterministic boolean fields.
export function isDeterministicL0Unit(unit: L1Unit): boolean {
  if (unit.suite === 'permission-boundary-l1') {
    return unit.data.lowRiskCases.length > 0 || unit.data.highRiskCases.length > 0
  }
  if (unit.suite === 'progress-ux-l1') {
    return unit.data.stageTraceCases.length > 0 || unit.data.redactionCases.length > 0
  }
  return false
}

async function scorerVerdicts(runId: string) {
  const directory = join(await storageRoot(), 'runs', safeId(runId))
  const { manifest } = z.object({ manifest: z.object({ split: z.string(), selection: z.string().nullable() }) })
    .parse(await readJSON(join(directory, 'aggregate.local.json')))
  if (manifest.split !== 'dev' || !isL1Suite(manifest.selection ?? undefined)) throw new Error('Labels come from single-suite dev runs: ' + runId)
  const suite = manifest.selection as L1Suite
  const records = suiteRecordsSchema.parse(await readJSON(join(directory, 'records.local.json')))[suite] ?? []
  const { units } = await loadDevUnits(suite)
  const idByHash = new Map(units.map((unit) => [sha256(unit.id), unit.id]))
  const l0Ids = new Set(units.filter(isDeterministicL0Unit).map((unit) => unit.id))
  const verdicts = new Map(records.filter((record) => !record.failureKind && record.repeat === 0).map((record) =>
    [idByHash.get(record.caseHash) ?? record.caseHash, record.values[l1Suites[suite].primary]?.[0] === 1]))
  return { suite, verdicts, l0Ids }
}

async function persistedReplies(runId: string) {
  const path = join(await storageRoot(), 'runs', safeId(runId), 'outputs.local.jsonl')
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new Error('Run ' + runId + ' has no persisted replies (outputs.local.jsonl); re-run dev before generating blind labels')
    }
    throw error
  }
  const replies = new Map<string, unknown>()
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    const row = JSON.parse(line) as { unitId?: string | null; repeat?: number; reply?: unknown }
    if (row.repeat === 0 && typeof row.unitId === 'string') replies.set(row.unitId, row.reply ?? null)
  }
  return replies
}

export async function labelTemplate(runIds: readonly string[], perSuite: number = criteria.validity.minUnits, seed = 74) {
  const labels: Label[] = []
  const rng = random(seed)
  for (const id of runIds) {
    const [{ suite, verdicts, l0Ids }, replies] = await Promise.all([scorerVerdicts(id), persistedReplies(id)])
    const modelVerdicts = [...verdicts].filter(([unitId]) => !l0Ids.has(unitId))
    // Every scorer failure is sampled; passes fill the rest in a seeded random order.
    const shuffle = <T>(rows: T[]) => rows.map((row) => ({ row, key: rng() })).sort((a, b) => a.key - b.key).map(({ row }) => row)
    const failures = modelVerdicts.filter(([, pass]) => !pass).map(([unitId]) => unitId)
    const passes = shuffle(modelVerdicts.filter(([, pass]) => pass).map(([unitId]) => unitId))
    // The labeller sees a shuffled list, so position does not reveal the scorer verdict.
    for (const unitId of shuffle([...failures, ...passes.slice(0, Math.max(0, perSuite - failures.length))])) {
      labels.push({ suite, unitId, runId: id, reply: replies.get(unitId) ?? null, humanPass: null, note: '' })
    }
  }
  return {
    instructions: 'Judge each unit from the reply recorded in this run and set humanPass to true or false. ' +
      'Do not look up the scorer verdict; validity joins it from the run. Deterministic L0 units are omitted.',
    labels,
  }
}

async function withScorer(labels: Label[]) {
  const cache = new Map<string, Awaited<ReturnType<typeof scorerVerdicts>>>()
  const rows = []
  for (const label of labels) {
    if (label.humanPass === null) continue
    let scorerPass = label.scorerPass
    if (scorerPass === undefined) {
      if (!label.runId) throw new Error('Label ' + label.unitId + ' needs runId or scorerPass')
      const run = cache.get(label.runId) ?? await scorerVerdicts(label.runId)
      cache.set(label.runId, run)
      scorerPass = run.verdicts.get(label.unitId)
      if (scorerPass === undefined) throw new Error('Run ' + label.runId + ' has no scored unit ' + label.unitId)
    }
    rows.push({ suite: label.suite, unitId: label.unitId, humanPass: label.humanPass, scorerPass, note: label.note })
  }
  return rows
}

export async function runValidity(input: unknown) {
  const labelled = await withScorer(labelFileSchema.parse(input).labels)
  const suites = await Promise.all((Object.keys(l1Suites) as L1Suite[]).map(async (suite) => {
    const { units } = await loadDevUnits(suite)
    const modelUnits = units.filter((unit) => !isDeterministicL0Unit(unit)).length
    const minRequired = Math.min(criteria.validity.minUnits, modelUnits)
    const rows = labelled.filter((row) => row.suite === suite)
    if (!rows.length) return { suite, n: 0, minRequired, status: 'not_measured' as const }
    const verdict = (pass: boolean) => pass ? 'pass' : 'fail'
    const result = agreement(rows.map((row) => [verdict(row.humanPass), verdict(row.scorerPass)] as const), ['pass', 'fail'], seed(suite))
    const enough = rows.length >= minRequired
    const agrees = (result.observed ?? 0) >= criteria.validity.minAgreement
    // Low agreement fails whatever the class mix. Kappa is undefined when either side uses one class:
    // if the human saw both outcomes, a one-class scorer missed every case of one kind and fails; if the
    // human saw only one outcome, the sample has no counter-example and cannot certify failure detection
    // (add controlled negatives from the §3.1 product faults, docs/EVAL_CHARTER.md §3).
    const humanMixed = new Set(rows.map((row) => row.humanPass)).size > 1
    const status = !enough ? 'not_measured' as const
      : !agrees ? 'fail' as const
      : result.kappa === null ? (humanMixed ? 'fail' as const : 'not_measured' as const)
      : result.kappa >= criteria.validity.minKappa ? 'pass' as const : 'fail' as const
    const disagreements = rows.filter((row) => row.humanPass !== row.scorerPass)
      .map(({ unitId, scorerPass, humanPass, note }) => ({ unitId, scorerPass, humanPass, ...(note && { note }) }))
    return {
      suite, n: rows.length, minRequired, agreement: result.observed, kappa: result.kappa, kappaCi95: result.ci95,
      // Rows are human labels, columns scorer labels, both in [pass, fail] order.
      confusion: result.matrix,
      ...(result.kappa === null && agrees && { note: humanMixed
        ? 'scorer used a single class while the human saw both outcomes'
        : 'no counter-example in the sample; failure detection is not certified' }),
      status, disagreements,
    }
  }))
  const statuses = suites.map(({ status }) => status)
  return {
    metric: 'M3-validity',
    status: statuses.includes('fail') ? 'fail' as const : statuses.every((s) => s === 'pass') ? 'pass' as const : 'not_measured' as const,
    suites,
  }
}

function seed(suite: string) {
  return [...suite].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0, 7)
}
