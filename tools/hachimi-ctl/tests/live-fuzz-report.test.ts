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

function sampledWalk(opts?: {
  steps?: number
  mobileCount?: number
  replies?: number
  completed?: number
  hardErrors?: Record<string, unknown>[]
  withZh?: boolean
  withResponse?: boolean
  findings?: Record<string, unknown>[]
  viewportWidths?: (number | undefined)[]
}) {
  const { dest, screenshot } = recordWalk()
  if (opts?.withResponse === false) {
    rmSync(join(runDir, 'screenshots', 'audit-response.png'))
  }
  if (opts?.withZh !== false) {
    writeFileSync(join(runDir, 'screenshots', 'audit-zh.png'), png)
  }
  const steps = opts?.steps ?? 1
  const mobileCount = opts?.mobileCount ?? Math.ceil(steps * 0.3)
  const drawsCount = Math.ceil(steps / 5)
  const draws = Array.from({ length: drawsCount }, (_, i) => {
    const draw = i + 1
    // Deterministic mulberry32 index for seed 12345 and count 3
    let t = (12345 + Math.imul(draw, 0x6d2b79f5)) | 0
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    const index = Math.floor(((t ^ (t >>> 14)) >>> 0) / 0x100000000 * 3)
    return { count: 3, index, text: 'private' }
  })
  const actions = Array.from({ length: steps }, (_, i) => {
    const width = opts?.viewportWidths
      ? opts.viewportWidths[i]
      : (i < mobileCount ? 390 : 1280)
    return {
      action: 'click',
      draw: i < drawsCount ? i + 1 : undefined,
      viewport: width === undefined ? undefined : { width, height: 844 },
      target: { tag: 'button', text: `Settings ${i}` },
    }
  })
  const path = join(runDir, 'repro-trace.json')
  const input = JSON.parse(readFileSync(path, 'utf8'))
  input.sampling = { seed: 12345, draws, checkpoints: [1, 'private'] }
  input.actions = actions
  input.assistantReplies = opts?.replies ?? (steps >= 30 ? 2 : 1)
  input.completedTurns = opts?.completed ?? (steps >= 30 ? 2 : 1)
  input.hardErrors = opts?.hardErrors ?? []
  input.holdOutcomes = [{ stream: 'ws', match: 'turn.stream', when: 'after', status: 'released', bufferedCount: 4, valid: true, releasedBy: 'manual', heldDurationMs: 500, endedAtMs: 1000 }]
  writeFileSync(path, JSON.stringify(input))
  if (opts?.findings !== undefined) {
    const summaryPath = join(runDir, 'summary.json')
    const walk = JSON.parse(readFileSync(summaryPath, 'utf8'))
    walk.findings = opts.findings.map(f => ({
      title: 'Finding', severity: 'P2', status: 'suspected', surface: '390×844 zh-CN',
      steps: '1. Tap', expected: 'OK', actual: 'Issue', evidence: 'Checked', screenshot,
      ...f,
    }))
    writeFileSync(summaryPath, JSON.stringify(walk))
  }
  return { dest, racePath: join(runDir, 'proof.json'), screenshot }
}

