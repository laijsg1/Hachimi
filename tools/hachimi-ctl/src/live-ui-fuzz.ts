import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import type { WriteStream } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { decodePairingBundle, encodePairingBundle } from '@hachimi/protocol'
import {
  minimumAssistantReplies, minimumDraws, minimumNarrowActions, requiresZhScreenshot,
} from '../skills/ui-stateful-fuzzer/scripts/sampling.ts'
import { listFindings } from './fuzz-report-bug.ts'
import type { FuzzFinding } from './fuzz-report-bug.ts'
import { runIsolatedCommand, startIsolatedProcess } from './isolated-process.ts'

export type LiveFuzzMode = 'fake-agy' | 'real-agy' | 'external'

export type SkillPaths = {
  skillDir: string
  skillMd: string
  fuzzCtl: string
}

export type PiLocalConfigParams = {
  modelId: string
  baseUrl: string
  pwMcpBin: string
  screenshotsDir: string
  chromeExe?: string
  storageState?: string
  headed: boolean
}

export type HachimiSupplementParams = {
  skillMdPath: string
  fuzzCtlPath: string
  reportBugCliPath: string
  sandboxCliPath: string
  featureMapPath: string
  targetUrl: string
  mode: LiveFuzzMode
  runDir: string
  screenshotsDir: string
  sandboxRunId?: string
  proxyRunId?: string
  pairingCode?: string
  raceCompleted?: boolean
}

export type LiveFuzzOptions = {
  afterRace?: { port: number, storageState: string }
  mode?: LiveFuzzMode
  targetUrl?: string
  distDir?: string
  pairingCode?: string
  runDir?: string
  skillDir?: string
  envFile?: string
  piBin?: string
  pwMcp?: string
  chromeExe?: string
  headed?: boolean
  steps?: number
  timeoutMs?: number
  model?: string
  baseUrl?: string
}

export type LiveFuzzSummary = {
  finished: true
  mode: LiveFuzzMode
  exitCode: number | null
  exitSignal: NodeJS.Signals | null
  timedOut: boolean
  exportFailed?: boolean
  runDir: string
  targetUrl: string
  findingsCount: number
  findings: FuzzFinding[]
  agentOutputPath: string
  agentStderrPath: string
  reproTracePath: string
  screenshotsDir: string
}

const DEFAULT_MODEL = 'glm-5.3-flash'
const DEFAULT_BASE_URL = 'https://open.bigmodel.cn/api/coding/paas/v4'
const DEFAULT_MAC_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const sandboxCliPath = join(repoRoot, 'tools', 'hachimi-ctl', 'src', 'ui-fuzz-sandbox.ts')
const reportBugCliPath = join(repoRoot, 'tools', 'hachimi-ctl', 'src', 'fuzz-report-bug.ts')
const featureMapPath = join(repoRoot, 'docs', 'FEATURE_MAP.md')

export function resolveSkillPaths(skillDirOverride?: string): SkillPaths {
  const raw = skillDirOverride || process.env.HACHIMI_UI_FUZZ_SKILL_DIR || join(homedir(), '.agents', 'skills', 'ui-stateful-fuzzer')
  const skillDir = resolve(raw)
  const skillMd = join(skillDir, 'SKILL.md')
  const fuzzCtl = join(skillDir, 'scripts', 'fuzz-ctl.mjs')
  if (!existsSync(skillMd)) {
    throw new Error(`Missing ui-stateful-fuzzer SKILL.md at ${skillMd}. Pass --skill-dir or set HACHIMI_UI_FUZZ_SKILL_DIR.`)
  }
  if (!existsSync(fuzzCtl)) {
    throw new Error(`Missing ui-stateful-fuzzer script at ${fuzzCtl}. Pass --skill-dir or set HACHIMI_UI_FUZZ_SKILL_DIR.`)
  }
  return { skillDir, skillMd, fuzzCtl }
}

