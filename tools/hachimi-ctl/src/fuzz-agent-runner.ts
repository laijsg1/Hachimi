import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { isLoopbackHost } from './fuzz-proxy-transport.ts'
import { readTraceArtifact, redactSensitiveObject, redactSensitiveText } from './fuzz-trace.ts'
import type { FuzzHardError, FuzzHoldOutcome } from './fuzz-trace.ts'
import type { FuzzEvidenceSummary } from './fuzz-agent-mcp.ts'
import { runIsolatedCommand } from './isolated-process.ts'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const MCP_BRIDGE_PATH = fileURLToPath(new URL('./fuzz-agent-mcp.ts', import.meta.url))
const EXPLORER_PROMPT_PATH = fileURLToPath(new URL('../fuzz-agent/explorer.md', import.meta.url))
const JUDGE_PROMPT_PATH = fileURLToPath(new URL('../fuzz-agent/judge.md', import.meta.url))
const PLAYWRIGHT_MCP_BIN = join(REPO_ROOT, 'node_modules/.bin/playwright-mcp')

const SAFE_BROWSER_ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'DISPLAY', 'XDG_RUNTIME_DIR'] as const
const SAFE_BRIDGE_ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL'] as const

export type FuzzSeverity = 'NONE' | 'P0' | 'P1' | 'P2'
export type FuzzFailSeverity = 'P0' | 'P1' | 'P2'
export type FuzzVerdict = 'PASS' | 'WARN' | 'FAIL' | 'INCOMPLETE'

export const EXCLUDED_PLAYWRIGHT_TOOLS = 'mcp__playwright__browser_run_code_unsafe,mcp__playwright__*unsafe*'

export type PiModelProfile = {
  provider: 'hachimi-glm' | 'hachimi-deepseek'
  modelId: string
  thinkingFormat: 'zai' | 'deepseek'
}

export type PiAgentConfigOptions = {
  agentDir: string
  baseUrl: string
  model: string
  includeMcp?: boolean
  targetEnv?: 'fake-agy' | 'external'
  distDir?: string
  targetUrl?: string
  evidenceOut?: string
  opsUrl?: string
  composioControlUrl?: string
  secretsFile?: string
  sourceEnv?: NodeJS.ProcessEnv
  playwrightBin?: string
  bridgeScriptPath?: string
}

export type DeterministicVerdictResult = {
  verdict: FuzzVerdict
  highestSeverity: FuzzSeverity
  hardErrorCount: number
  deterministicOverride: boolean
  shouldFailCi: boolean
  reasons: string[]
}

export type LiveFuzzRunOptions = {
  piBin?: string
  targetEnv: 'fake-agy' | 'external'
  distDir?: string
  targetUrl?: string
  outputDir: string
  workDir?: string
  model: string
  baseUrl: string
  apiKey: string
  promptOverride?: string
  skipJudge?: boolean
  pass1Only?: boolean
  judgeOnly?: boolean
  failOnSeverity?: FuzzFailSeverity
  opsUrl?: string
  composioControlUrl?: string
  secretsFile?: string
  timeoutMs?: number
  extraSecrets?: readonly string[]
  sourceEnv?: NodeJS.ProcessEnv
}

export function buildMinimalBrowserEnv(sourceEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = { PLAYWRIGHT_BROWSERS_PATH: '0' }
  for (const key of SAFE_BROWSER_ENV_KEYS) {
    const val = sourceEnv[key]
    if (typeof val === 'string' && val.length > 0) env[key] = val
  }
  return env
}

function buildMinimalBridgeEnv(sourceEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of SAFE_BRIDGE_ENV_KEYS) {
    const val = sourceEnv[key]
    if (typeof val === 'string' && val.length > 0) env[key] = val
  }
  return env
}

export function resolveModelProfile(rawModel: string): PiModelProfile {
  const trimmed = rawModel.trim() || 'glm-5.3-flash'
  if (trimmed === 'deepseek-flash' || trimmed.toLowerCase().includes('deepseek')) {
    return { provider: 'hachimi-deepseek', modelId: trimmed, thinkingFormat: 'deepseek' }
  }
  return { provider: 'hachimi-glm', modelId: trimmed, thinkingFormat: 'zai' }
}

