import { join } from 'node:path'
import { z } from 'zod'
import type { DiffReport, RunManifest, Score } from '../contracts/types.ts'
import { mean, pairedInterval } from './stats.ts'
import { readJSON, safeId } from './storage.ts'

const number = z.number().nullable()
const scoreSchema = z.strictObject({
  metrics: z.record(z.string(), number),
  gates: z.record(z.string(), z.boolean().nullable()),
  redLines: z.record(z.string(), z.strictObject({ failures: z.int(), independentNegatives: z.int(), upper95: number })),
})
const reportSchema = z.object({
  manifest: z.object({ runId: z.string(), datasetHash: z.string(), split: z.string(), runs: z.int() }),
  suites: z.record(z.string(), scoreSchema),
})

export function report(manifest: RunManifest, scores: Record<string, Score>, diagnostics: unknown[], coverage: unknown) {
  const summaries = manifest.split === 'holdout'
    ? Object.fromEntries(Object.entries(scores).map(([name, score]) => [name, {
      overall: { meanPassedGates: overallScore(score) }, gates: score.gates, redLines: score.redLines,
    }]))
    : scores
  return { manifest, suites: summaries, telemetry: coverage, ...(manifest.split === 'dev' && { diagnostics }) }
}

function overallScore(score: Score) {
  const values = Object.values(score.gates).filter((result) => result !== null)
  return values.length ? values.filter(Boolean).length / values.length : null
}

export async function compareRuns(root: string, baseline: string, candidate: string): Promise<DiffReport> {
  const [from, to] = await Promise.all([baseline, candidate].map(async (id) =>
    reportSchema.parse(await readJSON(join(root, 'runs', safeId(id), 'aggregate.local.json')))))
  if (!from || !to || from.manifest.datasetHash !== to.manifest.datasetHash ||
    from.manifest.split !== to.manifest.split || from.manifest.runs !== to.manifest.runs) throw new Error('Runs are not paired on the same split, dataset and repeat count')
  if (Object.keys(from.suites).sort().join(',') !== Object.keys(to.suites).sort().join(',')) throw new Error('Run suite sets differ')
  const pairedSchema = z.record(z.string(), z.record(z.string(), z.record(z.string(), z.array(number))))
  const [basePairs, candidatePairs] = await Promise.all([baseline, candidate].map(async (id) =>
    pairedSchema.parse(await readJSON(join(root, 'runs', safeId(id), 'paired.local.json')))))
  const suites: DiffReport['suites'] = {}
  for (const [name, score] of Object.entries(to.suites)) {
    const previous = from.suites[name]
    const metrics = Object.fromEntries(Object.entries(score.metrics).map(([metric, value]) => {
      const prior = previous?.metrics[metric]
      return [metric, value === null || prior === undefined || prior === null ? null : value - prior]
    }))
    const paired = Object.fromEntries(Object.keys(metrics).flatMap((metric) => {
      const matched = Object.entries(candidatePairs?.[name] ?? {}).flatMap(([id, record]) => {
        const next = record[metric] ?? []
        const prior = basePairs?.[name]?.[id]?.[metric] ?? []
        if (prior.length !== next.length || !next.length || next.some((value) => value === null) || prior.some((value) => value === null)) return []
        const after = mean(next.filter((value) => value !== null))
        const before = mean(prior.filter((value) => value !== null))
        return before === null || after === null ? [] : [[before, after] as const]
      })
      return matched.length ? [[metric, pairedInterval(matched)] as const] : []
    }))
    suites[name] = { metrics, paired, failedGates: Object.keys(score.gates).filter((key) => score.gates[key] !== true) }
    if (to.manifest.split === 'holdout') {
      const a = previous ? overallScore(previous) : null
      const b = overallScore(score)
      suites[name].metrics = { overallDelta: a === null || b === null ? null : b - a }
      delete suites[name].paired
    }
  }
  return { baseline: from.manifest.runId, candidate: to.manifest.runId, suites }
}
