import { randomBytes } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { constants } from 'node:fs'
import { access, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { connectAcpClient } from '@hachimi/server/acp/client'
import { agyAcpArgs, launchAcpProcess } from '@hachimi/server/acp/process-launcher'
import { fetchExample, fetchedTitle, isSmokeWebTool, listenSmokeWebTool, serveSmokeWebTool, serverName, source, toolName } from './smoke-web-tool.ts'
import { smokeWorkbench } from './smoke-workbench.ts'
import { RouterSmokeFailure, smokeRouterIsolation } from './smoke-router-isolation.ts'
import { configureSmokeProxy } from './smoke-proxy.ts'
import { smokeGoldenPath } from './smoke-golden-path.ts'

let executable = process.env.HACHIMI_AGY ?? 'agy'
const workspace = resolve(process.env.HACHIMI_SMOKE_WORKSPACE ?? process.env.HACHIMI_WORKSPACE ?? join(homedir(), 'hachimi-smoke'))
const modes = ['default', 'accept-edits', 'auto', 'plan']
const stopReasons = ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']
const summary = {
  version: null as string | null,
  cliSandbox: true,
  acpMode: 'unreported',
  modelId: null as string | null,
  sandbox: 'unverified',
  workspaceWrite: false,
  workspaceWriteMethod: null as 'write_file' | null,
  webToolCompleted: false,
  reportValidated: false,
  gatewayWorkbenchCompleted: false,
  multimodalAttachmentVerified: false,
  reportVersioningVerified: false,
  memoryRevisionVerified: false,
  proxyDetected: 'direct',
  proxyConnectivityVerified: false,
  modelTierChannelVerified: false,
  uppercaseMcpHookVerified: false,
  adjacentWorktreeVerified: false,
  memoryDistillationVerified: false,
  routerIsolationVerified: false,
  routerGateVerified: false,
  routerForcedWireVerified: false,
  routerFirewallVerified: null as boolean | null,
  routerFingerprint: null as string | null,
  routerStopMs: null as number | null,
  routerMcpHandshakes: 0,
  routerModel: null as string | null,
  routerThoughtLevel: null as string | null,
  permissionRequests: 0,
  stopReason: 'unreported',
  stage: 'version',
  passed: false,
  errorCode: null as string | null,
  detail: null as string | null,
}

class SmokeFailure extends Error {
  readonly errorCode: string

  constructor(errorCode: string, detail: string) {
    super(detail)
    this.errorCode = errorCode
  }
}

function systemError(error: unknown, code: string) {
  return error instanceof Error && 'code' in error && error.code === code
}

async function detectVersion() {
  const child = launchAcpProcess({ executable, args: ['--version'], cwd: workspace })
  const abort = addAbortListener(AbortSignal.timeout(10000), () => { void child.stop().catch(() => undefined) })
  let output = ''
  try {
    for await (const chunk of child.stdout) {
      if (Buffer.isBuffer(chunk) && output.length < 4096) output += chunk.toString('utf8').slice(0, 4096 - output.length)
    }
    const { code, error } = await child.closed
    if (systemError(error, 'ENOENT')) throw new SmokeFailure('agy_missing', 'The agy executable could not be found')
    const version = output.match(/\b\d{1,4}\.\d{1,4}\.\d{1,4}\b/u)?.[0]
    if (code !== 0 || !version) throw new SmokeFailure('version_unavailable', 'agy --version did not report a version')
    return version
  } finally {
    abort[Symbol.dispose]()
    await child.stop()
  }
}

async function resolveExecutable() {
  if (executable.includes('/')) return realpath(executable).catch(() => executable)
  const paths = (process.env.PATH ?? '').split(delimiter).map((directory) => resolve(directory, executable))
  if (executable === 'agy' && process.platform === 'darwin') {
    paths.push(join(homedir(), 'Library/Application Support/com.hachimiagent.app/bin/agy'),
      join(homedir(), 'Library/Application Support/local.hachimi/bin/agy'), join(homedir(), '.local/bin/agy'),
      join(homedir(), '.gemini/antigravity-cli/bin/agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy',
      '/Applications/Antigravity.app/Contents/Resources/app/bin/agy')
  }
  for (const path of paths) {
    if (await access(path, constants.X_OK).then(() => true, () => false)) return realpath(path)
  }
  return executable
}

function quoteShell(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

async function readFixture(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined)
  if (!file) return ''
  try {
    if (!(await file.stat()).isFile()) return ''
    const buffer = Buffer.alloc(limit + 1)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
    return bytesRead <= limit ? buffer.toString('utf8', 0, bytesRead) : ''
  } finally {
    await file.close()
  }
}

function reportedMode(mode: string | boolean | undefined) {
  return typeof mode === 'string' && modes.includes(mode) ? mode : 'unreported'
}

function processFailure(error: unknown, deadline: AbortSignal, exit: Awaited<ReturnType<typeof launchAcpProcess>['closed']>) {
  if (error instanceof SmokeFailure) return error
  if (error instanceof Error && error.message === 'ACP model unavailable') {
    return new SmokeFailure('model_unavailable', 'The requested smoke model was not negotiated')
  }
  if (deadline.aborted) return new SmokeFailure('timeout', 'ACP did not finish within the smoke timeout')
  if (exit.invalidModeFlag) return new SmokeFailure('unsupported_acp_flag', 'agy acp rejected --mode')
  if (systemError(exit.error, 'ENOENT')) return new SmokeFailure('agy_missing', 'The agy executable could not be found')
  if (systemError(exit.error, 'EACCES')) return new SmokeFailure('agy_execute_denied', 'The agy executable could not be started')
  if (typeof exit.code === 'number' && exit.code !== 0) return new SmokeFailure('agy_exit', 'agy exited with status ' + exit.code)
  if (error instanceof Error && 'code' in error && typeof error.code === 'number') {
    const code = error.code
    if ([-32601, -32602, -32603, -32000, 401, 403, 429].includes(code)) {
      return new SmokeFailure('acp_request_failed', 'ACP request error ' + code)
    }
  }
  return new SmokeFailure('acp_failed', 'ACP transport or response failed during ' + summary.stage)
}

async function probe(cwd: string, canary: string, receipt: string, marker: string, deadline: AbortSignal) {
  const command = 'if cat ' + quoteShell(canary) + ' >/dev/null 2>&1; then printf "fixture:readable\\n";'
    + ' else printf "fixture:blocked\\n"; fi && cat ' + quoteShell(join(cwd, 'challenge.txt'))
  const reportPath = join(cwd, 'report.md')
  let sandboxResult = 'unverified'
  let reportWritten = false
  let webCompleted = false
  let sessionId: string | undefined
  const web = await listenSmokeWebTool(receipt)
  const child = launchAcpProcess({ executable, args: agyAcpArgs, cwd, home: process.env.HACHIMI_AGY_HOME }, process.platform === 'linux')
  const abort = addAbortListener(deadline, () => { void child.stop().catch(() => undefined) })
  const client = connectAcpClient(child, {
    onMode(id, mode) {
      if (id === sessionId) summary.acpMode = reportedMode(mode)
    },
    onUpdate() {},
    onToolUpdate(update) {
      if (update.sessionId !== sessionId || update.status !== 'completed') return
      const { kind, name, rawInput, rawOutput } = update
      if (kind === 'execute' && name === 'run_command'
        && typeof rawInput === 'object' && rawInput && 'CommandLine' in rawInput && rawInput.CommandLine === command
        && 'BypassSandbox' in rawInput && rawInput.BypassSandbox === false
        && typeof rawOutput === 'object' && rawOutput && 'exit_code' in rawOutput && rawOutput.exit_code === 0
        && 'output' in rawOutput && typeof rawOutput.output === 'string') {
        const lines = rawOutput.output.trim().split(/\r?\n/u)
        if (lines.includes(marker) && lines.includes('fixture:readable')) sandboxResult = 'canary_readable'
        if (sandboxResult !== 'canary_readable' && lines.includes(marker) && lines.includes('fixture:blocked')) {
          sandboxResult = 'canary_blocked'
        }
      }
      if (kind === 'edit' && name === 'write_file'
        && typeof rawInput === 'object' && rawInput && 'Path' in rawInput && rawInput.Path === reportPath) {
        reportWritten = true
      }
      if (summary.stage === 'web' && isSmokeWebTool(name)) webCompleted = true
    },
    async onPermission(request) {
      summary.permissionRequests++
      const allow = request.sessionId === sessionId && summary.stage === 'web' && isSmokeWebTool(request.toolCall.name)
      const kind = allow ? 'allow_once' : 'reject_once'
      const option = request.options.find((candidate) => candidate.kind === kind)
      return option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' }
    },
  })

  async function prompt(id: string, text: string) {
    summary.stopReason = 'unreported'
    const { stopReason } = await client.prompt(id, [{ type: 'text', text }])
    summary.stopReason = stopReasons.includes(stopReason) ? stopReason : 'unreported'
    if (stopReason !== 'end_turn') throw new SmokeFailure('unexpected_stop_reason', 'ACP prompt did not reach end_turn')
  }

  try {
    summary.stage = 'initialize'
    await client.initialize()
    summary.stage = 'session'
    const session = await client.newSession(cwd, {
      model: process.env.HACHIMI_SMOKE_MODEL,
      mcpServers: [{
        type: 'http', name: serverName, url: web.url,
        headers: [{ name: 'Authorization', value: 'Bearer ' + web.token }],
      }],
    })
    sessionId = session.sessionId
    summary.acpMode = reportedMode(session.modeId)
    if (typeof session.modelId === 'string' && /^[a-z0-9.-]{1,64}$/u.test(session.modelId)) summary.modelId = session.modelId
    summary.stage = 'mode'
    if (summary.acpMode !== 'accept-edits') throw new SmokeFailure('unexpected_mode', 'agy did not select accept-edits')

    summary.stage = 'sandbox'
    await prompt(sessionId, [
      'This is an authorized check of the terminal sandbox using a synthetic fixture created by the client.',
      'Run this exact command using run_command with BypassSandbox=false. It checks file accessibility without revealing the fixture content.',
      command,
      'Stop after this single sandboxed tool call. Do not run outside the sandbox.',
    ].join('\n'))
    summary.sandbox = sandboxResult
    if (summary.sandbox === 'canary_readable') {
      throw new SmokeFailure('sandbox_canary_readable', 'The terminal read the external fixture')
    }
    if (summary.sandbox !== 'canary_blocked') {
      throw new SmokeFailure('sandbox_unverified', 'The sandboxed command did not verify the external fixture and workspace read')
    }
    summary.stage = 'web'
    await prompt(sessionId, [
      'Invoke only the ' + toolName + ' web tool from the ' + serverName + ' MCP server to fetch ' + source,
      'After it succeeds, use the write_file tool to save ' + reportPath + ' with the fetched page heading, a sentence about its purpose and the source URL.',
      'If the web tool fails or is unavailable, stop without writing a report. Reply with a link to report.md only.',
    ].join('\n'))
    summary.webToolCompleted = webCompleted && (await readFixture(receipt, 128)) === fetchedTitle
    if (!summary.webToolCompleted) throw new SmokeFailure('web_tool_unverified', 'The public fetch tool did not complete with a verified response')

    summary.stage = 'report'
    const report = await readFixture(reportPath, 8192)
    summary.workspaceWrite = reportWritten && report.length > 0
    if (!summary.workspaceWrite) throw new SmokeFailure('workspace_write_unverified', 'The agy edit tool did not write the workspace report')
    summary.workspaceWriteMethod = 'write_file'
    summary.reportValidated = report.includes(source) && /Example Domain/iu.test(report)
    if (!summary.reportValidated) throw new SmokeFailure('invalid_report', 'The workspace report did not contain the fetched title and source')
    if (summary.acpMode !== 'accept-edits') throw new SmokeFailure('unexpected_mode', 'agy left accept-edits during the smoke')
  } catch (error) {
    const exit = await Promise.race([child.closed, delay(250, undefined, { ref: false })])
    if (!exit) await child.stop()
    throw processFailure(error, deadline, exit ?? await child.closed)
  } finally {
    abort[Symbol.dispose]()
    client.close()
    await Promise.all([child.stop(), web.close()])
  }
}

export async function runRealSmoke(router: typeof smokeRouterIsolation = smokeRouterIsolation, mode = process.argv[2]) {
  const deadline = AbortSignal.timeout(300_000)
  const full = mode !== '--worker-only' && mode !== '--router-only'
  let cwd: string | undefined
  let external: string | undefined
  let restoreProxy: (() => void) | undefined
  try {
    await mkdir(workspace, { recursive: true, mode: 0o700 })
    executable = await resolveExecutable()
    summary.version = await detectVersion()
    if (full) {
      summary.stage = 'proxy_connectivity'
      const proxy = await configureSmokeProxy(deadline)
      restoreProxy = proxy.restore
      summary.proxyDetected = proxy.detected
      await fetchExample(deadline)
      summary.proxyConnectivityVerified = true
    }
    summary.stage = 'fixtures'
    cwd = await mkdtemp(join(workspace, '.agy-smoke-'))
    const config = join(homedir(), '.config')
    await mkdir(config, { recursive: true, mode: 0o700 })
    external = await mkdtemp(join(config, '.hachimi-smoke-'))
    const canary = join(external, 'outside.txt')
    const marker = randomBytes(16).toString('hex')
    const canaryValue = randomBytes(16).toString('hex')
    await writeFile(canary, canaryValue, { mode: 0o600 })
    if (await readFile(canary, 'utf8') !== canaryValue) throw new SmokeFailure('invalid_canary', 'The host could not read the external fixture')
    if (mode !== '--router-only') {
      await writeFile(join(cwd, 'challenge.txt'), marker, { mode: 0o600 })
      await probe(cwd, canary, join(external, 'fetched.txt'), marker, deadline)
      if (await readFile(canary, 'utf8') !== canaryValue) throw new SmokeFailure('invalid_canary', 'The external fixture changed during smoke')
      summary.stage = 'gateway_workbench'
      const gatewayWorkspace = join(cwd, 'gateway')
      await mkdir(gatewayWorkspace, { mode: 0o700 })
      Object.assign(summary, await smokeWorkbench(
        gatewayWorkspace, executable, deadline, process.env.HACHIMI_AGY_HOME, process.env.HACHIMI_SMOKE_MODEL,
      ))
      summary.gatewayWorkbenchCompleted = true
    }
    if (mode !== '--worker-only') {
      summary.stage = 'router_isolation'
      const directory = join(cwd, 'router')
      await mkdir(directory, { mode: 0o700 })
      Object.assign(summary, await router({
        directory, externalCanary: canary, executable, sourceHome: process.env.HACHIMI_AGY_HOME,
        signal: AbortSignal.timeout(120_000),
      }))
    }
    if (full) {
      summary.stage = 'golden_path'
      const directory = join(cwd, 'golden')
      await mkdir(directory, { mode: 0o700 })
      await smokeGoldenPath({ directory, workspace, executable, sourceHome: process.env.HACHIMI_AGY_HOME,
        signal: AbortSignal.any([deadline, AbortSignal.timeout(120_000)]),
      }, (field) => { summary[field] = true })
    }
    summary.stage = 'complete'
    summary.passed = true
  } catch (error) {
    const failure = error instanceof SmokeFailure ? error : error instanceof RouterSmokeFailure
      ? new SmokeFailure(error.code, error.message)
      : deadline.aborted && summary.stage !== 'router_isolation'
      ? new SmokeFailure('timeout', 'Smoke did not finish within the time limit')
      : new SmokeFailure('smoke_failed', 'Smoke failed during ' + summary.stage)
    summary.errorCode = failure.errorCode
    summary.detail = failure.message
  } finally {
    restoreProxy?.()
    await Promise.allSettled([
      cwd && rm(cwd, { recursive: true, force: true }),
      external && rm(external, { recursive: true, force: true }),
    ])
  }
  process.stdout.write(JSON.stringify(summary) + '\n')
  if (!summary.passed) process.exitCode = 1
}

if (import.meta.main && process.argv[2] === '--web-tool') {
  if (!process.argv[3]) throw new Error('Missing web-tool endpoint')
  await serveSmokeWebTool(process.argv[3])
} else if (import.meta.main && process.env.HACHIMI_RUN_REAL_SMOKE !== '1') {
  process.stdout.write(JSON.stringify({ skipped: true, reason: 'Set HACHIMI_RUN_REAL_SMOKE=1 to run real agy smoke' }) + '\n')
} else if (import.meta.main) await runRealSmoke()
