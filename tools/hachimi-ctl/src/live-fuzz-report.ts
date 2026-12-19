import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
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
  if (bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
      bytes.subarray(-12).toString('hex') !== '0000000049454e44ae426082') return false
  writeFileSync(dest, bytes, { flag: 'wx' })
  return true
}

function describe(finding: FuzzFinding, index: number, screenshot: string | null) {
  const severity = FUZZ_SEVERITIES.includes(finding.severity) ? finding.severity : 'unknown'
  const status = FUZZ_FINDING_STATUSES.includes(finding.status) ? finding.status : 'unknown'
  const fields = {
    title: safeText(finding.title), surface: safeText(finding.surface), steps: safeText(finding.steps),
    expected: safeText(finding.expected), actual: safeText(finding.actual), evidence: safeText(finding.evidence),
  }
  // Use indented code blocks so untrusted Markdown, links and HTML cannot render.
  const details = Object.entries(fields).map(([label, value]) =>
    `**${label}**\n\n    ${(value || '(missing)').replace(/\r\n?|\n/gu, '\n    ')}`).join('\n\n')
  return {
    record: { id: `BUG-${index}`, severity, status, ...fields, screenshot },
    complete: Boolean(screenshot) && Object.values(fields).every(Boolean),
    markdown: `### BUG-${index} · ${severity} · ${status}\n\n${details}\n\n`,
  }
}

export function prepareLiveFuzzReport(runDir: string, destination?: string, sha?: string) {
  if (!lstatSync(runDir).isDirectory()) throw new Error('Invalid run directory')
  const summaryPath = join(runDir, 'summary.json')
  const tracePath = join(runDir, 'repro-trace.json')
  const summary = existsSync(summaryPath) ? readReport(summaryPath) : null
  const trace = existsSync(tracePath) ? readReport(tracePath) : { actions: [], hardErrors: [], holdOutcomes: [] }
  if (!Array.isArray(trace?.actions) || !Array.isArray(trace.hardErrors) || !Array.isArray(trace.holdOutcomes)) {
    throw new Error('Invalid live fuzz report format.')
  }
  const actions = trace.actions.filter((event: { action?: string }) =>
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
    `- Manual hold releases: ${manual.length}`,
    `- Hard errors: ${trace.hardErrors.length}`,
    `- Findings: ${findings.length}`,
  ]
  let failure = ''
  if (summary?.timedOut) failure = 'Live fuzz exceeded its time limit.'
  else if (!summary?.finished || summary.exitCode !== 0 || summary.exitSignal !== null) {
    failure = 'Pi did not complete the live walk. Check the model and Playwright configuration.'
  } else if (!actions.length) failure = 'No UI actions recorded. Check the Playwright MCP connection.'

  if (destination) {
    if (!sha || !/^[a-f0-9]{40}$/u.test(sha)) throw new Error('Invalid candidate commit')
    mkdirSync(destination, { mode: 0o700 })
    const replies = Number.isSafeInteger(trace.assistantReplies) ? trace.assistantReplies : 0
    const completed = Number.isSafeInteger(trace.completedTurns) ? trace.completedTurns : 0
    lines.push(`- GCE audit commit: ${sha}`, `- Assistant replies: ${replies}`, `- Completed turns: ${completed}`)
    if (summary?.mode !== 'external' || replies < 1 || completed < 1) {
      failure ||= 'Missing completed real agy conversation on the external gateway.'
    }
    const checkpoint = 'audit-response.png'
    const hasResponse = evidencePng(runDir, join(runDir, 'screenshots', checkpoint), join(destination, checkpoint))
    if (hasResponse) lines.push(`- Reply screenshot: ${checkpoint}`)
    const entries = findings.map((finding, i) => {
      const filename = `BUG-${i + 1}.png`
      const saved = evidencePng(runDir, finding.screenshot, join(destination, filename))
      return describe(finding, i + 1, saved ? filename : null)
    })
    if (entries.some(entry => !entry.complete)) failure ||= 'Incomplete bug report or missing PNG. See the partial evidence.'
    const report = [...lines, ...entries.map(({ markdown, record }) =>
      markdown + (record.screenshot ? `![${record.id}](${record.screenshot})` : 'Missing screenshot'))]
    if (hasResponse) report.push('## Completed response', `![Response](${checkpoint})`)
    if (failure) report.push(`**Incomplete run** — ${failure}`)
    writeFileSync(join(destination, 'report.md'), report.join('\n\n') + '\n')
    const data = {
      sha, failure, assistantReplies: replies, completedTurns: completed,
      findings: entries.map(entry => entry.record),
      actions: actions.map((event: { ts: number, action: string, key?: string, viewport?: { width: number, height: number }, target?: { tag?: string, text?: string, ariaLabel?: string } }) => ({
        ts: event.ts, action: event.action, key: ['Enter', 'Escape'].includes(event.key ?? '') ? event.key : undefined,
        viewport: { width: event.viewport?.width, height: event.viewport?.height }, tag: safeText(event.target?.tag),
        label: safeText(event.target?.ariaLabel || event.target?.text),
      })),
      holds: trace.holdOutcomes.map((hold: Record<string, unknown>) => ({
        stream: safeText(hold.stream), match: safeText(hold.match), when: safeText(hold.when),
        releasedBy: safeText(hold.releasedBy), valid: hold.valid === true, heldDurationMs: Number(hold.heldDurationMs),
      })),
      hardErrors: trace.hardErrors.map((error: Record<string, unknown>) => ({
        ts: Number(error.ts), kind: safeText(error.kind), message: safeText(error.message),
        path: safeText(error.path).split('?')[0], status: Number(error.status),
      })),
    }
    writeFileSync(join(destination, 'repro-trace.json'), JSON.stringify(redactSensitiveObject(data), null, 2) + '\n')
    for (const { markdown, record } of entries) lines.push('', markdown + (record.screenshot ?? 'Missing screenshot'))
    if (failure) lines.push('', `**Incomplete run** — ${failure}`)
  }
  if (failure && !destination) throw new Error(failure)
  return { markdown: lines.join('\n'), failure }
}

export function liveFuzzReport(runDir: string) {
  return prepareLiveFuzzReport(runDir).markdown
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const report = prepareLiveFuzzReport(resolve(process.argv[2]!), process.argv[3], process.env.CANDIDATE_SHA)
    console.log(report.markdown)
    if (report.failure) process.exitCode = 1
  } catch {
    console.error('Failed to prepare public live fuzz evidence. Check the audit startup and output files.')
    process.exitCode = 1
  }
}
