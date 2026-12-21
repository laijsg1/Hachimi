import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  isBlockingHardError, isNarrowViewport, minimumAssistantReplies, minimumDraws,
  minimumNarrowActions, requiresZhScreenshot, sampleIndex,
} from '../skills/ui-stateful-fuzzer/scripts/sampling.ts'
import { verifyRace } from './live-fuzz-race.ts'
import { redactSensitiveObject, redactSensitiveText } from './fuzz-trace.ts'
import { FUZZ_FINDING_STATUSES, FUZZ_SEVERITIES } from './fuzz-report-bug.ts'
import type { FuzzFinding } from './fuzz-report-bug.ts'

function regular(path: string) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024) throw new Error('Invalid evidence file')
  return readFileSync(path)
}

function readReport(path: string) {
  try {
    return JSON.parse(regular(path).toString('utf8'))
  } catch {
    throw new Error('Missing or invalid live fuzz output. Check the runner, model credentials and proxy.')
  }
}

function safeText(value: unknown) {
  if (typeof value !== 'string') return ''
  return redactSensitiveText(value).replace(/\b[0-9a-f]{48,}\b/giu, '[REDACTED]').trim()
}

function evidencePng(runDir: string, source: unknown, dest: string) {
  if (typeof source !== 'string') return false
  const folder = join(runDir, 'screenshots')
  if (!existsSync(folder) || !lstatSync(folder).isDirectory()) return false
  const file = join(folder, basename(source))
  if (resolve(source) !== file || !file.endsWith('.png') || !existsSync(file)) return false
  let bytes
  try {
    bytes = regular(file)
  } catch {
    return false
  }
  if (bytes.length < 33 ||
      bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
      bytes.subarray(12, 16).toString('ascii') !== 'IHDR' ||
      bytes.subarray(-12).toString('hex') !== '0000000049454e44ae426082') return false
  writeFileSync(dest, bytes, { flag: 'wx' })
  return true
}

function describe(finding: FuzzFinding, index: number, screenshot: string | null) {
  const severity = FUZZ_SEVERITIES.includes(finding.severity) ? finding.severity : 'unknown'
  const status = FUZZ_FINDING_STATUSES.includes(finding.status) ? finding.status : 'unknown'
  const ruledOut = status === 'expected_behavior'
  const fields = {
    title: safeText(finding.title), surface: safeText(finding.surface), steps: safeText(finding.steps),
    expected: safeText(finding.expected), actual: safeText(finding.actual), evidence: safeText(finding.evidence),
  }
  // Use indented code blocks so untrusted Markdown, links and HTML cannot render.
  const details = Object.entries(fields).map(([label, value]) =>
    `**${label}**\n\n    ${(value || '(missing)').replace(/\r\n?|\n/gu, '\n    ')}`).join('\n\n')
  return {
    record: { id: `BUG-${index}`, severity, status, ...fields, screenshot },
    complete: (ruledOut || Boolean(screenshot)) && Object.values(fields).every(Boolean),
    screenshotNote: ruledOut ? 'Screenshot optional for expected behavior' : 'Missing screenshot',
    markdown: `### BUG-${index} · ${severity} · ${status}\n\n${details}\n\n`,
  }
}