it.each([
  null, { releasedBy: 'timeout' }, { bufferedCount: 0 }, { stoppedAt: 90 }, { acceptedAt: 410 },
  { reconciledAt: undefined }, { followUpAt: 3300, acceptedAt: 3400, releasedAt: 3500, reconciledAt: 3600 },
  { blockingHardErrors: -1 }, { blockingHardErrors: 'bad' },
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
  expect(JSON.parse(exported)).toMatchObject({
    blockingHardErrors: 0,
    advisoryHardErrors: 0,
    distinctClickedControls: 1,
    narrowMatchedDraws: 1,
    sampling: { seed: 12345, draws: [{ action: 1, count: 3, index: 2 }], checkpoints: [1] },
    holds: [{ status: 'released', bufferedCount: 4, releasedBy: 'manual', valid: true }],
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

it('blocks on non-console hard errors while keeping standalone console_error advisory', () => {
  const advisory = sampledWalk({ hardErrors: [{ kind: 'console_error', message: 'noisy warning' }] })
  writeFileSync(advisory.racePath, JSON.stringify(race))
  const advisoryReport = prepareLiveFuzzReport(runDir, advisory.dest, sha, 1, advisory.racePath)
  expect(advisoryReport.failure).toBe('')
  expect(JSON.parse(readFileSync(join(advisory.dest, 'repro-trace.json'), 'utf8'))).toMatchObject({
    blockingHardErrors: 0, advisoryHardErrors: 1,
  })

  const blockingDir = mkdtempSync(join(tmpdir(), 'live-fuzz-blocking-'))
  const prev = runDir
  try {
    runDir = blockingDir
    const blocking = sampledWalk({ hardErrors: [{ kind: 'pageerror', message: 'boom' }] })
    writeFileSync(blocking.racePath, JSON.stringify(race))
    const blockingReport = prepareLiveFuzzReport(runDir, blocking.dest, sha, 1, blocking.racePath)
    expect(blockingReport.failure).toContain('Blocking hard errors recorded during walk (1)')
    expect(JSON.parse(readFileSync(join(blocking.dest, 'repro-trace.json'), 'utf8'))).toMatchObject({
      blockingHardErrors: 1, advisoryHardErrors: 0,
    })
  } finally {
    runDir = prev
    rmSync(blockingDir, { recursive: true, force: true })
  }
})

it('fails CI on confirmed/reproduced P0/P1 findings and keeps others advisory', () => {
  const cases: { severity: string, status: string, shouldFail: boolean }[] = [
    { severity: 'P0', status: 'confirmed', shouldFail: true },
    { severity: 'P1', status: 'reproduced', shouldFail: true },
    { severity: 'P1', status: 'suspected', shouldFail: false },
    { severity: 'P2', status: 'confirmed', shouldFail: false },
    { severity: 'P0', status: 'expected_behavior', shouldFail: false },
  ]
  for (const c of cases) {
    const dir = mkdtempSync(join(tmpdir(), 'live-fuzz-sev-'))
    try {
      const prev = runDir
      runDir = dir
      const { dest, racePath } = sampledWalk({
        findings: [{ severity: c.severity, status: c.status }],
      })
      writeFileSync(racePath, JSON.stringify(race))
      const report = prepareLiveFuzzReport(runDir, dest, sha, 1, racePath)
      if (c.shouldFail) {
        expect(report.failure).toContain('Confirmed/reproduced P0/P1 finding(s)')
      } else {
        expect(report.failure).toBe('')
      }
      runDir = prev
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

it('accumulates independent failures without masking confirmed P1 bugs or blocking errors', () => {
  const { dest, racePath } = sampledWalk({
    hardErrors: [{ kind: 'http_5xx', status: 500, message: 'err' }],
    findings: [{ severity: 'P1', status: 'confirmed' }],
  })
  const summaryPath = join(runDir, 'summary.json')
  const walk = JSON.parse(readFileSync(summaryPath, 'utf8'))
  walk.timedOut = true
  walk.exportFailed = true
  writeFileSync(summaryPath, JSON.stringify(walk))
  const report = prepareLiveFuzzReport(runDir, dest, sha, 1, racePath)
  expect(report.failures).toEqual(expect.arrayContaining([
    expect.stringContaining('time limit'),
    expect.stringContaining('Authoritative final trace export failed'),
    expect.stringContaining('Blocking hard errors recorded during walk'),
    expect.stringContaining('Missing or invalid streaming race evidence'),
    expect.stringContaining('Confirmed/reproduced P0/P1 finding(s)'),
  ]))
  expect(report.failure).toBe(report.failures.join(' '))
  expect(JSON.parse(readFileSync(join(dest, 'repro-trace.json'), 'utf8')).failures).toEqual(report.failures)
})

it('fails when separate streaming race recorded blockingHardErrors > 0', () => {
  const { dest, racePath } = sampledWalk()
  writeFileSync(racePath, JSON.stringify({ ...race, blockingHardErrors: 2 }))
  const report = prepareLiveFuzzReport(runDir, dest, sha, 1, racePath)
  expect(report.failure).toContain('separate streaming race (2)')
})

it('enforces audit-response.png always and audit-zh.png starting at targetSteps = 10', () => {
  const noResp = sampledWalk({ steps: 5, withResponse: false, withZh: false })
  writeFileSync(noResp.racePath, JSON.stringify(race))
  expect(prepareLiveFuzzReport(runDir, noResp.dest, sha, 5, noResp.racePath).failure)
    .toContain('audit-response.png')

  const nine = mkdtempSync(join(tmpdir(), 'live-fuzz-9-'))
  const ten = mkdtempSync(join(tmpdir(), 'live-fuzz-10-'))
  const prev = runDir
  try {
    runDir = nine
    const w9 = sampledWalk({ steps: 9, withZh: false })
    writeFileSync(w9.racePath, JSON.stringify(race))
    expect(prepareLiveFuzzReport(runDir, w9.dest, sha, 9, w9.racePath).failure).toBe('')

    runDir = ten
    const w10 = sampledWalk({ steps: 10, withZh: false })
    writeFileSync(w10.racePath, JSON.stringify(race))
    expect(prepareLiveFuzzReport(runDir, w10.dest, sha, 10, w10.racePath).failure)
      .toContain('audit-zh.png')
  } finally {
    runDir = prev
    rmSync(nine, { recursive: true, force: true })
    rmSync(ten, { recursive: true, force: true })
  }
})

it('checks narrow viewport width boundaries (missing, 0, -1, 390, 430, 431) at targetSteps = 10', () => {
  const widths: (number | undefined)[] = [undefined, 0, -1, 390, 430, 431, 431, 1280, 1280, 1280]
  const { dest, racePath } = sampledWalk({ steps: 10, viewportWidths: widths })
  writeFileSync(racePath, JSON.stringify(race))
  // Only 390 and 430 count as narrow (2/3 required).
  const report = prepareLiveFuzzReport(runDir, dest, sha, 10, racePath)
  expect(report.failure).toContain('Insufficient narrow-viewport UI actions (2/3)')
})

it('enforces multi-turn assistant reply minimum starting at targetSteps = 30', () => {
  const d25 = mkdtempSync(join(tmpdir(), 'live-fuzz-25-'))
  const d30Fail = mkdtempSync(join(tmpdir(), 'live-fuzz-30f-'))
  const d30Pass = mkdtempSync(join(tmpdir(), 'live-fuzz-30p-'))
  const prev = runDir
  try {
    runDir = d25
    const w25 = sampledWalk({ steps: 25, replies: 1, completed: 1 })
    writeFileSync(w25.racePath, JSON.stringify(race))
    expect(prepareLiveFuzzReport(runDir, w25.dest, sha, 25, w25.racePath).failure).toBe('')

    runDir = d30Fail
    const w30f = sampledWalk({ steps: 30, replies: 1, completed: 1 })
    writeFileSync(w30f.racePath, JSON.stringify(race))
    expect(prepareLiveFuzzReport(runDir, w30f.dest, sha, 30, w30f.racePath).failure)
      .toContain('Insufficient completed multi-turn assistant replies (1/2 replies, 1/2 completed turns)')

    runDir = d30Pass
    const w30p = sampledWalk({ steps: 30, replies: 2, completed: 2 })
    writeFileSync(w30p.racePath, JSON.stringify(race))
    expect(prepareLiveFuzzReport(runDir, w30p.dest, sha, 30, w30p.racePath).failure).toBe('')
  } finally {
    runDir = prev
    rmSync(d25, { recursive: true, force: true })
    rmSync(d30Fail, { recursive: true, force: true })
    rmSync(d30Pass, { recursive: true, force: true })
  }
})

it('reports both insufficient draws and fewer actions, and avoids duplicate 0-reply failures', () => {
  const { dest, racePath } = sampledWalk({ steps: 5, replies: 0, completed: 0 })
  const tracePath = join(runDir, 'repro-trace.json')
  const input = JSON.parse(readFileSync(tracePath, 'utf8'))
  input.sampling.draws = [{ count: 3, index: 2 }]
  input.actions = [{ action: 'click', draw: undefined, viewport: { width: 390, height: 844 }, target: { tag: 'button', text: 'Only' } }]
  writeFileSync(tracePath, JSON.stringify(input))
  writeFileSync(racePath, JSON.stringify(race))
  const report = prepareLiveFuzzReport(runDir, dest, sha, 30, racePath)
  expect(report.failures).toEqual(expect.arrayContaining([
    'Missing completed real agy conversation on the external gateway.',
    'Insufficient verified random clicks. See the walk trace.',
    'Fewer UI actions than requested.',
  ]))
  expect(report.failures.some(msg => msg.includes('multi-turn assistant replies'))).toBe(false)
})

it('rejects invalid or negative blockingHardErrors directly in verifyRace', async () => {
  const { verifyRace } = await import('../src/live-fuzz-race.ts')
  expect(verifyRace({ ...race, blockingHardErrors: 0 })).toMatchObject({ blockingHardErrors: 0 })
  expect(verifyRace({ ...race, blockingHardErrors: 2 })).toMatchObject({ blockingHardErrors: 2 })
  expect(verifyRace({ ...race, blockingHardErrors: -1 })).toBeNull()
  expect(verifyRace({ ...race, blockingHardErrors: 1.5 })).toBeNull()
  expect(verifyRace({ ...race, blockingHardErrors: '0' })).toBeNull()
})

it('exports report.md and BUG-1.png when repro-trace.json is malformed in destination mode', () => {
  const { dest, racePath } = sampledWalk({ findings: [{ severity: 'P1', status: 'confirmed' }] })
  writeFileSync(join(runDir, 'repro-trace.json'), '{not valid json')
  writeFileSync(racePath, JSON.stringify(race))
  const report = prepareLiveFuzzReport(runDir, dest, sha, 1, racePath)
  expect(report.failures).toEqual(expect.arrayContaining([
    'Missing or invalid live fuzz trace JSON.',
    expect.stringContaining('Confirmed/reproduced P0/P1 finding(s)'),
  ]))
  expect(readFileSync(join(dest, 'report.md'), 'utf8')).toContain('Missing or invalid live fuzz trace JSON.')
  expect(readdirSync(dest)).toContain('BUG-1.png')
})

it('rejects a 20-byte PNG header+footer stub without an IHDR chunk', () => {
  const { dest, screenshot } = recordWalk()
  const stub = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    Buffer.from('0000000049454e44ae426082', 'hex'),
  ])
  writeFileSync(screenshot, stub)
  const result = prepareLiveFuzzReport(runDir, dest, sha)
  expect(result.failure).toContain('missing PNG')
  expect(readdirSync(dest)).not.toContain('BUG-1.png')
})
