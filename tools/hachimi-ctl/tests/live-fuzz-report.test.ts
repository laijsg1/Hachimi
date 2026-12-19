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
    '## Live fuzz\n- UI actions: 1\n- Walk-only manual hold releases: 1\n- Hard errors: 1\n- Findings: 1')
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

it('keeps ruled-out observations without PNGs in the report and passes the run', () => {
  const { dest } = recordWalk()
  const path = join(runDir, 'summary.json')
  const walk = JSON.parse(readFileSync(path, 'utf8'))
  const excluded = { ...walk.findings[0], status: 'expected_behavior', screenshot: null }
  walk.findings = [excluded, { ...excluded, title: 'Narrow bubble' }]
  writeFileSync(path, JSON.stringify(walk))
  const result = prepareLiveFuzzReport(runDir, dest, sha)
  expect(result.failure).toBe('')
  expect(result.markdown).toContain('Findings: 2')
  for (const report of [result.markdown, readFileSync(join(dest, 'report.md'), 'utf8')]) {
    expect(report).toContain('expected_behavior')
    expect(report).not.toContain('Missing screenshot')
    expect(report).not.toContain('Incomplete run')
  }
  expect(JSON.parse(readFileSync(join(dest, 'repro-trace.json'), 'utf8')).findings)
    .toMatchObject([{ screenshot: null }, { title: 'Narrow bubble', screenshot: null }])
})

it.each(['suspected', 'reproduced', 'confirmed', 'infrastructure_issue', 'unknown'])(
  'still requires a PNG for %s when another finding is ruled out', status => {
    const { dest } = recordWalk()
    const path = join(runDir, 'summary.json')
    const walk = JSON.parse(readFileSync(path, 'utf8'))
    const observation = { ...walk.findings[0], status: 'expected_behavior' }
    walk.findings = [observation, { ...observation, status, screenshot: null }]
    writeFileSync(path, JSON.stringify(walk))
    const result = prepareLiveFuzzReport(runDir, dest, sha)
    expect(result.failure).toContain('missing PNG')
    expect(readFileSync(join(dest, 'BUG-1.png'))).toEqual(png)
    expect(result.markdown).toContain('Missing screenshot')
  })

it('requires the reasoning for a ruled-out observation even without a PNG', () => {
  const { dest } = recordWalk()
  const path = join(runDir, 'summary.json')
  const walk = JSON.parse(readFileSync(path, 'utf8'))
  Object.assign(walk.findings[0], { status: 'expected_behavior', screenshot: null, evidence: '' })
  writeFileSync(path, JSON.stringify(walk))
  expect(prepareLiveFuzzReport(runDir, dest, sha).failure).toContain('Incomplete bug report')
})

const race = {
  heldAt: 100, stoppedAt: 200, followUpAt: 250, acceptedAt: 300, releasedAt: 400, reconciledAt: 500,
  bufferedCount: 5, releasedBy: 'manual', pairing: 'private',
}

function sampledWalk() {
  const { dest } = recordWalk()
  const path = join(runDir, 'repro-trace.json')
  const input = JSON.parse(readFileSync(path, 'utf8'))
  input.sampling = { seed: 12345, draws: [{ count: 3, index: 2, text: 'private' }], checkpoints: [1, 'private'] }
  input.actions[0].draw = 1
  writeFileSync(path, JSON.stringify(input))
  return { dest, racePath: join(runDir, 'proof.json') }
}

it.each([
  null, { releasedBy: 'timeout' }, { bufferedCount: 0 }, { stoppedAt: 90 }, { acceptedAt: 410 },
  { reconciledAt: undefined }, { followUpAt: 3300, acceptedAt: 3400, releasedAt: 3500, reconciledAt: 3600 },
])('rejects missing or invalid race evidence even with a valid manual walk hold (%j)', override => {
  const { dest, racePath } = sampledWalk()
  if (override) writeFileSync(racePath, JSON.stringify({ ...race, ...override }))
  const report = prepareLiveFuzzReport(runDir, dest, sha, 1, racePath)
  expect(report.failure).toContain('streaming race')
  expect(JSON.parse(readFileSync(join(dest, 'repro-trace.json'), 'utf8')).race).toBeNull()
})

it('links the reproducible draw to the actual click and drops untrusted extra fields', () => {
  const { dest, racePath } = sampledWalk()
  writeFileSync(racePath, JSON.stringify(race))
  const report = prepareLiveFuzzReport(runDir, dest, sha, 1, racePath)
  expect(report.markdown).toContain('follow-up in 50 ms')
  expect(report.failure).toBe('')
  expect(report.markdown).toContain('control 3 of 3 → action 1')
  const exported = readFileSync(join(dest, 'repro-trace.json'), 'utf8')
  expect(exported).not.toContain('private')
  expect(JSON.parse(exported).sampling).toMatchObject({
    seed: 12345, draws: [{ action: 1, count: 3, index: 2 }], checkpoints: [1],
  })
})

it.each(['no seed', 'no match', 'wrong index', 'only choice', 'wrong event', 'repeated draw'])(
  'rejects unverifiable walk coverage (%s)', kind => {
    const { dest } = recordWalk()
    const path = join(runDir, 'repro-trace.json')
    const input = JSON.parse(readFileSync(path, 'utf8'))
    input.sampling = {
      seed: kind === 'no seed' ? undefined : 12345,
      draws: [{ count: kind === 'only choice' ? 1 : 3, index: kind === 'wrong index' ? 0 : 2 }],
    }
    input.actions = Array.from({ length: 25 }, () => ({
      action: kind === 'wrong event' ? 'submit' : 'click', draw: kind === 'no match' ? undefined : 1,
    }))
    writeFileSync(path, JSON.stringify(input))
    expect(prepareLiveFuzzReport(runDir, dest, sha, kind === 'repeated draw' ? 25 : 5).failure)
      .toContain('Insufficient verified random clicks')
  })
