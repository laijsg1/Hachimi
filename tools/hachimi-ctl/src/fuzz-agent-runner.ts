import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import type { FuzzEvidenceSummary, FuzzPreflightResult, FuzzTimelineEntry } from './fuzz-agent-mcp.ts'
import type { ViewportBucket } from './fuzz-browser-probe.ts'
import { isLoopbackHost } from './fuzz-proxy-transport.ts'
import { redactSensitiveObject, redactSensitiveText } from './fuzz-trace.ts'
import type { FuzzHardError, FuzzHoldOutcome } from './fuzz-trace.ts'
import { runIsolatedCommand } from './isolated-process.ts'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const MCP_BRIDGE_PATH = fileURLToPath(new URL('./fuzz-agent-mcp.ts', import.meta.url))
const EXPLORER_PROMPT_PATH = fileURLToPath(new URL('../fuzz-agent/explorer.md', import.meta.url))
const FEATURE_MAP_PATH = join(REPO_ROOT, 'docs', 'FEATURE_MAP.md')
const PLAYWRIGHT_MCP_BIN = join(REPO_ROOT, 'node_modules/.bin/playwright-mcp')

const SAFE_BROWSER_ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'DISPLAY', 'XDG_RUNTIME_DIR'] as const
const SAFE_BRIDGE_ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL'] as const

export type FuzzVerdict = 'PASS' | 'BLOCKED' | 'INCOMPLETE' | 'FAIL'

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
  runId?: string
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

export type RunnerPreflightResult = {
  ok: boolean
  blockingReasons: string[]
  gatewayHealthy: boolean
  composioMockHealthy: boolean | null
}