export function buildPiLocalConfig(params: PiLocalConfigParams) {
  const isDeepSeek = /deepseek/iu.test(params.modelId) || /deepseek/iu.test(params.baseUrl)
  const providerId = isDeepSeek ? 'hachimi-deepseek' : 'hachimi-glm'
  const thinkingFormat = isDeepSeek ? 'deepseek' : 'zai'

  const modelsJson = {
    providers: {
      [providerId]: {
        baseUrl: params.baseUrl,
        api: 'openai-completions',
        apiKey: '${FUZZ_LLM_API_KEY}',
        authHeader: true,
        models: [
          {
            id: params.modelId,
            name: params.modelId,
            reasoning: true,
            input: ['text', 'image'],
            contextWindow: 131072,
            maxTokens: 16384,
            compat: { thinkingFormat },
          },
        ],
      },
    },
  }

  const settingsJson = {
    images: { autoResize: false, blockImages: false },
  }

  const pwArgs = [
    ...(params.headed ? [] : ['--headless']),
    ...(params.chromeExe ? [`--executable-path=${params.chromeExe}`] : []),
    '--caps=vision',
    '--image-responses=allow',
    '--isolated',
    ...(params.storageState ? [`--storage-state=${params.storageState}`] : []),
    `--output-dir=${params.screenshotsDir}`,
  ]

  const mcpJson = {
    mcpServers: {
      playwright: {
        command: params.pwMcpBin,
        args: pwArgs,
        exposure: 'direct',
      },
    },
  }

  return { providerId, modelRef: `${providerId}/${params.modelId}`, modelsJson, settingsJson, mcpJson }
}

export function buildIsolatedAgentEnv(params: {
  apiKey: string
  runDir: string
  baseEnv?: NodeJS.ProcessEnv
}): Record<string, string> {
  const source = params.baseEnv ?? process.env
  return {
    PATH: source.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: source.HOME || '',
    TMPDIR: source.TMPDIR || tmpdir(),
    LANG: source.LANG || 'en_US.UTF-8',
    FUZZ_LLM_API_KEY: params.apiKey,
    FUZZ_RUN_DIR: params.runDir,
  }
}