const navigationKeys = ['Enter', 'Escape', 'Tab', 'Shift+Enter', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']

type WalkAction = {
  ts: number, action: string, key?: string, draw?: number, doubleClick?: boolean,
  viewport?: { width: number, height: number }, target?: { tag?: string, text?: string, ariaLabel?: string },
}

function verifySampling(raw: { seed: number, draws: unknown[], checkpoints: unknown[] } | undefined, actions: WalkAction[]) {
  if (!raw || !Number.isInteger(raw.seed) || raw.seed < 0 || raw.seed > 0xffffffff ||
      !Array.isArray(raw.draws) || raw.draws.length > 2000) return null
  const draws: { draw: number, count: number, index: number, action: number | null }[] = []
  for (const item of raw.draws) {
    const { count, index } = (item ?? {}) as { count: number, index: number }
    const draw = draws.length + 1
    if (!Number.isInteger(count) || count < 2 || count > 10000 || index !== sampleIndex(raw.seed, draw, count)) return null
    const action = actions.findIndex(a => a.draw === draw && a.action === 'click') + 1
    draws.push({ draw, count, index, action: action || null })
  }
  const checkpoints = Array.isArray(raw.checkpoints) ? raw.checkpoints.filter(
    (n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= actions.length) : []
  return { algorithm: 'mulberry32', seed: raw.seed, draws, checkpoints }
}

export function prepareLiveFuzzReport(runDir: string, destination?: string, sha?: string, targetSteps?: number, racePath?: string) {
  if (!lstatSync(runDir).isDirectory()) throw new Error('Invalid run directory')
  const summaryPath = join(runDir, 'summary.json')
  const tracePath = join(runDir, 'repro-trace.json')
  const summary = existsSync(summaryPath) ? readReport(summaryPath) : null
  const failures: string[] = []
  let trace
  if (!existsSync(tracePath)) {
    trace = { actions: [], hardErrors: [], holdOutcomes: [] }
  } else if (destination) {
    try {
      const parsed = readReport(tracePath)
      if (!Array.isArray(parsed?.actions) || !Array.isArray(parsed.hardErrors) || !Array.isArray(parsed.holdOutcomes)) {
        throw new Error('Invalid live fuzz report format.')
      }
      trace = parsed
    } catch {
      trace = { actions: [], hardErrors: [], holdOutcomes: [] }
      failures.push('Missing or invalid live fuzz trace JSON.')
    }
  } else {
    trace = readReport(tracePath)
    if (!Array.isArray(trace?.actions) || !Array.isArray(trace.hardErrors) || !Array.isArray(trace.holdOutcomes)) {
      throw new Error('Invalid live fuzz report format.')
    }
  }
  const actions: WalkAction[] = trace.actions.filter((event: { action?: string }) =>
    ['click', 'keydown', 'change', 'submit'].includes(event?.action ?? ''))
  const manual = trace.holdOutcomes.filter((hold: { valid?: boolean, releasedBy?: string }) =>
    hold?.valid === true && hold.releasedBy === 'manual')
  const journal = join(runDir, 'findings.jsonl')
  const findings: FuzzFinding[] = summary?.findings ?? (existsSync(journal)
    ? regular(journal).toString('utf8').split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line)) : [])
  if (!Array.isArray(findings)) throw new Error('Invalid findings')
  const lines = [
    '## Live fuzz',
    `- UI actions: ${actions.length}`,
    `- Walk-only manual hold releases: ${manual.length}`,
    `- Hard errors: ${trace.hardErrors.length}`,
    `- Findings: ${findings.length}`,
  ]
  if (summary?.timedOut) {
    failures.push('Live fuzz exceeded its time limit.')
  } else if (!summary?.finished || summary.exitCode !== 0 || summary.exitSignal !== null) {
    failures.push('Pi did not complete the live walk. Check the model and Playwright configuration.')
  } else if (!actions.length) {
    failures.push('No UI actions recorded. Check the Playwright MCP connection.')
  }
  if (summary?.exportFailed === true) {
    failures.push('Authoritative final trace export failed.')
  }

  if (destination) {
    if (!sha || !/^[a-f0-9]{40}$/u.test(sha)) throw new Error('Invalid candidate commit')
    mkdirSync(destination, { mode: 0o700 })
    const blockingErrors = trace.hardErrors.filter((error: { kind?: string } | null | undefined) => isBlockingHardError(error))
    const advisoryErrors = trace.hardErrors.filter((error: { kind?: string } | null | undefined) => !isBlockingHardError(error))
    const replies = Number.isSafeInteger(trace.assistantReplies) ? trace.assistantReplies : 0
    const completed = Number.isSafeInteger(trace.completedTurns) ? trace.completedTurns : 0
    lines.push(
      `- GCE audit commit: ${sha}`,
      `- Assistant replies: ${replies}`,
      `- Completed turns: ${completed}`,
      `- Blocking hard errors: ${blockingErrors.length} (advisory console errors: ${advisoryErrors.length})`,
    )
    if (summary?.mode !== 'external' || replies < 1 || completed < 1) {
      failures.push('Missing completed real agy conversation on the external gateway.')
    }
    const sampling = verifySampling(trace.sampling, actions)
    const mobile = actions.filter(action => isNarrowViewport(action.viewport)).length
    const hits = sampling?.draws.filter(draw => draw.action !== null).length ?? 0
    const distinctControls = new Set(
      actions
        .filter(action => action.action === 'click' && typeof action.target === 'object' && action.target !== null)
        .map(action => `${safeText(action.target?.tag)}:${safeText(action.target?.ariaLabel || action.target?.text)}`)
        .filter(key => key !== ':'),
    ).size
    const narrowMatchedDraws = sampling?.draws.filter(draw =>
      draw.action !== null && isNarrowViewport(actions[draw.action - 1]?.viewport)).length ?? 0
    lines.push(
      `- Narrow UI actions: ${mobile}/${actions.length}`,
      `- Distinct clicked controls: ${distinctControls}`,
      `- Narrow matched draws: ${narrowMatchedDraws}`,
    )
    if (targetSteps !== undefined) {
      const required = minimumDraws(targetSteps)
      const minNarrow = minimumNarrowActions(targetSteps)
      const minReplies = minimumAssistantReplies(targetSteps)
      lines.push(`- Target actions: ${targetSteps} (minimum sampled clicks: ${required}, minimum narrow actions: ${minNarrow}, minimum assistant replies: ${minReplies})`)
      if (!sampling || hits < required) failures.push('Insufficient verified random clicks. See the walk trace.')
      if (actions.length < targetSteps) failures.push('Fewer UI actions than requested.')
      if (minNarrow > 0 && mobile < minNarrow) {
        failures.push(`Insufficient narrow-viewport UI actions (${mobile}/${minNarrow}).`)
      }
      if (minReplies > 1 && replies >= 1 && completed >= 1 && (replies < minReplies || completed < minReplies)) {
        failures.push(`Insufficient completed multi-turn assistant replies (${replies}/${minReplies} replies, ${completed}/${minReplies} completed turns).`)
      }
      if (blockingErrors.length > 0) {
        failures.push(`Blocking hard errors recorded during walk (${blockingErrors.length}).`)
      }
    }
    if (sampling) {
      lines.push(`- Mulberry32 seed: ${sampling.seed}`, `- Matched clicks: ${hits}/${sampling.draws.length} draws`,
        `- Telemetry checks: ${sampling.checkpoints.length}`)
      for (const draw of sampling.draws.slice(0, 100)) {
        lines.push(`  - Draw ${draw.draw}: control ${draw.index + 1} of ${draw.count} → ${draw.action ? 'action ' + draw.action : 'no matching click'}`)
      }
    }
    const race = racePath && existsSync(racePath) ? verifyRace(readReport(racePath)) : null
    if (race) {
      lines.push(`- Separate streaming race: held → Stop (202) → same-thread follow-up in ${race.followUpDelayMs} ms (200) → manual release (${race.bufferedCount} frames, blocking errors: ${race.blockingHardErrors}) → cancelled turn verified, new reply completed and rendered`)
      if (targetSteps !== undefined && race.blockingHardErrors > 0) {
        failures.push(`Blocking hard errors recorded during separate streaming race (${race.blockingHardErrors}).`)
      }
    } else if (targetSteps !== undefined) {
      lines.push('- Separate streaming race: incomplete')
      failures.push('Missing or invalid streaming race evidence.')
    }
    const checkpoint = 'audit-response.png'
    const hasResponse = evidencePng(runDir, join(runDir, 'screenshots', checkpoint), join(destination, checkpoint))
    if (hasResponse) lines.push(`- Reply screenshot: ${checkpoint}`)
    const zh = 'audit-zh.png'
    const hasZh = evidencePng(runDir, join(runDir, 'screenshots', zh), join(destination, zh))
    if (hasZh) lines.push(`- Chinese UI screenshot: ${zh}`)
    if (targetSteps !== undefined) {
      if (!hasResponse) failures.push('Missing required audit-response.png screenshot.')
      if (requiresZhScreenshot(targetSteps) && !hasZh) failures.push('Missing required audit-zh.png screenshot.')
    }
    const entries = findings.map((finding, i) => {
      const filename = `BUG-${i + 1}.png`
      const saved = evidencePng(runDir, finding.screenshot, join(destination, filename))
      return describe(finding, i + 1, saved ? filename : null)
    })
    if (entries.some(entry => !entry.complete)) {
      failures.push('Incomplete bug report or missing PNG. See the partial evidence.')
    }
    if (targetSteps !== undefined) {
      const severeFindings = entries.filter(entry =>
        (entry.record.status === 'confirmed' || entry.record.status === 'reproduced') &&
        (entry.record.severity === 'P0' || entry.record.severity === 'P1'))
      if (severeFindings.length > 0) {
        failures.push(`Confirmed/reproduced P0/P1 finding(s): ${severeFindings.map(entry => `${entry.record.id} (${entry.record.severity} ${entry.record.status})`).join(', ')}.`)
      }
    }
    const failure = failures.join(' ')
    lines.push(`- Ruled out: ${entries.filter(entry => entry.record.status === 'expected_behavior').length}`)
    const report = [...lines, ...entries.map(({ markdown, record, screenshotNote }) =>
      markdown + (record.screenshot ? `![${record.id}](${record.screenshot})` : screenshotNote))]
    if (hasResponse) report.push('## Completed response', `![Response](${checkpoint})`)
    if (hasZh) report.push('## Chinese UI', `![Chinese UI](${zh})`)
    if (failure) report.push(`**Incomplete run** — ${failure}`)
    writeFileSync(join(destination, 'report.md'), report.join('\n\n') + '\n')
    const data = {
      sha, failure, failures, targetSteps, sampling, race, assistantReplies: replies, completedTurns: completed,
      blockingHardErrors: blockingErrors.length, advisoryHardErrors: advisoryErrors.length,
      distinctClickedControls: distinctControls, narrowMatchedDraws,
      findings: entries.map(entry => entry.record),
      actions: actions.map(event => ({
        ts: event.ts, action: event.action, key: navigationKeys.includes(event.key ?? '') ? event.key : undefined,
        doubleClick: event.doubleClick === true || undefined,
        viewport: { width: event.viewport?.width, height: event.viewport?.height }, tag: safeText(event.target?.tag),
        label: safeText(event.target?.ariaLabel || event.target?.text),
      })),
      holds: trace.holdOutcomes.map((hold: Record<string, unknown>) => ({
        stream: safeText(hold.stream), match: safeText(hold.match), when: safeText(hold.when),
        status: hold.status !== undefined ? safeText(hold.status) : undefined,
        releasedBy: safeText(hold.releasedBy), valid: hold.valid === true,
        bufferedCount: typeof hold.bufferedCount === 'number' && Number.isFinite(hold.bufferedCount) ? hold.bufferedCount : undefined,
        heldDurationMs: Number(hold.heldDurationMs), endedAtMs: Number(hold.endedAtMs),
      })),
      hardErrors: trace.hardErrors.map((error: Record<string, unknown>) => ({
        ts: Number(error.ts), kind: safeText(error.kind), message: safeText(error.message),
        path: safeText(error.path).split('?')[0], status: Number(error.status),
      })),
    }
    writeFileSync(join(destination, 'repro-trace.json'), JSON.stringify(redactSensitiveObject(data), null, 2) + '\n')
    for (const { markdown, record, screenshotNote } of entries) lines.push('', markdown + (record.screenshot ?? screenshotNote))
    if (failure) lines.push('', `**Incomplete run** — ${failure}`)
    return { markdown: lines.join('\n'), failure, failures }
  }
  const failure = failures.join(' ')
  if (failure) throw new Error(failure)
  return { markdown: lines.join('\n'), failure, failures }
}

export function liveFuzzReport(runDir: string) {
  return prepareLiveFuzzReport(runDir).markdown
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const targetSteps = process.env.WALK_STEPS
    if (targetSteps && !/^(?:[1-9][0-9]?|100)$/u.test(targetSteps)) throw new Error('Invalid walk length')
    const report = prepareLiveFuzzReport(resolve(process.argv[2]!), process.argv[3], process.env.CANDIDATE_SHA,
      targetSteps ? Number(targetSteps) : undefined,
      process.env.RUNNER_TEMP ? join(process.env.RUNNER_TEMP, 'fuzz-race.json') : undefined)
    console.log(report.markdown)
    if (report.failure) process.exitCode = 1
  } catch {
    console.error('Failed to prepare public live fuzz evidence. Check the audit startup and output files.')
    process.exitCode = 1
  }
}
