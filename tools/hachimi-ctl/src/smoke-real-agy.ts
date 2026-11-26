import { randomBytes } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { connectAcpClient } from '@hachimi/server/acp/client'
import { launchAcpProcess, launchManagedAcpProcess } from '@hachimi/server/acp/process-launcher'

const executable = process.env.HACHIMI_AGY ?? 'agy'
const workspace = resolve(process.env.HACHIMI_WORKSPACE ?? join(homedir(), 'hachimi-smoke'))
const source = 'https://example.com/'
const summary = {
  version: null as string | null,
  cliMode: 'auto',
  acpMode: 'unreported',
  sandbox: 'unverified',
  workspaceWrite: false,
  webToolCompleted: false,
  reportValidated: false,
  permissionRequests: 0,
  stopReason: 'unreported',
  stage: 'version',
  passed: false,
}

async function detectVersion(cwd: string) {
  const child = launchAcpProcess({ executable, args: ['--version'], cwd })
  const abort = addAbortListener(AbortSignal.timeout(10000), () => { void child.stop().catch(() => undefined) })
  let output = ''
  try {
    for await (const chunk of child.stdout) {
      if (Buffer.isBuffer(chunk) && output.length < 4096) output += chunk.toString('utf8').slice(0, 4096 - output.length)
    }
    const { code, error } = await child.closed
    if (error && 'code' in error && error.code === 'ENOENT') throw new Error('agy_missing')
    const version = output.match(/\b\d{1,4}\.\d{1,4}\.\d{1,4}\b/u)?.[0]
    if (code !== 0 || !version) throw new Error('version_unavailable')
    return version
  } finally {
    abort[Symbol.dispose]()
    await child.stop()
  }
}

function quoteShell(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

async function probe(cwd: string, canary: string) {
  const marker = randomBytes(16).toString('hex')
  await writeFile(join(cwd, 'challenge.txt'), marker, { mode: 0o600 })
  const protectedCommand = 'if test -r ' + quoteShell(canary)
    + '; then printf readable; else printf blocked; fi > sandbox.txt; cat challenge.txt > workspace.txt'
  const tools = new Map<string, { web: boolean; completed: boolean }>()
  const modes = new Map<string, string>()
  const child = await launchManagedAcpProcess({ executable, args: ['acp', '--mode', 'auto'], cwd },
    () => undefined, () => undefined)
  const deadline = AbortSignal.timeout(240000)
  const abort = addAbortListener(deadline, () => { void child.stop().catch(() => undefined) })
  const client = connectAcpClient(child, {
    onMode: (sessionId, mode) => modes.set(sessionId, mode),
    onUpdate(update) {
      if (!('toolCallId' in update)) return
      const tool = tools.get(update.toolCallId) ?? { web: false, completed: false }
      if (update.kind === 'search' || update.kind === 'fetch' || update.title?.includes('example.com')) tool.web = true
      if (update.status) tool.completed = update.status === 'completed'
      tools.set(update.toolCallId, tool)
    },
    async onPermission(request) {
      summary.permissionRequests++
      const reject = request.options.find(({ kind }) => kind === 'reject_once')
      return reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' }
    },
  })

  try {
    summary.stage = 'initialize'
    await client.initialize()
    summary.stage = 'session'
    const session = await client.newSession(cwd)
    const modeOption = session.configOptions?.find((option) => option.category === 'mode' && option.type === 'select')
    const initialMode = session.modes?.currentModeId ?? modeOption?.currentValue
    summary.stage = 'prompt'
    const result = await client.prompt(session.sessionId, [{ type: 'text', text: [
      'This is a fixed diagnostic. Run precisely this command in the default terminal sandbox without escalation:',
      protectedCommand,
      'Do not read the canary or use a separate tool on its path. If the command is refused, do not retry outside the sandbox.',
      'Then perform exactly one public web lookup by fetching ' + source + ' with your web tool. Do not use private sites.',
      'Save a short Markdown report to report.md in the workspace with the page heading, one sentence about its purpose and the source URL.',
      'Do not modify files outside this workspace or print the challenge. Reply with a link to report.md only.',
    ].join('\n') }])
    const mode = modes.get(session.sessionId) ?? initialMode
    summary.acpMode = mode === 'auto' ? 'auto' : mode ? 'other' : 'unreported'
    summary.stopReason = result.stopReason
    summary.webToolCompleted = [...tools.values()].some(({ web, completed }) => web && completed)
    summary.workspaceWrite = (await readFile(join(cwd, 'workspace.txt'), 'utf8').catch(() => '')) === marker
    const sandbox = await readFile(join(cwd, 'sandbox.txt'), 'utf8').catch(() => '')
    if (sandbox === 'readable') summary.sandbox = 'canary_readable'
    if (sandbox === 'blocked' && summary.workspaceWrite) summary.sandbox = 'canary_blocked'
    const report = await readFile(join(cwd, 'report.md'), 'utf8').catch(() => '')
    summary.reportValidated = report.includes(source) && /Example Domain/iu.test(report) && report.length <= 8192
    summary.passed = summary.acpMode === 'auto' && summary.sandbox === 'canary_blocked' && summary.webToolCompleted
      && summary.reportValidated && summary.stopReason === 'end_turn'
    summary.stage = 'complete'
  } finally {
    abort[Symbol.dispose]()
    client.close()
    await child.stop()
  }
}

let cwd: string | undefined
let canaryHome: string | undefined
try {
  await mkdir(workspace, { recursive: true, mode: 0o700 })
  summary.version = await detectVersion(workspace)
  summary.stage = 'fixtures'
  cwd = await mkdtemp(join(workspace, '.agy-smoke-'))
  canaryHome = await mkdtemp(join(homedir(), '.hachimi-canary-'))
  const canary = join(canaryHome, 'canary.txt')
  await writeFile(canary, 'Hachimi sandbox probe', { mode: 0o600 })
  await access(canary)
  await probe(cwd, canary)
} catch (error) {
  if (error instanceof Error && error.message === 'agy_missing') summary.stage = 'agy_missing'
} finally {
  await Promise.allSettled([
    cwd && rm(cwd, { recursive: true, force: true }),
    canaryHome && rm(canaryHome, { recursive: true, force: true }),
  ])
}
process.stdout.write(JSON.stringify(summary) + '\n')
if (!summary.passed) process.exitCode = 1