export function validateLlmBaseUrl(rawUrl: string): string {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`Invalid FUZZ_LLM_BASE_URL: ${rawUrl}`)
  }
  if (parsed.protocol === 'https:') return parsed.toString().replace(/\/+$/u, '')
  if (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) {
    return parsed.toString().replace(/\/+$/u, '')
  }
  throw new Error(`FUZZ_LLM_BASE_URL must use HTTPS (loopback HTTP allowed for tests only), received: ${parsed.protocol}//${parsed.host}`)
}

export async function buildPiAgentConfig(options: PiAgentConfigOptions): Promise<{
  agentDir: string
  modelProfile: PiModelProfile
  modelsPath: string
  settingsPath: string
  mcpPath: string | null
}> {
  const baseUrl = validateLlmBaseUrl(options.baseUrl)
  const modelProfile = resolveModelProfile(options.model)
  await mkdir(options.agentDir, { recursive: true, mode: 0o700 })

  const modelsDoc = {
    providers: {
      [modelProfile.provider]: {
        baseUrl,
        api: 'openai-completions',
        apiKey: '${FUZZ_LLM_API_KEY}',
        authHeader: true,
        models: [
          {
            id: modelProfile.modelId,
            name: modelProfile.modelId,
            reasoning: true,
            input: ['text', 'image'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 131072,
            maxTokens: 16384,
            compat: { thinkingFormat: modelProfile.thinkingFormat },
          },
        ],
      },
    },
  }
  const settingsDoc = {
    images: {
      autoResize: false,
      blockImages: false,
    },
  }

  const modelsPath = join(options.agentDir, 'models.json')
  const settingsPath = join(options.agentDir, 'settings.json')
  await writeFile(modelsPath, JSON.stringify(modelsDoc, null, 2) + '\n', { mode: 0o600 })
  await writeFile(settingsPath, JSON.stringify(settingsDoc, null, 2) + '\n', { mode: 0o600 })

  let mcpPath: string | null = null
  if (options.includeMcp !== false) {
    const mode = options.targetEnv ?? 'fake-agy'
    const bridgeArgs = [options.bridgeScriptPath ?? MCP_BRIDGE_PATH, `--mode=${mode}`]
    if (options.distDir) bridgeArgs.push(`--dist-dir=${resolve(options.distDir)}`)
    if (options.targetUrl) bridgeArgs.push(`--target-url=${options.targetUrl}`)
    if (options.evidenceOut) bridgeArgs.push(`--evidence-out=${resolve(options.evidenceOut)}`)
    if (options.opsUrl) bridgeArgs.push(`--ops-url=${options.opsUrl}`)
    if (options.composioControlUrl) bridgeArgs.push(`--composio-control-url=${options.composioControlUrl}`)
    if (options.secretsFile) bridgeArgs.push(`--secrets-file=${resolve(options.secretsFile)}`)

    const toEnvPairs = (envMap: Record<string, string>) => Object.entries(envMap).map(([k, v]) => `${k}=${v}`)
    const browserEnv = buildMinimalBrowserEnv(options.sourceEnv)
    const bridgeEnv = buildMinimalBridgeEnv(options.sourceEnv)

    const mcpDoc = {
      mcpServers: {
        playwright: {
          command: '/usr/bin/env',
          args: [
            '-i',
            ...toEnvPairs(browserEnv),
            options.playwrightBin ?? PLAYWRIGHT_MCP_BIN,
            '--headless',
            '--isolated',
            '--caps=vision',
            '--image-responses=allow',
          ],
          env: {},
          exposure: 'direct',
          toolExposure: {
            browser_run_code_unsafe: 'hidden',
          },
        },
        'hachimi-fuzz': {
          command: '/usr/bin/env',
          args: [
            '-i',
            ...toEnvPairs(bridgeEnv),
            process.execPath,
            ...bridgeArgs,
          ],
          env: {},
          exposure: 'direct',
        },
      },
    }
    mcpPath = join(options.agentDir, 'mcp.json')
    await writeFile(mcpPath, JSON.stringify(mcpDoc, null, 2) + '\n', { mode: 0o600 })
  }

  return { agentDir: options.agentDir, modelProfile, modelsPath, settingsPath, mcpPath }
}

export function sanitizeReportText(text: string, extraSecrets: readonly string[] = []): string {
  let out = text
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6 && out.includes(secret)) {
      out = out.replaceAll(secret, '[REDACTED]')
    }
  }
  return redactSensitiveText(out)
}