export function buildHachimiSupplement(params: HachimiSupplementParams): string {
  const pairingLine = params.pairingCode
    ? `- **Pairing Bundle (paste into real UI pairing input to log in cleanly)**: \`${params.pairingCode}\``
    : '- **Pairing**: Use the real UI pairing dialog if prompted (or continue if already authenticated).'
  const sandboxHelpers = params.mode === 'external'
    ? ''
    : [
      `- **Backend X-ray / Sandbox Control**:`,
      `  - \`node "${params.sandboxCliPath}" xray --run-id ${params.sandboxRunId ?? 'latest'}\``,
      ...(params.mode === 'fake-agy'
        ? [
          `  - \`node "${params.sandboxCliPath}" next-turn <normal|approval|slow-gate|report|subtask|rich-reply|rich-subtask|composio-write> --run-id ${params.sandboxRunId ?? 'latest'}\``,
          `  - \`node "${params.sandboxCliPath}" release-gate --run-id ${params.sandboxRunId ?? 'latest'}\``,
          `  - \`node "${params.sandboxCliPath}" composio-complete-oauth --run-id ${params.sandboxRunId ?? 'latest'}\` (ONLY after clicking Connect in real UI!)`,
          `  - \`node "${params.sandboxCliPath}" composio-emit-event --run-id ${params.sandboxRunId ?? 'latest'} --toolkit gmail\``,
        ]
        : []),
    ].join('\n')

  const proxyRunFlag = params.proxyRunId ? ` --run-id ${params.proxyRunId}` : ''
  return `# Hachimi Local Live Fuzz Supplement

You MUST follow the loaded **ui-stateful-fuzzer** skill (\`${params.skillMdPath}\`) as your primary exploration protocol.

## Live Target (Already Running — Do NOT restart proxy or sandbox)
- **Target URL (via ui-stateful-fuzzer proxy)**: \`${params.targetUrl}/\`
- **Mode**: \`${params.mode}\`${params.sandboxRunId ? ` | **Sandbox Run ID**: \`${params.sandboxRunId}\`` : ''}${params.proxyRunId ? ` | **Proxy Run ID**: \`${params.proxyRunId}\`` : ''}
${pairingLine}
- **Full Feature Map (read freely as background map)**: \`${params.featureMapPath}\`
- **Real-time Findings & Screenshots Directory**: \`${params.runDir}\`

## Hachimi-Specific Helpers (via bash)
- **Fuzz Proxy control (already started)**:
  - \`node "${params.fuzzCtlPath}" step${proxyRunFlag} --note "..."\`
  - \`node "${params.fuzzCtlPath}" hold${proxyRunFlag} --stream ws --match '"type":"(turn[.]stream|reply[.]preview)"' --when after --timeout-ms 60000\`
  - \`node "${params.fuzzCtlPath}" release${proxyRunFlag}\`
  - \`node "${params.fuzzCtlPath}" disconnect${proxyRunFlag}\`
  - \`node "${params.fuzzCtlPath}" export${proxyRunFlag} --out "${join(params.runDir, 'repro-trace.json')}"\`
${sandboxHelpers ? `${sandboxHelpers}\n` : ''}- **Real-time Bug Reporting (CRITICAL — report EVERY suspected bug IMMEDIATELY!)**:
  1. For each suspected bug save a PNG via \`browser_take_screenshot\` with \`type: "png", scale: "css", filename: "bug-001.png"\` in \`${params.screenshotsDir}\`. Verify the saved path. Never capture a visible pairing code, key, or login credential. Include the viewport, locale, theme, exact numbered steps from a fresh session, expected and actual result, and verification evidence.
  2. Immediately log it to \`findings.jsonl\`:
     \`\`\`bash
     node "${params.reportBugCliPath}" add --run-dir "${params.runDir}" --title "..." --severity P1 --status suspected --surface "Desktop 1280x800 / zh-CN" --steps "..." --expected "..." --actual "..." --evidence "..." --screenshot "${params.screenshotsDir}/bug-001.png"
     \`\`\`
  3. Immediately verify live (same-input control / reload / exact DOM \`textContent\` + \`getBoundingClientRect()\` / \`xray\`), then update status:
     \`\`\`bash
     node "${params.reportBugCliPath}" update --run-dir "${params.runDir}" --id BUG-001 --status confirmed --evidence "..."
     \`\`\`
     (For a false alarm use \`--status expected_behavior\` with all text fields and explain why. Only this status may omit a screenshot.)

## Iron Rules
1. **ALL user-facing interactions MUST happen in the real browser UI** (including pasting the pairing bundle into the real pairing dialog, connecting apps, toggling themes/locales, resizing 1280x800 & 390x844, sending messages, opening drawers/modals).${params.mode === 'external' ? ' In external mode, skip seeded draws AND contextual follow-ups that disconnect pairing (`Unpair` / `Revoke` / localized equivalents such as `取消配对` / `撤销`) or generate pairing codes (`Generate Pairing Code` / `生成配对码`).' : ''}
2. **True Random-Walk (NO fixed checklist)**: Explore freely using a batch draw-then-explore cadence: start each batch of 3–5 actions with 1 seeded draw, then execute 2–4 contextual follow-ups on the destination surface (real multi-turn prompts, scrolling long panels/tabs so off-screen controls enter the viewport before drawing, exercising focus/hover toolbars). Mix >= 30% narrow mobile viewport actions, ${params.raceCompleted ? 'the harness already completed the mandatory WS Stop/follow-up race in this session before the walk (additional races optional)' : 'interleave at least one real manual-release WS hold race (discard any expired hold)'}, and follow \`coverageNudge\`.
3. **Telemetry cadence**: Start counting at navigation, including any pairing and the first question. After every 3–5 recorded UI actions, pause BEFORE your next gesture and run the step command above with a short note. Count clicks, keydowns, changes and submits separately (one gesture may emit multiple events). Check early if unsure. Read totalActions, hardErrors, activeHolds, streamSummary and coverageNudge. Restart the count from that total. Always check immediately after a race and once more before export.
4. **Zero Hallucinated Bugs**: Never confuse intentional \`line-clamp-2\` (\`scrollHeight > clientHeight\`) with glyph slicing; never claim a streaming race without a same-input/reload check; quote exact DOM \`textContent\` and bounding rects.
`
}

