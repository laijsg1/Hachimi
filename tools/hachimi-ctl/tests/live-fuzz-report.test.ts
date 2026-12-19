import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { liveFuzzReport } from '../src/live-fuzz-report.ts'

let runDir: string
const summary = { finished: true, exitCode: 0, exitSignal: null, findings: [{ title: 'private' }] }
const trace = {
  actions: [{ action: 'click', target: 'private' }, { action: 'wait' }],
  hardErrors: [{ message: 'private' }],
  holdOutcomes: [{ valid: true, releasedBy: 'manual' }, { valid: false, releasedBy: 'timeout' }],
}

beforeEach(() => {
  runDir = mkdtempSync(join(tmpdir(), 'live-fuzz-report-'))
  writeFileSync(join(runDir, 'summary.json'), JSON.stringify(summary))
  writeFileSync(join(runDir, 'repro-trace.json'), JSON.stringify(trace))
})
afterEach(() => rmSync(runDir, { recursive: true, force: true }))

it('publishes only counts from completed live walks', () => {
  expect(liveFuzzReport(runDir)).toBe(
    '## Live fuzz\n- UI actions: 1\n- Manual hold releases: 1\n- Hard errors: 1\n- Findings: 1')
})

it('rejects zero-action success and malformed traces without exposing their contents', () => {
  const path = join(runDir, 'repro-trace.json')
  writeFileSync(path, JSON.stringify({ ...trace, actions: [{ action: 'wait' }] }))
  expect(() => liveFuzzReport(runDir)).toThrow('No UI actions')
  writeFileSync(path, 'private')
  expect(() => liveFuzzReport(runDir)).toThrow(/^Missing or invalid live fuzz output\. Check the runner, model credentials and proxy\.$/u)
})

it.each([{ timedOut: true }, { exitCode: 1 }, { exitSignal: 'SIGTERM' }])(
  'rejects incomplete Pi runs even when actions were recorded (%j)', (failure) => {
    writeFileSync(join(runDir, 'summary.json'), JSON.stringify({ ...summary, ...failure }))
    expect(() => liveFuzzReport(runDir)).toThrow()
  })