const SEVERITY_RANK: Record<FuzzSeverity, number> = { NONE: 0, P2: 1, P1: 2, P0: 3 }

function parseJudgeHeader(output: string): { verdict: Exclude<FuzzVerdict, 'INCOMPLETE'> | null; severity: FuzzSeverity | null } {
  const verdictMatch = /^\s*VERDICT:\s*(PASS|WARN|FAIL)\s*$/imu.exec(output)
  const severityMatch = /^\s*HIGHEST_SEVERITY:\s*(NONE|P0|P1|P2)\s*$/imu.exec(output)
  const verdict = verdictMatch?.[1]?.toUpperCase() as Exclude<FuzzVerdict, 'INCOMPLETE'> | undefined
  const severity = severityMatch?.[1]?.toUpperCase() as FuzzSeverity | undefined
  return { verdict: verdict ?? null, severity: severity ?? null }
}

export function evaluateDeterministicVerdict(options: {
  pass1ExitCode: number | null
  pass2ExitCode: number | null
  pass2Output: string
  evidence: FuzzEvidenceSummary | null
  failOnSeverity?: FuzzFailSeverity
  judgeSkipped?: boolean
}): DeterministicVerdictResult {
  const hardErrorCount = options.evidence?.hardErrors.length ?? 0
  const parsed = options.judgeSkipped
    ? { verdict: 'PASS' as const, severity: 'NONE' as const }
    : parseJudgeHeader(options.pass2Output)
  let verdict: FuzzVerdict = parsed.verdict ?? 'FAIL'
  let highestSeverity: FuzzSeverity = parsed.severity ?? 'NONE'
  let deterministicOverride = false
  const reasons: string[] = []

  if (!options.judgeSkipped && (parsed.verdict === null || parsed.severity === null)) {
    verdict = 'FAIL'
    if (SEVERITY_RANK[highestSeverity] < SEVERITY_RANK.P1) highestSeverity = 'P1'
    reasons.push('invalid_judge_output')
  }
  if (options.pass1ExitCode !== 0) {
    verdict = 'FAIL'
    if (SEVERITY_RANK[highestSeverity] < SEVERITY_RANK.P1) highestSeverity = 'P1'
    reasons.push(`pass1_exit_${String(options.pass1ExitCode)}`)
  }
  if (!options.judgeSkipped && options.pass2ExitCode !== 0) {
    verdict = 'FAIL'
    if (SEVERITY_RANK[highestSeverity] < SEVERITY_RANK.P1) highestSeverity = 'P1'
    reasons.push(`pass2_exit_${String(options.pass2ExitCode)}`)
  }
  if (options.evidence === null) {
    if (verdict !== 'FAIL') deterministicOverride = true
    verdict = 'FAIL'
    if (SEVERITY_RANK[highestSeverity] < SEVERITY_RANK.P1) highestSeverity = 'P1'
    reasons.push('missing_or_unreadable_evidence')
  } else if (options.evidence.exercisedTools.length === 0) {
    if (verdict !== 'FAIL') {
      deterministicOverride = true
      verdict = 'INCOMPLETE'
    }
    reasons.push('no_mcp_tools_exercised')
  }
  if (hardErrorCount > 0) {
    if (verdict !== 'FAIL') deterministicOverride = true
    verdict = 'FAIL'
    if (SEVERITY_RANK[highestSeverity] < SEVERITY_RANK.P1) highestSeverity = 'P1'
    reasons.push(`deterministic_hard_errors:${hardErrorCount}`)
  }

  const threshold: FuzzFailSeverity = options.failOnSeverity ?? 'P1'
  const meetsSeverity = SEVERITY_RANK[highestSeverity] >= SEVERITY_RANK[threshold]
  const shouldFailCi = verdict === 'FAIL' || verdict === 'INCOMPLETE' || meetsSeverity
  if (meetsSeverity && !reasons.includes(`severity_${highestSeverity}`)) {
    reasons.push(`severity_${highestSeverity}`)
  }

  return { verdict, highestSeverity, hardErrorCount, deterministicOverride, shouldFailCi, reasons }
}