function loadLlmSettings(options: LiveFuzzOptions): { apiKey: string; baseUrl: string; modelId: string } {
  const fromFile: Record<string, string> = {}
  if (options.envFile) {
    const raw = readFileSync(resolve(options.envFile), 'utf8')
    for (const line of raw.split(/\r?\n/u)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const match = /^([A-Z0-9_]+)\s*=\s*(.*)$/u.exec(trimmed)
      if (match) fromFile[match[1]!] = match[2]!.replace(/^['"]|['"]$/gu, '')
    }
  }
  const apiKey = fromFile.FUZZ_LLM_API_KEY || process.env.FUZZ_LLM_API_KEY || ''
  const baseUrl = options.baseUrl || fromFile.FUZZ_LLM_BASE_URL || process.env.FUZZ_LLM_BASE_URL || DEFAULT_BASE_URL
  const modelId = options.model || fromFile.FUZZ_LLM_MODEL || process.env.FUZZ_LLM_MODEL || DEFAULT_MODEL
  if (!apiKey) {
    throw new Error('Missing FUZZ_LLM_API_KEY. Set FUZZ_LLM_API_KEY in environment or pass --env-file <path>.')
  }
  return { apiKey, baseUrl, modelId }
}

async function ensureWebDist(distDir: string, isDefaultDist: boolean): Promise<void> {
  const indexHtml = join(distDir, 'index.html')
  if (existsSync(indexHtml)) return
  if (!isDefaultDist) {
    throw new Error(`Custom --dist-dir is missing index.html: ${distDir}`)
  }
  const built = await runIsolatedCommand('pnpm', ['build:web'], { cwd: repoRoot, env: process.env })
  if (built.exitCode !== 0) {
    throw new Error(`pnpm build:web failed (${String(built.exitCode)}): ${(built.errors || built.output).slice(-1000)}`)
  }
}

function waitForReadyJson<T extends Record<string, unknown>>(
  proc: ReturnType<typeof startIsolatedProcess>,
  logStream: WriteStream,
  timeoutMs: number,
  label: string,
  isReady: (parsed: Record<string, unknown>) => boolean,
): Promise<T> {
  return new Promise((resolveReady, rejectReady) => {
    const stdout = proc.child.stdout
    if (!stdout) {
      rejectReady(new Error(`${label} stdout unavailable`))
      return
    }
    const rl = createInterface({ input: stdout })
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rl.close()
      fn()
    }
    const timer = setTimeout(() => finish(() => rejectReady(new Error(`${label} startup timeout after ${timeoutMs}ms`))), timeoutMs)
    rl.on('line', (line) => {
      logStream.write(line + '\n')
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>
        if (isReady(parsed)) finish(() => resolveReady(parsed as T))
      } catch {
        // Ignore non-JSON log lines during startup.
      }
    })
    proc.child.once('error', (err) => finish(() => rejectReady(new Error(`${label} spawn error: ${err.message}`))))
    void proc.exited.then(({ code }) => finish(() => rejectReady(new Error(`${label} exited early with code ${String(code)}`))))
  })
}

export function rewritePairingBundleOrigin(pairingCode: string, proxyOrigin: string): string {
  const decoded = decodePairingBundle(pairingCode)
  return encodePairingBundle({ ...decoded, url: proxyOrigin.replace(/\/+$/u, '') })
}

export function parsePositiveIntOption(raw: string | undefined, flagName: string, defaultValue: number, maxValue: number): number {
  if (raw === undefined) return defaultValue
  const trimmed = raw.trim()
  if (!/^\d+$/u.test(trimmed)) {
    throw new Error(`Invalid ${flagName} "${raw}". Expected a positive integer in [1, ${maxValue}].`)
  }
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value < 1 || value > maxValue) {
    throw new Error(`Invalid ${flagName} "${raw}". Expected a positive integer in [1, ${maxValue}].`)
  }
  return value
}

