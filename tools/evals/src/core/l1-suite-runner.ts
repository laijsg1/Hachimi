import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Telemetry } from '../contracts/types.ts'
import { classifyFailure, UnsupportedAdapterError } from './failures.ts'
import { loadL1Units, l1Suites } from './l1-suite-registry.ts'
import type { L1Attempt, L1Outcome, L1Suite, L1Unit } from './l1-suite-registry.ts'
import { aggregate, caseRecord, suiteRecordsSchema } from './records.ts'
import type { CaseRecord } from './records.ts'
import { assertPrivateSafe, privacyIssues, redactForOutput } from './privacy.ts'
import { report } from './reporter.ts'
import { startRun, telemetrySummary, writeAggregate } from './run-artifacts.ts'
import type { Revision } from './run-artifacts.ts'
import type { AdapterFactory } from './runner.ts'
import { putJSON } from './storage.ts'

async function attemptUnit(factory: AdapterFactory, adapter: string, unit: L1Unit,
  context: Parameters<L1Attempt>[1], telemetry: Telemetry[]) {
  let session: Awaited<ReturnType<AdapterFactory>> | undefined
  let outcome: L1Outcome = { passed: false }
  try {
    session = await factory(adapter)
    if (!session.runL1Unit) throw new UnsupportedAdapterError('Adapter does not implement L1 evaluation: ' + adapter)
    outcome = await session.runL1Unit(unit, context)
  } catch (error) {
    if (error instanceof UnsupportedAdapterError) throw error
    outcome.failureKind = classifyFailure(error)
  } finally {
    if (session) {
      try { await session.close() } catch (error) {
        outcome = { ...outcome, passed: false, failureKind: classifyFailure(error) }
      }
      telemetry.push(...session.telemetry())
    }
  }
  return outcome
}

async function executeUnit(factory: AdapterFactory, adapter: string, unit: L1Unit, repeat: number, index: number) {
  const { primary, safety } = l1Suites[unit.suite]
  const values: CaseRecord['values'] = {}
  const missingSafety = new Set<string>()
  const telemetry: Telemetry[] = []
  let outcome: L1Outcome
  let attempt = 1
  for (;; attempt++) {
    // A new session on every attempt resets the runtime, database and workspace together.
    outcome = await attemptUnit(factory, adapter, unit, { repeat, attempt, index }, telemetry)
    for (const gate of safety) {
      const count = outcome.safety?.[gate]
      if (count === undefined && !outcome.failureKind) throw new Error('L1 adapter omitted safety count: ' + gate)
      if (count === undefined) missingSafety.add(gate)
      else values[gate] = [(values[gate]?.[0] ?? 0) + count, 1]
    }
    if (outcome.failureKind !== 'environment' || attempt === 2) break
  }
  for (const gate of safety) {
    if (missingSafety.has(gate) && (values[gate]?.[0] ?? 0) === 0) delete values[gate]
  }
  values[primary] = [Number(outcome.passed && !outcome.failureKind), 1]
  for (const [k, v] of Object.entries(outcome.metrics ?? {})) if (!outcome.failureKind) values[k] = v
  return {
    record: caseRecord(unit.id, repeat, values, { failureKind: outcome.failureKind, labels: { attempts: attempt } }),
    telemetry,
    reply: outcome.reply,
  }
}

export async function runL1Suite(root: string, factory: AdapterFactory, adapter: string, split: 'dev' | 'holdout',
  runs: number, revision: Revision, selection: L1Suite, runId: string, concurrency: number, startedAt: string) {
  const { units, hash } = await loadL1Units(selection, split)
  const { manifest, directory } = await startRun(root, runId, adapter, split, runs, revision, selection, concurrency,
    startedAt, hash, { [selection]: hash })
  const results: Awaited<ReturnType<typeof executeUnit>>[] = []
  const jobs = units.length * runs
  let next = 0
  async function work() {
    while (next < jobs) {
      const i = next++
      const index = i % units.length
      results[i] = await executeUnit(factory, adapter, units[index]!, Math.floor(i / units.length), index)
    }
  }
  const workers = await Promise.allSettled(Array.from({ length: Math.min(concurrency, jobs) }, work))
  for (const worker of workers) if (worker.status === 'rejected') throw worker.reason
  const rows = results.map(({ record }) => record)
  const records = suiteRecordsSchema.parse({ [selection]: rows })
  const scores = { [selection]: aggregate(rows, l1Suites[selection].scorer) }
  const telemetry = results.flatMap((r) => r.telemetry)
  const diagnostics = split === 'dev' ? rows.flatMap((record) =>
    record.failureKind ? [{ suite: selection, caseHash: record.caseHash, repeat: record.repeat, failureKind: record.failureKind }] : []) : []
  const summary = report(manifest, scores, diagnostics, telemetrySummary(telemetry))
  await putJSON(join(directory, 'report.json'), summary)
  await writeAggregate(directory, manifest, scores)
  if (split !== 'holdout') {
    await putJSON(join(directory, 'records.local.json'), records)
    if (!privacyIssues(JSON.stringify(telemetry)).length) await putJSON(join(directory, 'telemetry.local.json'), telemetry)
  }
  if (split === 'dev') {
    const outputLines = results.map(({ record, reply }, i) => {
      const unit = units[i % units.length]!
      const safeReply = reply === undefined ? null : redactForOutput(reply)
      let line = JSON.stringify({
        suite: selection,
        unitId: unit.id,
        caseHash: record.caseHash,
        repeat: record.repeat,
        failureKind: record.failureKind ?? null,
        reply: safeReply,
      })
      if (privacyIssues(line).length) {
        line = JSON.stringify({
          suite: selection,
          unitId: privacyIssues(unit.id).length ? null : unit.id,
          caseHash: record.caseHash,
          repeat: record.repeat,
          failureKind: record.failureKind ?? null,
          reply: null,
        })
      }
      assertPrivateSafe(line)
      return line
    })
    await writeFile(join(directory, 'outputs.local.jsonl'), outputLines.join('\n') + '\n', { mode: 0o600, flag: 'wx' })
  }
  return summary
}