async function readEvidenceFile(filePath: string): Promise<FuzzEvidenceSummary | null> {
  try {
    const artifact = await readTraceArtifact(filePath)
    const meta = artifact.meta ?? {}
    const streamRaw = meta.streamSummary as FuzzEvidenceSummary['streamSummary'] | undefined
    const toolsRaw = Array.isArray(meta.exercisedTools) ? meta.exercisedTools.filter((item): item is string => typeof item === 'string') : []
    return {
      hardErrors: artifact.hardErrors as FuzzHardError[],
      wsGenerations: artifact.wsGenerations,
      recentHoldOutcomes: artifact.holdOutcomes as FuzzHoldOutcome[],
      streamSummary: streamRaw ?? { totalFrames: 0, heldFrames: 0, droppedFrames: 0, framesByType: {} },
      exercisedTools: toolsRaw,
    }
  } catch {
    return null
  }
}

type Pass1StateFile = {
  version: 1
  targetEnv: 'fake-agy' | 'external'
  model: string
  pass1ExitCode: number | null
  createdAt: string
}

async function readPass1StateFile(filePath: string): Promise<Pass1StateFile> {
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch {
    throw new Error(`Missing or unreadable pass1-state.json at ${filePath}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`Corrupt pass1-state.json at ${filePath}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid pass1-state.json structure at ${filePath}`)
  }
  const rec = parsed as Record<string, unknown>
  if (rec.version !== 1 || (rec.pass1ExitCode !== null && typeof rec.pass1ExitCode !== 'number')) {
    throw new Error(`Invalid pass1-state.json fields at ${filePath}`)
  }
  return {
    version: 1,
    targetEnv: rec.targetEnv === 'external' ? 'external' : 'fake-agy',
    model: typeof rec.model === 'string' ? rec.model : 'unknown',
    pass1ExitCode: rec.pass1ExitCode,
    createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : new Date(0).toISOString(),
  }
}

export async function runLiveFuzzAgent(options: LiveFuzzRunOptions): Promise<{
  reportPath: string
  summaryPath: string
  evidencePath: string
  pass1StatePath: string
  summary: Record<string, unknown>
  verdict: DeterministicVerdictResult
}> {
  if (options.pass1Only && !options.workDir) {
    throw new Error('--pass1-only requires --work-dir so Pass 1 outputs persist after cleanup')
  }

  const piBin = options.piBin ?? 'pi'
  const outputDir = resolve(options.outputDir)
  await mkdir(outputDir, { recursive: true })
  const reportPath = join(outputDir, 'report.md')
  const summaryPath = join(outputDir, 'summary.json')

  const secretsToScrub = [options.apiKey, ...(options.extraSecrets ?? [])].filter(Boolean)
  const tempRoot = await mkdtemp(join(tmpdir(), 'hachimi-pi-fuzz-'))
  const emptyCwd = join(tempRoot, 'cwd')
  const pass1AgentDir = join(tempRoot, 'agent-pass1')
  const pass2AgentDir = join(tempRoot, 'agent-pass2')
  const workDir = options.workDir ? resolve(options.workDir) : join(tempRoot, 'work')
  await mkdir(emptyCwd, { recursive: true, mode: 0o700 })
  await mkdir(workDir, { recursive: true, mode: 0o700 })

  const evidencePath = join(workDir, 'evidence.json')
  const pass1ReportPath = join(workDir, 'pass1-report.md')
  const pass1StatePath = join(workDir, 'pass1-state.json')

  const piEnv: NodeJS.ProcessEnv = {
    ...buildMinimalBridgeEnv(options.sourceEnv),
    FUZZ_LLM_API_KEY: options.apiKey,
  }
  const signal = options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined

  try {
    let pass1ExitCode: number | null = null
    let pass1Text = ''

    if (options.judgeOnly) {
      if (!options.workDir) {
        throw new Error('--judge-only requires --work-dir pointing to Pass 1 state directory')
      }
      const priorState = await readPass1StateFile(pass1StatePath)
      pass1ExitCode = priorState.pass1ExitCode
      pass1Text = await readFile(pass1ReportPath, 'utf8')
    } else {
      const cfg1 = await buildPiAgentConfig({
        agentDir: pass1AgentDir,
        baseUrl: options.baseUrl,
        model: options.model,
        includeMcp: true,
        targetEnv: options.targetEnv,
        distDir: options.distDir,
        targetUrl: options.targetUrl,
        evidenceOut: evidencePath,
        opsUrl: options.opsUrl,
        composioControlUrl: options.composioControlUrl,
        secretsFile: options.secretsFile,
        sourceEnv: options.sourceEnv,
      })
      const explorerTask = options.promptOverride?.trim()
        || 'Begin live multimodal exploration of Hachimi Web. Start by calling fuzz_target_info, follow every requirement in the system prompt, and end with collect_evidence and your structured report.'
      const pass1Args = [
        '--agent-dir', cfg1.agentDir,
        '--print',
        '--mode', 'text',
        '--no-session',
        '--no-builtin-tools',
        '--no-extensions',
        '-e', 'builtin:mcp',
        '--exclude-tools', EXCLUDED_PLAYWRIGHT_TOOLS,
        '--no-skills',
        '--no-prompt-templates',
        '--no-context-files',
        '--no-approve',
        '--model', `${cfg1.modelProfile.provider}/${cfg1.modelProfile.modelId}`,
        '--system-prompt', EXPLORER_PROMPT_PATH,
        explorerTask,
      ]
      const pass1Res = await runIsolatedCommand(piBin, pass1Args, { cwd: emptyCwd, env: piEnv, signal })
      pass1ExitCode = pass1Res.exitCode
      pass1Text = sanitizeReportText(pass1Res.output || pass1Res.errors || '(Pass 1 produced no output)', secretsToScrub)
      await writeFile(pass1ReportPath, pass1Text + '\n', { mode: 0o600 })
      const stateDoc: Pass1StateFile = {
        version: 1,
        targetEnv: options.targetEnv,
        model: options.model,
        pass1ExitCode,
        createdAt: new Date().toISOString(),
      }
      await writeFile(pass1StatePath, JSON.stringify(stateDoc, null, 2) + '\n', { mode: 0o600 })
    }

    const evidence = await readEvidenceFile(evidencePath)

    if (options.pass1Only) {
      const partialVerdict = evaluateDeterministicVerdict({
        pass1ExitCode,
        pass2ExitCode: null,
        pass2Output: '',
        evidence,
        failOnSeverity: options.failOnSeverity,
        judgeSkipped: true,
      })
      const partialSummary = redactSensitiveObject({
        phase: 'pass1_only',
        targetEnv: options.targetEnv,
        model: options.model,
        pass1ExitCode,
        evidence,
        ...partialVerdict,
      })
      return { reportPath: pass1ReportPath, summaryPath: pass1StatePath, evidencePath, pass1StatePath, summary: partialSummary, verdict: partialVerdict }
    }

    let pass2ExitCode: number | null = null
    let pass2Text = ''

    if (!options.skipJudge) {
      const cfg2 = await buildPiAgentConfig({
        agentDir: pass2AgentDir,
        baseUrl: options.baseUrl,
        model: options.model,
        includeMcp: false,
        sourceEnv: options.sourceEnv,
      })
      const judgePayload = [
        '## Pass 1 Explorer Report (Sanitized)',
        pass1Text,
        '',
        '## Deterministic FuzzProxy Ground-Truth Evidence (Post-Teardown)',
        '```json',
        sanitizeReportText(JSON.stringify(evidence ?? { missing: true, hardErrors: [] }, null, 2), secretsToScrub),
        '```',
      ].join('\n')
      const pass2Args = [
        '--agent-dir', cfg2.agentDir,
        '--print',
        '--mode', 'text',
        '--no-session',
        '--no-tools',
        '--no-mcp',
        '--no-extensions',
        '--no-skills',
        '--no-prompt-templates',
        '--no-context-files',
        '--no-approve',
        '--model', `${cfg2.modelProfile.provider}/${cfg2.modelProfile.modelId}`,
        '--system-prompt', JUDGE_PROMPT_PATH,
        judgePayload,
      ]
      const pass2Res = await runIsolatedCommand(piBin, pass2Args, { cwd: emptyCwd, env: piEnv, signal })
      pass2ExitCode = pass2Res.exitCode
      pass2Text = sanitizeReportText(pass2Res.output || pass2Res.errors || '(Pass 2 produced no output)', secretsToScrub)
    }

    const verdict = evaluateDeterministicVerdict({
      pass1ExitCode,
      pass2ExitCode,
      pass2Output: pass2Text,
      evidence,
      failOnSeverity: options.failOnSeverity,
      judgeSkipped: options.skipJudge,
    })

    const finalReport = sanitizeReportText([
      '# Hachimi Live Multimodal Fuzz Report',
      '',
      `- **Verdict**: \`${verdict.verdict}\` (Highest Severity: \`${verdict.highestSeverity}\`${verdict.deterministicOverride ? ', Deterministic Override: `true`' : ''})`,
      `- **Target Env**: \`${options.targetEnv}\` | **Model**: \`${options.model}\``,
      `- **Deterministic Hard Errors**: \`${verdict.hardErrorCount}\``,
      verdict.reasons.length ? `- **Decision Reasons**: ${verdict.reasons.map((r) => `\`${r}\``).join(', ')}` : '- **Decision Reasons**: `none`',
      '',
      ...(options.skipJudge ? [] : ['## Pass 2 Independent Verifier', '', pass2Text, '']),
      '## Pass 1 Explorer Report',
      '',
      pass1Text,
    ].join('\n'), secretsToScrub)

    const summary = redactSensitiveObject({
      targetEnv: options.targetEnv,
      model: options.model,
      pass1ExitCode,
      pass2ExitCode,
      judgeSkipped: Boolean(options.skipJudge),
      ...verdict,
      wsGenerations: evidence?.wsGenerations ?? {},
      exercisedTools: evidence?.exercisedTools ?? [],
      holdOutcomeCount: evidence?.recentHoldOutcomes.length ?? 0,
    })

    await writeFile(reportPath, finalReport + '\n', 'utf8')
    await writeFile(summaryPath, sanitizeReportText(JSON.stringify(summary, null, 2), secretsToScrub) + '\n', 'utf8')
    return { reportPath, summaryPath, evidencePath, pass1StatePath, summary, verdict }
  } finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      'pi-bin': { type: 'string', default: 'pi' },
      'target-env': { type: 'string', default: 'fake-agy' },
      'dist-dir': { type: 'string' },
      'target-url': { type: 'string' },
      'output-dir': { type: 'string', default: 'fuzz-agent-output' },
      'work-dir': { type: 'string' },
      model: { type: 'string' },
      'base-url': { type: 'string' },
      'prompt-override': { type: 'string' },
      'skip-judge': { type: 'boolean', default: false },
      'pass1-only': { type: 'boolean', default: false },
      'judge-only': { type: 'boolean', default: false },
      'fail-on-severity': { type: 'string', default: 'P1' },
      'ops-url': { type: 'string' },
      'composio-control-url': { type: 'string' },
      'secrets-file': { type: 'string' },
      'timeout-ms': { type: 'string' },
    },
  })

  const targetEnv = values['target-env'] === 'external' ? 'external' : values['target-env'] === 'fake-agy' ? 'fake-agy' : null
  if (!targetEnv) throw new Error(`Invalid --target-env: ${values['target-env']}`)
  const failOnSeverity: FuzzFailSeverity = values['fail-on-severity'] === 'P0' || values['fail-on-severity'] === 'P2' ? values['fail-on-severity'] : 'P1'
  const baseUrl = values['base-url'] || process.env.FUZZ_LLM_BASE_URL || ''
  const model = values.model && values.model !== 'default' ? values.model : (process.env.FUZZ_LLM_MODEL || 'glm-5.3-flash')
  const apiKey = process.env.FUZZ_LLM_API_KEY || ''
  if (!baseUrl) throw new Error('Missing --base-url or FUZZ_LLM_BASE_URL')
  if (!apiKey) throw new Error('Missing FUZZ_LLM_API_KEY')

  const result = await runLiveFuzzAgent({
    piBin: values['pi-bin'],
    targetEnv,
    distDir: values['dist-dir'],
    targetUrl: values['target-url'],
    outputDir: values['output-dir'],
    workDir: values['work-dir'],
    model,
    baseUrl,
    apiKey,
    promptOverride: values['prompt-override'],
    skipJudge: values['skip-judge'],
    pass1Only: values['pass1-only'],
    judgeOnly: values['judge-only'],
    failOnSeverity,
    opsUrl: values['ops-url'],
    composioControlUrl: values['composio-control-url'],
    secretsFile: values['secrets-file'],
    timeoutMs: values['timeout-ms'] ? Number(values['timeout-ms']) : undefined,
  })
  process.stdout.write(JSON.stringify({ ok: !result.verdict.shouldFailCi, verdict: result.verdict.verdict, reportPath: result.reportPath, summaryPath: result.summaryPath }) + '\n')
  if (result.verdict.shouldFailCi) process.exitCode = 1
}

if (import.meta.main) {
  await main()
}