export function buildFuzzProxyStartArgs(params: {
  fuzzCtlPath: string
  fuzzCtlSource: string
  proxyPort?: number
  staticDir: string
  upstreamTargetUrl: string
  mode: LiveFuzzMode
  targetSteps: number
  afterRace: boolean
}): string[] {
  const supportsTargetSteps = params.fuzzCtlSource.includes('target-steps')
  const supportsRaceCompleted = params.fuzzCtlSource.includes('race-completed')
  return [
    params.fuzzCtlPath,
    'start',
    ...(params.proxyPort !== undefined ? ['--port', String(params.proxyPort)] : []),
    '--static-dir',
    params.staticDir,
    '--target',
    params.upstreamTargetUrl,
    ...(params.mode === 'external' ? ['--rewrite-host'] : []),
    '--api-prefix',
    '/api,/health,/ws,/mcp-oauth/callback',
    '--ws-mitm-path',
    '/ws',
    '--pass-heartbeat',
    '"type":"ping","type":"pong"',
    ...(supportsTargetSteps ? ['--target-steps', String(params.targetSteps)] : []),
    ...(params.afterRace && supportsRaceCompleted ? ['--race-completed'] : []),
  ]
}

export async function runLocalLiveFuzz(options: LiveFuzzOptions): Promise<LiveFuzzSummary> {
  const mode: LiveFuzzMode = options.mode ?? 'fake-agy'
  if (mode === 'external' && !options.targetUrl) {
    throw new Error('--target-url is required when --mode external')
  }
  const skillPaths = resolveSkillPaths(options.skillDir)
  const { apiKey, baseUrl, modelId } = loadLlmSettings(options)
  const defaultDist = join(repoRoot, 'apps', 'web', 'dist')
  const explicitDist = options.distDir ? resolve(options.distDir) : defaultDist
  const runId = `run-${new Date().toISOString().replace(/[:.]/gu, '-')}`
  const runDir = resolve(options.runDir || join(tmpdir(), 'hachimi-live-fuzz', runId))
  const agentDir = join(runDir, 'agent')
  const screenshotsDir = join(runDir, 'screenshots')
  mkdirSync(agentDir, { recursive: true, mode: 0o700 })
  mkdirSync(screenshotsDir, { recursive: true })

  const pwMcpBin = options.pwMcp || process.env.PLAYWRIGHT_MCP_BIN || join(repoRoot, 'node_modules', '.bin', 'playwright-mcp')
  if ((pwMcpBin.includes('/') || pwMcpBin.includes('\\')) && !existsSync(pwMcpBin)) {
    throw new Error(`Playwright MCP binary not found at ${pwMcpBin}. Run pnpm install or pass --pw-mcp / PLAYWRIGHT_MCP_BIN.`)
  }
  const chromeExe = options.chromeExe ?? (process.platform === 'darwin' && existsSync(DEFAULT_MAC_CHROME) ? DEFAULT_MAC_CHROME : undefined)
  const piBin = options.piBin || process.env.PI_BIN || 'pi'
  const timeoutMs = options.timeoutMs ?? 600_000
  const targetSteps = options.steps ?? 25
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error(`Invalid timeoutMs ${String(timeoutMs)}. Expected integer in [1, 2147483647].`)
  }
  if (!Number.isSafeInteger(targetSteps) || targetSteps < 1 || targetSteps > 10_000) {
    throw new Error(`Invalid steps ${String(targetSteps)}. Expected integer in [1, 10000].`)
  }

  await ensureWebDist(explicitDist, !options.distDir)

  let piProc: ReturnType<typeof startIsolatedProcess> | null = null
  let sandboxProc: ReturnType<typeof startIsolatedProcess> | null = null
  let fuzzProxyProc: ReturnType<typeof startIsolatedProcess> | null = null
  let proxyRunId: string | undefined
  const sandboxLog = mode === 'external' ? null : createWriteStream(join(runDir, 'sandbox.log'))
  const proxyLog = createWriteStream(join(runDir, 'fuzz-proxy.log'))

  const cleanup = async () => {
    await piProc?.stop('SIGTERM', 5000).catch(() => undefined)
    piProc = null
    if (proxyRunId) {
      await runIsolatedCommand(process.execPath, [skillPaths.fuzzCtl, 'stop', '--run-id', proxyRunId], {
        cwd: runDir,
        env: process.env,
        signal: AbortSignal.timeout(5000),
      }).catch(() => undefined)
    }
    await fuzzProxyProc?.stop('SIGTERM', 3000).catch(() => undefined)
    await sandboxProc?.stop('SIGTERM', 3000).catch(() => undefined)
    sandboxLog?.end()
    proxyLog.end()
  }

  let signalTriggered = false
  const onSignal = (sig: NodeJS.Signals) => {
    if (signalTriggered) return
    signalTriggered = true
    void cleanup().finally(() => process.exit(sig === 'SIGINT' ? 130 : 143))
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  try {
    let proxyStaticDir = explicitDist
    let upstreamTargetUrl = options.targetUrl ?? ''
    let proxyPort = options.afterRace?.port
    let sandboxRunId: string | undefined
    let pairingCode = options.pairingCode

    if (mode !== 'external') {
      const sandboxArgs = [sandboxCliPath, 'start', ...(mode === 'real-agy' ? ['--real-agy'] : ['--with-composio-mock'])]
      sandboxProc = startIsolatedProcess(process.execPath, sandboxArgs, { cwd: repoRoot, env: process.env })
      sandboxProc.child.stderr?.pipe(sandboxLog!)
      const info = await waitForReadyJson<{
        ready: true
        runId: string
        proxyPort: number
        distDir: string
        gatewayUrl: string
        pairingCode: string
      }>(sandboxProc, sandboxLog!, 60_000, 'ui-fuzz-sandbox', (obj) => obj.ready === true)
      sandboxRunId = info.runId
      proxyPort = info.proxyPort
      proxyStaticDir = info.distDir
      upstreamTargetUrl = info.gatewayUrl
      pairingCode = info.pairingCode
    }

    const fuzzCtlSource = readFileSync(skillPaths.fuzzCtl, 'utf8')
    const proxyArgs = buildFuzzProxyStartArgs({
      fuzzCtlPath: skillPaths.fuzzCtl,
      fuzzCtlSource,
      proxyPort,
      staticDir: proxyStaticDir,
      upstreamTargetUrl,
      mode,
      targetSteps,
      afterRace: Boolean(options.afterRace),
    })
    fuzzProxyProc = startIsolatedProcess(process.execPath, proxyArgs, { cwd: runDir, env: process.env })
    fuzzProxyProc.child.stderr?.pipe(proxyLog)
    const proxyInfo = await waitForReadyJson<{ proxyUrl?: string; runId?: string; seededDraws?: boolean }>(
      fuzzProxyProc,
      proxyLog,
      20_000,
      'ui-stateful-fuzzer proxy',
      (obj) => Boolean(obj.proxyUrl || obj.ready),
    )
    proxyRunId = typeof proxyInfo.runId === 'string' && proxyInfo.runId.length > 0 ? proxyInfo.runId : undefined
    const targetUrl = proxyInfo.proxyUrl || `http://127.0.0.1:${String(proxyPort ?? 0)}`
    if (mode === 'external' && pairingCode) {
      pairingCode = rewritePairingBundleOrigin(pairingCode, targetUrl)
    }

    const piConfig = buildPiLocalConfig({
      modelId,
      baseUrl,
      pwMcpBin,
      screenshotsDir,
      chromeExe,
      storageState: options.afterRace?.storageState,
      headed: options.headed === true,
    })
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify(piConfig.modelsJson, null, 2), { mode: 0o600 })
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify(piConfig.settingsJson, null, 2), { mode: 0o600 })
    writeFileSync(join(agentDir, 'mcp.json'), JSON.stringify(piConfig.mcpJson, null, 2), { mode: 0o600 })

    const supplementPath = join(runDir, 'hachimi-supplement.md')
    writeFileSync(
      supplementPath,
      buildHachimiSupplement({
        skillMdPath: skillPaths.skillMd,
        fuzzCtlPath: skillPaths.fuzzCtl,
        reportBugCliPath,
        sandboxCliPath,
        featureMapPath,
        targetUrl,
        mode,
        runDir,
        screenshotsDir,
        sandboxRunId,
        proxyRunId,
        raceCompleted: Boolean(options.afterRace),
        pairingCode,
      }),
      { mode: 0o600 },
    )

    const reproTracePath = join(runDir, 'repro-trace.json')
    const minDraws = minimumDraws(targetSteps)
    const minNarrow = minimumNarrowActions(targetSteps)
    const minReplies = minimumAssistantReplies(targetSteps)
    const needZh = requiresZhScreenshot(targetSteps)
    const completionTargets = [
      `matchedDraws >= ${minDraws}`,
      `totalActions >= ${targetSteps}`,
      ...(minNarrow > 0 ? [`mobileActions >= ${minNarrow}`] : []),
      `assistantReplies >= ${minReplies} AND completedTurns >= ${minReplies}`,
    ].join(', ')
    const screenshotChecks = [
      ...(mode === 'external' ? ['audit-response.png'] : []),
      ...(needZh ? ['audit-zh.png'] : []),
    ]
    const taskPrompt = [
      `Begin live random-walk exploration of Hachimi Web at ${targetUrl}/ following your loaded ui-stateful-fuzzer skill and the Hachimi supplement.`,
      ...(mode === 'external' ? [
        `${options.afterRace ? 'Already paired through the UI. In main chat,' : 'First pair through the UI, then'} send a harmless self-contained question in chat and wait for a real completed answer before any interruption tests. Save a screenshot showing that answer with browser_take_screenshot (type png, scale css, filename audit-response.png). Verify the PNG is in the screenshots directory from the supplement. Do not use real external services or credentials. Skip any draw or follow-up that would disconnect pairing (Unpair / Revoke / 取消配对 / 撤销) or generate a pairing code (Generate Pairing Code / 生成配对码).`,
      ] : []),
      `Start by opening ${targetUrl}/ in Chromium, ${options.afterRace ? 'keep the existing pairing intact, skip any draw that disconnects it or generates a pairing code,' : 'pair using the pairing bundle in the real UI if prompted,'} take an inline PNG screenshot (omit filename so you see pixels directly), and freely random-walk ~${targetSteps} real UI actions across Desktop (1280x800) and Mobile (390x844), Light/Dark themes, ZH/EN locales, rich replies, modals/settings${options.afterRace ? '' : ', and at least one slow-motion WS hold -> UI gesture -> manual release cycle'}.`,
      ...(proxyInfo.seededDraws ? [
        `MANDATORY: after pairing and the first reply, use a batch draw-then-explore cadence: start each batch of 3–5 actions with browser_evaluate (() => window.__uiFuzzDraw()) then browser_mouse_click_xy at its x,y, followed by 2–4 contextual follow-ups on the destination surface. Scroll long panels/tabs before drawing so off-screen controls enter the viewport, and exercise focus/hover toolbars. Check step after every 3–5 actions. Do not finish until ${completionTargets}. Review the final export and retry missing draws/replies/narrow actions.${screenshotChecks.length > 0 ? ` Verify ${screenshotChecks.join(' and ')} exist in ${screenshotsDir} before finishing.` : ''}`,
      ] : []),
      `Remember: every time you spot a real or suspected bug, save a PNG screenshot file AND immediately log/update it via fuzz-report-bug.ts so findings.jsonl and screenshots are preserved live!`,
      `At the end, run fuzz-ctl export to "${reproTracePath}" and output a concise summary of what you explored and verified.`,
    ].join('\n')

    const cleanEnv = buildIsolatedAgentEnv({ apiKey, runDir })
    process.stdout.write(JSON.stringify({ started: true, runDir, targetUrl, mode, skill: skillPaths.skillMd, screenshotsDir }) + '\n')

    const agentOutputPath = join(runDir, 'agent-output.md')
    const agentStderrPath = join(runDir, 'agent-stderr.log')
    const outStream = createWriteStream(agentOutputPath)
    const errStream = createWriteStream(agentStderrPath)
    piProc = startIsolatedProcess(
      piBin,
      [
        '--agent-dir',
        agentDir,
        '--print',
        '--mode',
        'text',
        '--no-session',
        '--tools',
        'read,bash,mcp__playwright__*',
        '-e',
        'builtin:mcp',
        '--skill',
        skillPaths.skillMd,
        '--append-system-prompt',
        supplementPath,
        '--no-approve',
        '--model',
        piConfig.modelRef,
        taskPrompt,
      ],
      { cwd: runDir, env: cleanEnv },
    )
    const pi = piProc
    pi.child.stdout?.pipe(outStream)
    pi.child.stderr?.pipe(errStream)

    let timedOut = false
    let spawnError: Error | null = null
    pi.child.once('error', (err) => {
      spawnError = err
    })
    const killTimer = setTimeout(() => {
      timedOut = true
      void pi.stop('SIGTERM', 5000)
    }, timeoutMs)

    const { code: exitCode, signal: exitSignal } = await pi.exited
    piProc = null
    clearTimeout(killTimer)
    outStream.end()
    errStream.end()
    if (spawnError) throw spawnError

    let exportFailed = false
    if (proxyRunId) {
      const tmpTracePath = `${reproTracePath}.tmp`
      const exported = await runIsolatedCommand(
        process.execPath,
        [skillPaths.fuzzCtl, 'export', '--run-id', proxyRunId, '--out', tmpTracePath],
        { cwd: runDir, env: process.env, signal: AbortSignal.timeout(5000) },
      ).catch(() => null)
      let validExport = false
      if (exported?.exitCode === 0 && existsSync(tmpTracePath)) {
        try {
          const content = readFileSync(tmpTracePath, 'utf8')
          if (content.trim().length > 0) {
            const parsed: unknown = JSON.parse(content)
            validExport = Boolean(parsed && typeof parsed === 'object' && Array.isArray((parsed as { actions?: unknown }).actions))
          }
        } catch {
          validExport = false
        }
      }
      if (validExport) {
        try {
          renameSync(tmpTracePath, reproTracePath)
        } catch {
          exportFailed = true
          rmSync(tmpTracePath, { force: true })
        }
      } else {
        exportFailed = true
        rmSync(tmpTracePath, { force: true })
      }
    } else if (mode === 'external' || !existsSync(reproTracePath)) {
      exportFailed = true
    }

    const findings = listFindings(runDir)
    const summary: LiveFuzzSummary = {
      finished: true,
      mode,
      exitCode,
      exitSignal,
      timedOut,
      exportFailed,
      runDir,
      targetUrl,
      findingsCount: findings.length,
      findings,
      agentOutputPath,
      agentStderrPath,
      reproTracePath,
      screenshotsDir,
    }
    writeFileSync(join(runDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8')
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n')
    return summary
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    await cleanup()
  }
}

