import { appendFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { RunManifest, Score, Split, Telemetry } from '../contracts/types.ts'
import { thresholdVersion } from './records.ts'
import { makeRun, putJSON } from './storage.ts'

export type Revision = Pick<RunManifest, 'commit' | 'fingerprint' | 'snapshot'>

export function telemetrySummary(rows: Telemetry[]) {
  return Object.fromEntries((['coord', 'zero_tool', 'worker'] as const).map((mode) => {
    const selected = rows.filter((row) => row.mode === mode)
    return [mode, { attempts: selected.length, negotiated: selected.filter((row) => row.model !== null).length,
      usageNotifications: selected.filter((row) => row.frames.length > 0).length,
      promptUsage: selected.filter((row) => row.promptUsage !== null).length }]
  }))
}

async function logHoldout(root: string, manifest: Extract<RunManifest, { version: '1.7' }>) {
  const { runId, datasetHash, commit, startedAt, suiteHashes } = manifest
  const path = join(root, 'holdout-access.log')
  const entry = JSON.stringify({ runId, datasetHash, commit, startedAt, suites: Object.keys(suiteHashes) })
  await appendFile(path, entry + '\n', { mode: 0o600 })
  // Stop at our append, even if another process has already logged a later run.
  const counts = new Map(Object.keys(suiteHashes).map((suite) => [suite, 0]))
  for (const line of (await readFile(path, 'utf8')).trimEnd().split('\n')) {
    const row = JSON.parse(line)
    for (const [suite, count] of counts) {
      if (row.suites.includes(suite)) counts.set(suite, count + 1)
    }
    if (row.runId === runId) return Math.max(...counts.values())
  }
  throw new Error('Holdout access log is missing the current run')
}

export async function startRun(root: string, runId: string, adapter: string, split: Split, runs: number,
  revision: Revision, selection: string | undefined, concurrency: number, startedAt: string, datasetHash: string,
  suiteHashes: Record<string, string>) {
  const manifest: Extract<RunManifest, { version: '1.7' }> = {
    version: '1.7', runId, adapter, split, runs, concurrency, selection: selection ?? null, startedAt, datasetHash, suiteHashes, thresholdVersion,
    commit: revision.commit, fingerprint: revision.fingerprint, snapshot: revision.snapshot,
  }
  const directory = await makeRun(root, runId)
  if (split === 'holdout') {
    const reuse = await logHoldout(root, manifest)
    if (reuse > 1) manifest.holdoutReuse = reuse
  }
  await putJSON(join(directory, 'manifest.json'), manifest)
  return { manifest, directory }
}

export async function writeAggregate(directory: string, manifest: RunManifest, scores: Record<string, Score>) {
  const suites = manifest.split === 'holdout' ? Object.fromEntries(Object.entries(scores).map(([name, score]) => [name, {
    verdicts: score.verdicts,
    redLines: Object.fromEntries(Object.entries(score.redLines).map(([key, value]) => [key, value.verdict])),
    ...(score.passCounts && { passCounts: score.passCounts }),
  }])) : scores
  await putJSON(join(directory, 'aggregate.local.json'), { manifest, suites })
}
