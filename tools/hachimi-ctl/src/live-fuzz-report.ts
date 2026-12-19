import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function readReport(path: string) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    // JSON parse errors can include snippets from a private trace.
    throw new Error('Missing or invalid live fuzz output. Check the runner, model credentials and proxy.')
  }
}

export function liveFuzzReport(runDir: string): string {
  const summary = readReport(join(runDir, 'summary.json'))
  if (summary?.timedOut) throw new Error('Live fuzz exceeded its time limit.')
  if (!summary?.finished || summary.exitCode !== 0 || summary.exitSignal !== null) {
    throw new Error('Pi did not complete the live walk. Check the model and Playwright configuration.')
  }
  const trace = readReport(join(runDir, 'repro-trace.json'))
  if (!Array.isArray(trace?.actions) || !Array.isArray(trace.hardErrors) ||
      !Array.isArray(trace.holdOutcomes) || !Array.isArray(summary.findings)) {
    throw new Error('Invalid live fuzz report format.')
  }
  const actions = trace.actions.filter((event: { action?: string }) =>
    ['click', 'keydown', 'change', 'submit'].includes(event?.action ?? ''))
  if (!actions.length) throw new Error('No UI actions recorded. Check the Playwright MCP connection.')
  const manual = trace.holdOutcomes.filter((hold: { valid?: boolean, releasedBy?: string }) =>
    hold?.valid === true && hold.releasedBy === 'manual')
  // The repository is public. Keep all model text, DOM data and screenshots off Actions logs.
  return [
    '## Live fuzz',
    `- UI actions: ${actions.length}`,
    `- Manual hold releases: ${manual.length}`,
    `- Hard errors: ${trace.hardErrors.length}`,
    `- Findings: ${summary.findings.length}`,
  ].join('\n')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(liveFuzzReport(process.argv[2]!))
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Failed to read the live fuzz report.')
    process.exitCode = 1
  }
}