function parseMode(raw: string): LiveFuzzMode {
  if (raw === 'fake-agy' || raw === 'real-agy' || raw === 'external') return raw
  throw new Error(`Invalid --mode "${raw}". Expected fake-agy, real-agy, or external.`)
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2)
  const cliArgs = rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs
  const { values } = parseArgs({
    args: cliArgs,
    options: {
      mode: { type: 'string', default: 'fake-agy' },
      'target-url': { type: 'string' },
      'dist-dir': { type: 'string' },
      'pairing-code': { type: 'string' },
      'run-dir': { type: 'string' },
      'skill-dir': { type: 'string' },
      'env-file': { type: 'string' },
      'pi-bin': { type: 'string' },
      'pw-mcp': { type: 'string' },
      'chrome-exe': { type: 'string' },
      headed: { type: 'boolean', default: false },
      steps: { type: 'string' },
      'timeout-ms': { type: 'string' },
      model: { type: 'string' },
      'base-url': { type: 'string' },
    },
  })
  const summary = await runLocalLiveFuzz({
    mode: parseMode(values.mode),
    targetUrl: values['target-url'],
    distDir: values['dist-dir'],
    pairingCode: values['pairing-code'],
    runDir: values['run-dir'],
    skillDir: values['skill-dir'],
    envFile: values['env-file'],
    piBin: values['pi-bin'],
    pwMcp: values['pw-mcp'],
    chromeExe: values['chrome-exe'],
    headed: values.headed,
    steps: parsePositiveIntOption(values.steps, '--steps', 25, 10_000),
    timeoutMs: parsePositiveIntOption(values['timeout-ms'], '--timeout-ms', 600_000, 2_147_483_647),
    model: values.model,
    baseUrl: values['base-url'],
  })
  if (summary.timedOut) {
    process.exitCode = summary.exitCode && summary.exitCode !== 0 ? summary.exitCode : 124
  } else if (summary.exitSignal !== null || summary.exitCode !== 0) {
    process.exitCode = summary.exitCode && summary.exitCode !== 0 ? summary.exitCode : 1
  } else if (summary.exportFailed) {
    process.exitCode = 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main()
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