export type DeterministicVerdictResult = {
  verdict: FuzzVerdict
  hardErrorCount: number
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
  opsUrl?: string
  composioControlUrl?: string
  secretsFile?: string
  timeoutMs?: number
  minBrowserActions?: number
  requireBothViewports?: boolean
  featureContextFile?: string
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
    if (options.runId) bridgeArgs.push(`--run-id=${options.runId}`)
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

export function evaluateDeterministicVerdict(options: {
  agentExitCode: number | null
  preflight: { ok: boolean; blockingReasons: string[] } | null
  evidence: FuzzEvidenceSummary | null
  minBrowserActions?: number
  requireBothViewports?: boolean
}): DeterministicVerdictResult {
  const hardErrorCount = options.evidence?.hardErrors.length ?? 0
  const minActions = options.minBrowserActions ?? 5
  const reasons: string[] = []
  let verdict: FuzzVerdict = 'PASS'

  const runnerBlocked = Boolean(options.preflight && !options.preflight.ok)
  const bridgeBlocked = Boolean(options.evidence?.preflight && !options.evidence.preflight.ok)

  if (runnerBlocked || bridgeBlocked) {
    verdict = 'BLOCKED'
    const combined = new Set<string>([
      ...(options.preflight && !options.preflight.ok ? options.preflight.blockingReasons : []),
      ...(options.evidence?.preflight && !options.evidence.preflight.ok ? options.evidence.preflight.blockingReasons : []),
    ])
    if (combined.size === 0) combined.add('unknown')
    for (const reason of combined) reasons.push(`preflight_blocked:${reason}`)
  } else if (options.agentExitCode !== 0) {
    verdict = 'FAIL'
    reasons.push(`agent_exit_${String(options.agentExitCode)}`)
  } else if (options.evidence === null) {
    verdict = 'FAIL'
    reasons.push('missing_or_unreadable_evidence')
  } else if (hardErrorCount > 0) {
    verdict = 'FAIL'
    reasons.push(`deterministic_hard_errors:${hardErrorCount}`)
  } else {
    if (!options.evidence.probeReady) {
      verdict = 'INCOMPLETE'
      reasons.push('probe_not_ready')
    }
    if (!options.evidence.telemetryHealthy) {
      verdict = 'INCOMPLETE'
      reasons.push('telemetry_unhealthy')
    }
    const substantiveTools = options.evidence.exercisedTools.filter(
      (t) => t !== 'fuzz_target_info' && t !== 'ws_status' && (t !== 'ws_hold' || options.evidence!.effectiveRaceCount > 0),
    )
    if (substantiveTools.length === 0) {
      verdict = 'INCOMPLETE'
      reasons.push('no_substantive_mcp_tools_exercised')
    }
    if (options.evidence.browserActionCount < minActions) {
      verdict = 'INCOMPLETE'
      reasons.push(`insufficient_browser_actions:${options.evidence.browserActionCount}/${minActions}`)
    }
    if (minActions > 0 && (options.evidence.wsGenerations['/ws'] ?? 0) < 1) {
      verdict = 'INCOMPLETE'
      reasons.push('ws_never_connected')
    }
    if (options.requireBothViewports) {
      const hasDesktop = options.evidence.visitedViewports.includes('desktop')
      const hasMobile = options.evidence.visitedViewports.includes('mobile')
      if (!hasDesktop || !hasMobile) {
        verdict = 'INCOMPLETE'
        reasons.push('missing_viewport_coverage')
      }
    }
  }

  return {
    verdict,
    hardErrorCount,
    shouldFailCi: verdict !== 'PASS',
    reasons,
  }
}

async function readSecretsForRunner(secretsFile?: string): Promise<{ opsToken?: string; composioControlToken?: string; ownerPairingBundle?: string }> {
  if (!secretsFile) return {}
  try {
    const raw = await readFile(secretsFile, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const rec = parsed as Record<string, unknown>
    return {
      opsToken: typeof rec.opsToken === 'string' ? rec.opsToken : undefined,
      composioControlToken: typeof rec.composioControlToken === 'string' ? rec.composioControlToken : undefined,
      ownerPairingBundle: typeof rec.ownerPairingBundle === 'string' ? rec.ownerPairingBundle : undefined,
    }
  } catch {
    return {}
  }
}

async function runRunnerPreflight(options: {
  targetEnv: 'fake-agy' | 'external'
  targetUrl?: string
  composioControlUrl?: string
  composioControlToken?: string
}): Promise<RunnerPreflightResult> {
  if (options.targetEnv !== 'external') {
    return { ok: true, blockingReasons: [], gatewayHealthy: true, composioMockHealthy: null }
  }
  const blockingReasons: string[] = []
  let gatewayHealthy = false
  if (!options.targetUrl) {
    blockingReasons.push('missing_target_url')
  } else {
    try {
      const res = await fetch(`${options.targetUrl.replace(/\/+$/u, '')}/health`, { signal: AbortSignal.timeout(5000) })
      if (res.status === 200) {
        const parsed: unknown = await res.json().catch(() => null)
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>
          gatewayHealthy = rec.ok === true || rec.status === 'ok'
        }
      }
    } catch {
      gatewayHealthy = false
    }
    if (!gatewayHealthy) blockingReasons.push('gateway_health_failed')
  }

  let composioMockHealthy: boolean | null = null
  if (options.composioControlUrl && options.composioControlToken) {
    try {
      const res = await fetch(`${options.composioControlUrl.replace(/\/+$/u, '')}/__mock/state`, {
        headers: { Authorization: `Bearer ${options.composioControlToken}` },
        signal: AbortSignal.timeout(5000),
      })
      composioMockHealthy = res.status === 200
    } catch {
      composioMockHealthy = false
    }
    if (!composioMockHealthy) blockingReasons.push('composio_mock_unhealthy')
  }

  return { ok: blockingReasons.length === 0, blockingReasons, gatewayHealthy, composioMockHealthy }
}

async function readEvidenceFile(filePath: string, expectedRunId: string, expectedMode: 'fake-agy' | 'external'): Promise<FuzzEvidenceSummary | null> {
  try {
    const rawText = await readFile(filePath, 'utf8')
    const parsed: unknown = JSON.parse(rawText)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const rec = parsed as Record<string, unknown>
    if (rec.version !== 1 || !Array.isArray(rec.hardErrors) || !Array.isArray(rec.actions)) return null
    const validErrors: FuzzHardError[] = []
    for (const item of rec.hardErrors) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) return null
      const errRec = item as Record<string, unknown>
      if (typeof errRec.source !== 'string' || typeof errRec.message !== 'string') return null
      validErrors.push(item as FuzzHardError)
    }
    const meta = rec.meta
    if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return null
    const metaRec = meta as Record<string, unknown>
    if (metaRec.runId !== expectedRunId || metaRec.mode !== expectedMode) return null
    if (typeof metaRec.probeReady !== 'boolean' || typeof metaRec.telemetryHealthy !== 'boolean') return null
    if (typeof metaRec.preflight !== 'object' || metaRec.preflight === null || Array.isArray(metaRec.preflight)) return null
    const preRec = metaRec.preflight as Record<string, unknown>
    if (typeof preRec.ok !== 'boolean' || !Array.isArray(preRec.blockingReasons)) return null

    const streamRaw = metaRec.streamSummary as FuzzEvidenceSummary['streamSummary'] | undefined
    const toolsRaw = Array.isArray(metaRec.exercisedTools) ? metaRec.exercisedTools.filter((item): item is string => typeof item === 'string') : []
    const viewportsRaw = Array.isArray(metaRec.visitedViewports)
      ? metaRec.visitedViewports.filter((item): item is ViewportBucket => item === 'desktop' || item === 'mobile')
      : []
    const timelineRaw: FuzzTimelineEntry[] = Array.isArray(metaRec.timeline)
      ? metaRec.timeline
        .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null && !Array.isArray(item))
        .filter((item) => typeof item.action === 'string' && typeof item.detail === 'string' && (item.source === 'browser' || item.source === 'mcp'))
        .map((item) => ({
          atMs: typeof item.atMs === 'number' ? item.atMs : 0,
          source: item.source as 'browser' | 'mcp',
          ...(typeof item.viewport === 'string' ? { viewport: item.viewport } : {}),
          action: item.action as string,
          detail: item.detail as string,
        }))
      : []
    const wsGens = rec.wsGenerations && typeof rec.wsGenerations === 'object' && !Array.isArray(rec.wsGenerations)
      ? (rec.wsGenerations as Record<string, number>)
      : {}
    return {
      runId: expectedRunId,
      hardErrors: validErrors,
      wsGenerations: wsGens,
      recentHoldOutcomes: Array.isArray(rec.holdOutcomes) ? (rec.holdOutcomes as FuzzHoldOutcome[]) : [],
      streamSummary: streamRaw ?? { totalFrames: 0, heldFrames: 0, droppedFrames: 0, framesByType: {} },
      exercisedTools: toolsRaw,
      desktopEnabled: typeof metaRec.desktopEnabled === 'boolean' ? metaRec.desktopEnabled : null,
      probeReady: metaRec.probeReady,
      telemetryHealthy: metaRec.telemetryHealthy,
      rejectedRequests: typeof metaRec.rejectedRequests === 'number' ? metaRec.rejectedRequests : 0,
      droppedEvents: typeof metaRec.droppedEvents === 'number' ? metaRec.droppedEvents : 0,
      failedBatches: typeof metaRec.failedBatches === 'number' ? metaRec.failedBatches : 0,
      effectiveRaceCount: typeof metaRec.effectiveRaceCount === 'number' ? metaRec.effectiveRaceCount : 0,
      browserActionCount: typeof metaRec.browserActionCount === 'number' ? metaRec.browserActionCount : 0,
      visitedViewports: viewportsRaw,
      coverageNudge: typeof metaRec.coverageNudge === 'string' ? metaRec.coverageNudge : '',
      preflight: metaRec.preflight as FuzzPreflightResult,
      timeline: timelineRaw,
    }
  } catch {
    return null
  }
}

