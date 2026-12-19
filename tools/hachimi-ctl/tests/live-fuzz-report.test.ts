import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { addFinding } from '../src/fuzz-report-bug.ts'
import { liveFuzzReport, prepareLiveFuzzReport } from '../src/live-fuzz-report.ts'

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

const sha = 'd'.repeat(40)
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

function recordWalk() {
  const screenshot = join(runDir, 'screenshots', 'audit-response.png')
  mkdirSync(join(runDir, 'screenshots'))
  writeFileSync(screenshot, png)
  const finding = addFinding({
    runDir, title: 'Clipped text', surface: '390×844 zh-CN light', screenshot,
    steps: '1. Open menu\n2. Tap settings', actual: 'Only half the text is visible',
    expected: 'Full label', evidence: 'Reproduced after reload hachimi-pair-v1:privatePairingData',
  })
  writeFileSync(join(runDir, 'summary.json'), JSON.stringify({ ...summary, mode: 'external', findings: [finding] }))
  writeFileSync(join(runDir, 'repro-trace.json'), JSON.stringify({
    ...trace, assistantReplies: 1, completedTurns: 1,
    actions: [{ action: 'click', target: { value: 'private', text: 'Settings' } }],
    hardErrors: [{ message: 'Bearer privateBearerToken', stack: 'private' }],
  }))
  return { dest: join(runDir, 'public'), screenshot: finding.screenshot! }
}

it('exports only selected evidence and reproducible steps, without credentials or input values', () => {
  const { dest } = recordWalk()
  const result = prepareLiveFuzzReport(runDir, dest, sha)
  expect(result.failure).toBe('')
  expect(readdirSync(dest).sort()).toEqual(['BUG-1.png', 'audit-response.png', 'report.md', 'repro-trace.json'])
  expect(readFileSync(join(dest, 'BUG-1.png'))).toEqual(png)
  const markdown = readFileSync(join(dest, 'report.md'), 'utf8')
  const repro = readFileSync(join(dest, 'repro-trace.json'), 'utf8')
  expect(markdown).toContain('![BUG-1](BUG-1.png)')
  expect(result.markdown).toContain('2. Tap settings')
  expect(JSON.parse(repro)).toMatchObject({ sha, actions: [{ label: 'Settings' }], findings: [{ expected: 'Full label' }] })
  expect(result.markdown + markdown + repro).not.toContain('private')
})

it.each(['link', 'missing', 'invalid'])('keeps partial findings and fails on %s screenshot', kind => {
  const { dest, screenshot } = recordWalk()
  rmSync(screenshot)
  if (kind === 'link') symlinkSync(join(runDir, 'screenshots', 'audit-response.png'), screenshot)
  if (kind === 'invalid') writeFileSync(screenshot, 'private')
  const result = prepareLiveFuzzReport(runDir, dest, sha)
  expect(result.failure).toContain('missing PNG')
  expect(result.markdown).toContain('Clipped text')
  expect(readdirSync(dest)).not.toContain('BUG-1.png')
})

it('rejects an empty conversation even when clicks and a screenshot exist', () => {
  const { dest } = recordWalk()
  writeFileSync(join(runDir, 'repro-trace.json'), JSON.stringify(trace))
  expect(prepareLiveFuzzReport(runDir, dest, sha).failure).toContain('real agy')
})

it('recovers journaled reports even when the walk was interrupted before summary creation', () => {
  const { dest } = recordWalk()
  rmSync(join(runDir, 'summary.json'))
  const result = prepareLiveFuzzReport(runDir, dest, sha)
  expect(result.failure).toContain('did not complete')
  expect(result.markdown).toContain('Clipped text')
  expect(readdirSync(dest)).toContain('BUG-1.png')
})