async function loadOptionalText(filePath: string, maxChars: number): Promise<string | null> {
  try {
    const raw = (await readFile(filePath, 'utf8')).trim()
    if (!raw) return null
    return raw.length > maxChars ? `${raw.slice(0, maxChars)}\n\n…(truncated)` : raw
  } catch {
    return null
  }
}

function renderActionTimelineMarkdown(timeline: readonly FuzzTimelineEntry[]): string[] {
  if (timeline.length === 0) return []
  const escapeCell = (s: string) => s.replace(/\|/gu, '\\|').replace(/[\r\n]+/gu, ' ').slice(0, 140)
  const rows = timeline.map((entry, idx) =>
    `| ${idx + 1} | ${entry.atMs} | \`${entry.source}\` | ${entry.viewport ? `\`${entry.viewport}\`` : '-'} | \`${escapeCell(entry.action)}\` | ${escapeCell(entry.detail)} |`,
  )
  return [
    '',
    `<details><summary>Action Timeline (${timeline.length} steps)</summary>`,
    '',
    '| # | Time (ms) | Source | Viewport | Action | Detail |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
    '</details>',
  ]
}

export async function runLiveFuzzAgent(options: LiveFuzzRunOptions): Promise<{
  reportPath: string
  summaryPath: string
  evidencePath: string
  summary: Record<string, unknown>
  verdict: DeterministicVerdictResult
}> {
  const startedAtMs = Date.now()
  const runId = randomBytes(8).toString('hex')
  const piBin = options.piBin ?? 'pi'
  const outputDir = resolve(options.outputDir)
  await mkdir(outputDir, { recursive: true })
  const reportPath = join(outputDir, 'report.md')
  const summaryPath = join(outputDir, 'summary.json')

  const fileSecrets = await readSecretsForRunner(options.secretsFile)
  const secretsToScrub = [
    options.apiKey,
    fileSecrets.opsToken ?? '',
    fileSecrets.composioControlToken ?? '',
    fileSecrets.ownerPairingBundle ?? '',
    ...(options.extraSecrets ?? []),
  ].filter(Boolean)

  const tempRoot = await mkdtemp(join(tmpdir(), 'hachimi-pi-fuzz-'))
  const emptyCwd = join(tempRoot, 'cwd')
  const agentDir = join(tempRoot, 'agent')
  const workDir = options.workDir ? resolve(options.workDir) : join(tempRoot, 'work')
  await mkdir(emptyCwd, { recursive: true, mode: 0o700 })
  await mkdir(workDir, { recursive: true, mode: 0o700 })

  const evidencePath = join(workDir, `evidence-${runId}.json`)
  const piEnv: NodeJS.ProcessEnv = {
    ...buildMinimalBridgeEnv(options.sourceEnv),
    FUZZ_LLM_API_KEY: options.apiKey,
  }
  const signal = options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined

  try {
    const preflight = await runRunnerPreflight({
      targetEnv: options.targetEnv,
      targetUrl: options.targetUrl,
      composioControlUrl: options.composioControlUrl,
      composioControlToken: fileSecrets.composioControlToken,
    })

    let agentExitCode: number | null = null
    let explorerText = ''
    let evidence: FuzzEvidenceSummary | null = null

    if (!preflight.ok) {
      explorerText = `Pi exploration skipped: preflight failed (${preflight.blockingReasons.join(', ')}).`
    } else {
      const cfg = await buildPiAgentConfig({
        agentDir,
        baseUrl: options.baseUrl,
        model: options.model,
        includeMcp: true,
        targetEnv: options.targetEnv,
        runId,
        distDir: options.distDir,
        targetUrl: options.targetUrl,
        evidenceOut: evidencePath,
        opsUrl: options.opsUrl,
        composioControlUrl: options.composioControlUrl,
        secretsFile: options.secretsFile,
        sourceEnv: options.sourceEnv,
      })
      const featureMapText = await loadOptionalText(FEATURE_MAP_PATH, 10_000)
      const extraContextText = options.featureContextFile ? await loadOptionalText(resolve(options.featureContextFile), 6000) : null
      const defaultPrompt = [
        'Begin adaptive random-walk exploration of Hachimi Web via the real browser UI. Start by calling fuzz_target_info, follow every rule in the system prompt, and end with collect_evidence and your structured report.',
        ...(featureMapText ? ['', '## Live Feature Map (Auto-Loaded From Repo)', '', featureMapText] : []),
        ...(extraContextText ? ['', '## Recent Changed Files Context', '', extraContextText] : []),
      ].join('\n')
      const explorerTask = options.promptOverride?.trim() || defaultPrompt
      const piArgs = [
        '--agent-dir', cfg.agentDir,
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
        '--model', `${cfg.modelProfile.provider}/${cfg.modelProfile.modelId}`,
        '--system-prompt', EXPLORER_PROMPT_PATH,
        explorerTask,
      ]
      try {
        const res = await runIsolatedCommand(piBin, piArgs, { cwd: emptyCwd, env: piEnv, signal })
        agentExitCode = res.exitCode
        explorerText = sanitizeReportText(res.output || res.errors || '(Explorer produced no output)', secretsToScrub)
      } catch (err) {
        agentExitCode = null
        const errMsg = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
        explorerText = sanitizeReportText(`Explorer execution interrupted or failed (${errMsg}).`, secretsToScrub)
      }
      evidence = await readEvidenceFile(evidencePath, runId, options.targetEnv)
    }

    const durationMs = Date.now() - startedAtMs
    const verdict = evaluateDeterministicVerdict({
      agentExitCode,
      preflight,
      evidence,
      minBrowserActions: options.minBrowserActions,
      requireBothViewports: options.requireBothViewports,
    })

    const browserActionCount = evidence?.browserActionCount ?? 0
    const visitedViewports = evidence?.visitedViewports ?? []
    const wsGenerations = evidence?.wsGenerations ?? {}
    const exercisedTools = evidence?.exercisedTools ?? []
    const holdOutcomeCount = evidence?.recentHoldOutcomes.length ?? 0
    const hardErrorLines = (evidence?.hardErrors ?? []).slice(0, 20).map((err, idx) =>
      `- ${idx + 1}. \`[${err.source}${err.kind ? `/${err.kind}` : ''}]\` ${err.path ? `(\`${err.path}\`) ` : ''}${err.message}${err.detail ? ` (${err.detail})` : ''}`,
    )

    const finalReport = sanitizeReportText([
      '# Hachimi Live Multimodal Fuzz Report',
      '',
      '## Deterministic Gate Summary',
      '',
      `- **Verdict**: \`${verdict.verdict}\``,
      `- **Run ID**: \`${runId}\` | **Target Env**: \`${options.targetEnv}\` | **Model**: \`${options.model}\` | **Duration**: \`${durationMs}ms\``,
      `- **Preflight**: \`${preflight.ok ? 'ok' : 'blocked'}\` (gatewayHealthy=\`${preflight.gatewayHealthy}\`, composioMockHealthy=\`${String(preflight.composioMockHealthy)}\`, desktopEnabled=\`${String(evidence?.desktopEnabled ?? null)}\`)`,
      `- **Telemetry Health**: \`probeReady=${String(evidence?.probeReady ?? false)}\`, \`telemetryHealthy=${String(evidence?.telemetryHealthy ?? false)}\`, \`rejected=${String(evidence?.rejectedRequests ?? 0)}\`, \`dropped=${String(evidence?.droppedEvents ?? 0)}\`, \`failedBatches=${String(evidence?.failedBatches ?? 0)}\``,
      `- **Hard Errors**: \`${verdict.hardErrorCount}\``,
      `- **Browser Actions**: \`${browserActionCount}\` | **Effective WS Races**: \`${evidence?.effectiveRaceCount ?? 0}\``,
      `- **Visited Viewports**: ${visitedViewports.length ? visitedViewports.map((v) => `\`${v}\``).join(', ') : '`none`'}`,
      `- **WS Generations**: \`${JSON.stringify(wsGenerations)}\``,
      `- **Exercised Tools**: ${exercisedTools.length ? exercisedTools.map((t) => `\`${t}\``).join(', ') : '`none`'}`,
      `- **Decision Reasons**: ${verdict.reasons.length ? verdict.reasons.map((r) => `\`${r}\``).join(', ') : '`none`'}`,
      ...(hardErrorLines.length > 0 ? ['', '## Deterministic Hard Errors', '', ...hardErrorLines] : []),
      ...renderActionTimelineMarkdown(evidence?.timeline ?? []),
      '',
      '## Online Explorer Report (Candidate Findings & Self-Verification)',
      '',
      explorerText,
    ].join('\n'), secretsToScrub)

    const summary = redactSensitiveObject({
      runId,
      targetEnv: options.targetEnv,
      model: options.model,
      durationMs,
      agentExitCode,
      preflight,
      bridgePreflight: evidence?.preflight ?? null,
      verdict: verdict.verdict,
      shouldFailCi: verdict.shouldFailCi,
      hardErrorCount: verdict.hardErrorCount,
      probeReady: evidence?.probeReady ?? false,
      telemetryHealthy: evidence?.telemetryHealthy ?? false,
      effectiveRaceCount: evidence?.effectiveRaceCount ?? 0,
      browserActionCount,
      visitedViewports,
      wsGenerations,
      exercisedTools,
      holdOutcomeCount,
      reasons: verdict.reasons,
    })

    await writeFile(reportPath, finalReport + '\n', 'utf8')
    await writeFile(summaryPath, sanitizeReportText(JSON.stringify(summary, null, 2), secretsToScrub) + '\n', 'utf8')
    return { reportPath, summaryPath, evidencePath, summary, verdict }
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
      'ops-url': { type: 'string' },
      'composio-control-url': { type: 'string' },
      'secrets-file': { type: 'string' },
      'timeout-ms': { type: 'string' },
      'min-actions': { type: 'string', default: '5' },
      'require-both-viewports': { type: 'boolean', default: false },
      'feature-context-file': { type: 'string' },
    },
  })

  const targetEnv = values['target-env'] === 'external' ? 'external' : values['target-env'] === 'fake-agy' ? 'fake-agy' : null
  if (!targetEnv) throw new Error(`Invalid --target-env: ${values['target-env']}`)
  const baseUrl = values['base-url'] || process.env.FUZZ_LLM_BASE_URL || ''
  const model = values.model && values.model !== 'default' ? values.model : (process.env.FUZZ_LLM_MODEL || 'glm-5.3-flash')
  const apiKey = process.env.FUZZ_LLM_API_KEY || ''
  if (!baseUrl) throw new Error('Missing --base-url or FUZZ_LLM_BASE_URL')
  if (!apiKey) throw new Error('Missing FUZZ_LLM_API_KEY')
  const minActionsRaw = Number(values['min-actions'])
  const minBrowserActions = Number.isFinite(minActionsRaw) && minActionsRaw >= 0 ? Math.trunc(minActionsRaw) : 5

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
    opsUrl: values['ops-url'],
    composioControlUrl: values['composio-control-url'],
    secretsFile: values['secrets-file'],
    timeoutMs: values['timeout-ms'] ? Number(values['timeout-ms']) : undefined,
    minBrowserActions,
    requireBothViewports: values['require-both-viewports'],
    featureContextFile: values['feature-context-file'],
  })
  process.stdout.write(JSON.stringify({ ok: !result.verdict.shouldFailCi, verdict: result.verdict.verdict, reportPath: result.reportPath, summaryPath: result.summaryPath }) + '\n')
  if (result.verdict.shouldFailCi) process.exitCode = 1
}

if (import.meta.main) {
  await main()
}
