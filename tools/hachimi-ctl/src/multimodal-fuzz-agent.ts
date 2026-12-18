import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import type { Browser } from 'playwright-core'
import {
  CoverageTracker,
  DEFAULT_MANDATORY_COVERAGE_KEYS,
  verifyEnLocaleChromeEvidence,
  verifyManualWsHoldActReleaseEvidence,
  verifyWideMarkdownTableEvidence,
  type RunVerdictSummary,
} from './multimodal-coverage.ts'
import {
  buildDomObservation,
  formatDomObservationForPrompt,
} from './multimodal-dom-map.ts'
import {
  createNoopFuzzControlChannel,
  executeActionBatch,
  EXPLORER_SYSTEM_PROMPT,
  EXPLORER_TOOL_SPECS,
  parseActionRequests,
  type MutableSessionState,
} from './multimodal-explorer-tools.ts'
import {
  startFakeAgyFuzzEnvironment,
  startSafeStaticDistServer,
} from './multimodal-fake-agy-env.ts'
import {
  generateSanitizedArtifacts,
  runIndependentVisualJudge,
  type CuratedScreenshotItem,
} from './multimodal-judge.ts'
import {
  createOpenAiCompatibleVisionClient,
  encodePngDataUrl,
  isAllowedMultimodalModel,
} from './multimodal-llm.ts'
import { redactForLlmAndArtifacts } from './multimodal-sanitization.ts'
import {
  VIEWPORT_SIZES,
  type CoverageKey,
  type ExecutedActionRecord,
  type FeatureId,
  type FindingSeverity,
  type FuzzControlChannel,
  type JudgeVerdict,
  type MultimodalContentPart,
  type MultimodalLlmClient,
  type MultimodalMessage,
  type RecordedFinding,
} from './multimodal-types.ts'

export {
  createNoopFuzzControlChannel,
  executeActionBatch,
  EXPLORER_SYSTEM_PROMPT,
  EXPLORER_TOOL_SPECS,
  startSafeStaticDistServer as startStaticDistServer,
}

export type ExplorerControllerHooks = {
  readonly pairTestDevice?: (operation: 'pair_second' | 'revoke_second') => Promise<{ readonly ok: boolean; readonly summary: string }>
  readonly injectComposioEvent?: (eventKind: 'oauth_complete' | 'ambient_event' | 'approval_write') => Promise<{ readonly ok: boolean; readonly summary: string }>
}

export type RunMultimodalExplorerOptions = {
  readonly targetUrl: string
  readonly allowedOrigins?: readonly string[]
  readonly outputDir: string
  readonly explorerClient: MultimodalLlmClient
  readonly judgeClient?: MultimodalLlmClient
  readonly fuzzControl?: FuzzControlChannel
  readonly hooks?: ExplorerControllerHooks
  readonly mandatoryCoverageKeys?: readonly CoverageKey[]
  readonly maxSteps?: number
  readonly failOnSeverity?: FindingSeverity
  readonly targetEnv?: string
  readonly extraSecrets?: readonly string[]
  readonly onTeardown?: () => Promise<void>
}

export type MultimodalExplorerRunResult = {
  readonly runId: string
  readonly verdictSummary: RunVerdictSummary
  readonly findings: readonly RecordedFinding[]
  readonly verdicts: readonly JudgeVerdict[]
  readonly stepsExecuted: number
  readonly hardErrors: number
  readonly reportPath: string
  readonly findingsJsonPath: string
  readonly reportMarkdown: string
}

const BROWSER_ENV_ALLOWLIST = [
  'PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'DISPLAY', 'XDG_RUNTIME_DIR', 'PLAYWRIGHT_BROWSERS_PATH',
] as const

export function buildMinimalBrowserEnv(
  sourceEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const key of BROWSER_ENV_ALLOWLIST) {
    const val = sourceEnv[key]
    if (typeof val === 'string' && val.length > 0) {
      result[key] = val
    }
  }
  result.PLAYWRIGHT_BROWSERS_PATH ??= '0'
  return result
}

const IMAGE_COMPACTION_THRESHOLD = 8
const RECENT_IMAGES_TO_KEEP = 3

function compactOldImagesAtBoundary(messages: MultimodalMessage[]): void {
  const imageMsgIndices: number[] = []
  for (let i = 1; i < messages.length; i += 1) {
    const msg = messages[i]
    if (msg?.role === 'user' && Array.isArray(msg.content) && msg.content.some((p) => p.type === 'image_url')) {
      imageMsgIndices.push(i)
    }
  }
  if (imageMsgIndices.length < IMAGE_COMPACTION_THRESHOLD) return
  const toCompact = imageMsgIndices.slice(0, imageMsgIndices.length - RECENT_IMAGES_TO_KEEP)
  for (const idx of toCompact) {
    const msg = messages[idx]
    if (!msg || !Array.isArray(msg.content)) continue
    const compactedParts: MultimodalContentPart[] = msg.content.map((part) => (
      part.type === 'image_url'
        ? { type: 'text', text: '[Earlier screenshot compacted at boundary to preserve context window]' }
        : part
    ))
    messages[idx] = { ...msg, content: compactedParts }
  }
}

async function launchHeadlessChromium(): Promise<Browser> {
  // P2-14: Set PLAYWRIGHT_BROWSERS_PATH BEFORE dynamically importing playwright-core
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= '0'
  const { chromium } = await import('playwright-core')
  // P1-2: Explicit minimal env allowlist — NEVER inherit FUZZ_LLM_API_KEY / GITHUB_TOKEN
  const env = buildMinimalBrowserEnv(process.env)
  return chromium
    .launch({ headless: true, env })
    .catch(() => chromium.launch({ headless: true, channel: 'chrome', env }))
}

function isUrlAllowedForBrowser(rawUrl: string, allowedOrigins: ReadonlySet<string>): boolean {
  if (rawUrl.startsWith('data:') || rawUrl.startsWith('blob:') || rawUrl.startsWith('about:')) {
    return true
  }
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
      const httpOrigin = `${parsed.protocol === 'wss:' ? 'https:' : 'http:'}//${parsed.host}`
      return allowedOrigins.has(httpOrigin)
    }
    return allowedOrigins.has(parsed.origin)
  } catch {
    return false
  }
}

export async function runMultimodalExplorer(
  options: RunMultimodalExplorerOptions,
): Promise<MultimodalExplorerRunResult> {
  const runId = `mmfuzz-${randomUUID().slice(0, 8)}`
  const startedAt = new Date().toISOString()
  const maxSteps = Math.max(1, Math.min(80, options.maxSteps ?? 12))
  const publicScreenshotsDir = join(options.outputDir, 'screenshots')
  const privateRawDir = await mkdtemp(join(tmpdir(), 'hachimi-mmfuzz-raw-'))
  await mkdir(publicScreenshotsDir, { recursive: true })

  const targetOrigin = new URL(options.targetUrl).origin
  const allowedOrigins = new Set<string>([targetOrigin, ...(options.allowedOrigins ?? [])])
  const fuzzControl = options.fuzzControl ?? createNoopFuzzControlChannel()
  const coverage = new CoverageTracker(options.mandatoryCoverageKeys ?? DEFAULT_MANDATORY_COVERAGE_KEYS)

  const state: MutableSessionState = {
    viewport: 'desktop-1440',
    theme: 'light',
    locale: 'zh-CN',
    localeVerified: false,
    hardErrors: [],
    dialogTriggered: false,
  }

  const findings: RecordedFinding[] = []
  const recordedFindingKeys = new Set<string>()
  const actionHistory: ExecutedActionRecord[] = []
  const curatedScreenshots: CuratedScreenshotItem[] = []
  const messages: MultimodalMessage[] = [{ role: 'system', content: EXPLORER_SYSTEM_PROMPT }]
  let stepsExecuted = 0

  function addFindingOnce(dedupKey: string, finding: RecordedFinding): void {
    if (recordedFindingKeys.has(dedupKey)) return
    recordedFindingKeys.add(dedupKey)
    findings.push(finding)
  }

  const browser = await launchHeadlessChromium()
  let teardownDone = false
  try {
    // P1-9: Context-wide network confinement + serviceWorkers blocked
    const context = await browser.newContext({
      viewport: VIEWPORT_SIZES[state.viewport],
      serviceWorkers: 'block',
    })

    await context.route('**/*', async (route) => {
      const reqUrl = route.request().url()
      if (!isUrlAllowedForBrowser(reqUrl, allowedOrigins)) {
        await route.abort('blockedbyclient')
        return
      }
      await route.continue()
    })

    await context.routeWebSocket('**/*', (ws) => {
      if (!isUrlAllowedForBrowser(ws.url(), allowedOrigins)) {
        ws.close({ code: 1008, reason: 'Blocked cross-origin WebSocket' })
        return
      }
      ws.connectToServer()
    })

    const page = await context.newPage()

    page.on('pageerror', (err) => {
      state.hardErrors.push(redactForLlmAndArtifacts(`pageerror: ${err.message}`, options.extraSecrets))
    })
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        state.hardErrors.push(redactForLlmAndArtifacts(`console.error: ${msg.text()}`, options.extraSecrets))
      }
    })
    page.on('dialog', async (dialog) => {
      state.dialogTriggered = true
      await dialog.dismiss().catch(() => undefined)
    })

    await page.goto(options.targetUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 })

    for (let step = 1; step <= maxSteps; step += 1) {
      stepsExecuted = step
      const obsId = `obs_${step}`
      const obs = await buildDomObservation(page, {
        obsId,
        theme: state.theme,
        locale: state.locale,
        extraSecrets: options.extraSecrets,
      })

      // P1-1: Capture raw PNG into private scratch dir, promote ONLY verified non-sensitive PNGs to public outputDir
      let publicScreenshotPath: string | null = null
      let pngBuffer: Buffer | null = null
      if (!obs.sensitiveScreen) {
        pngBuffer = await page.screenshot({ type: 'png', fullPage: false })
        const rawPath = join(privateRawDir, `${obsId}.png`)
        await writeFile(rawPath, pngBuffer)
        publicScreenshotPath = join(publicScreenshotsDir, `${obsId}.png`)
        await copyFile(rawPath, publicScreenshotPath)
        if (curatedScreenshots.length < 4) {
          curatedScreenshots.push({ label: `${obsId} (${state.viewport}/${state.theme})`, path: publicScreenshotPath })
        }
      }

      // P2-6: Only verify layout/table invariants when DOM geometry is settled & visible multi-column table exists
      const qualifyingTables = obs.geometry.tables.filter((t) => t.visible && t.headerCellCount >= 2)
      if (qualifyingTables.length > 0) {
        const tableKey: CoverageKey = {
          feature: 'wide-markdown-table',
          viewport: state.viewport,
          theme: state.theme,
          locale: state.locale,
        }
        if (!obs.geometry.settled) {
          coverage.recordAttempt(tableKey)
        } else {
          const evidence = verifyWideMarkdownTableEvidence(obs.geometry, publicScreenshotPath ? [publicScreenshotPath] : [])
          coverage.recordMachineEvidence(tableKey, evidence)
          if (!evidence.passed) {
            addFindingOnce(`det:table:${state.viewport}:${state.theme}`, {
              id: `det-table-${step}`,
              title: 'Wide Markdown table overflow or clipped header detected',
              severity: 'P1',
              confidence: 'confirmed',
              origin: 'deterministic_invariant',
              deterministicFailure: true,
              feature: 'wide-markdown-table',
              viewport: state.viewport,
              theme: state.theme,
              locale: state.locale,
              summary: evidence.summary,
              evidenceSummary: evidence.failureReasons.join(', '),
              screenshotPaths: publicScreenshotPath ? [publicScreenshotPath] : [],
              actionTraceSlice: actionHistory.slice(-6),
              geometrySnapshot: obs.geometry,
            })
          }
        }
      } else if (obs.geometry.settled && obs.geometry.docOverflowPx > 1) {
        addFindingOnce(`det:overflow:${state.viewport}:${state.theme}`, {
          id: `det-overflow-${step}`,
          title: `Document horizontal overflow (${obs.geometry.docOverflowPx}px)`,
          severity: 'P1',
          confidence: 'confirmed',
          origin: 'deterministic_invariant',
          deterministicFailure: true,
          viewport: state.viewport,
          theme: state.theme,
          locale: state.locale,
          summary: `Viewport ${state.viewport} has ${obs.geometry.docOverflowPx}px horizontal overflow.`,
          evidenceSummary: `docScrollWidth=${obs.geometry.docScrollWidth}, viewportWidth=${obs.geometry.viewportWidth}`,
          screenshotPaths: publicScreenshotPath ? [publicScreenshotPath] : [],
          actionTraceSlice: actionHistory.slice(-6),
          geometrySnapshot: obs.geometry,
        })
      }

      // P2-5: Only evaluate EN locale chrome coverage when locale switch was actually verified on the app
      if (state.locale === 'en-US' && state.localeVerified && !obs.sensitiveScreen) {
        const enEvidence = verifyEnLocaleChromeEvidence({
          locale: state.locale,
          chromeSamples: obs.elements.filter((el) => el.visible).map((el) => el.name).slice(0, 30),
          pendingWaitVisible: /waiting|pending|loading|running/iu.test(obs.visibleTextSample),
          approvalChromeChecked: /approve|allow|confirm|deny/iu.test(obs.visibleTextSample),
          screenshotPaths: publicScreenshotPath ? [publicScreenshotPath] : [],
        })
        if (enEvidence.passed || enEvidence.failureReasons.some((r) => r.startsWith('cjk_leak_'))) {
          coverage.recordMachineEvidence(
            { feature: 'en-locale-chrome-no-cjk-leak', viewport: state.viewport, theme: state.theme, locale: state.locale },
            enEvidence,
          )
        }
      }

      const userParts: MultimodalContentPart[] = [
        { type: 'text', text: formatDomObservationForPrompt(obs, options.extraSecrets) },
      ]
      if (pngBuffer) {
        userParts.push({
          type: 'image_url',
          image_url: { url: encodePngDataUrl(pngBuffer), detail: 'high' },
        })
      }
      messages.push({ role: 'user', content: userParts })
      compactOldImagesAtBoundary(messages)

      const turn = await options.explorerClient.completeTurn({
        messages,
        tools: EXPLORER_TOOL_SPECS,
      })

      messages.push({
        role: 'assistant',
        content: turn.assistantText,
        ...(turn.reasoningContent !== undefined ? { reasoningContent: turn.reasoningContent } : {}),
        tool_calls: turn.toolCalls.length > 0 ? turn.toolCalls : undefined,
      })

      if (turn.toolCalls.length === 0) break

      let finished = false
      // P1-10: Invalidate observation across same-turn tool calls once UI state mutates
      let observationInvalidated = false

      for (const call of turn.toolCalls) {
        let toolOutput: Record<string, unknown> = { ok: true }
        const isUiMutatingTool = call.name === 'run_action_batch' || call.name === 'run_compound_ws_race'

        if (isUiMutatingTool && observationInvalidated) {
          toolOutput = { aborted: true, reason: 'observation_invalidated' }
        } else if (call.name === 'run_action_batch') {
          const batch = await executeActionBatch(
            page,
            parseActionRequests(call.arguments.actions),
            obs,
            state,
            step,
          )
          actionHistory.push(...batch.records)
          if (batch.executed > 0 || batch.abortedReason) {
            observationInvalidated = true
          }
          toolOutput = {
            requested: batch.requested,
            executed: batch.executed,
            abortedReason: batch.abortedReason ?? null,
          }
        } else if (call.name === 'run_compound_ws_race') {
          const wsRaceKey: CoverageKey = {
            feature: 'ws-hold-act-release-race',
            viewport: state.viewport,
            theme: state.theme,
            locale: state.locale,
          }
          // P1-4: Never fabricate WS race evidence when using noop / non-intercepting channel
          if (!fuzzControl.capabilities.wsInterception) {
            coverage.recordBlocked(wsRaceKey, 'ws_interception_unavailable_noop_channel')
            toolOutput = {
              ok: false,
              blocked: true,
              reason: 'ws_interception_unavailable',
            }
          } else {
            const hold = await fuzzControl.hold({
              direction: call.arguments.direction === 'client-to-server' || call.arguments.direction === 'both'
                ? call.arguments.direction
                : 'server-to-client',
              matchType: typeof call.arguments.matchType === 'string' ? call.arguments.matchType : undefined,
            })
            let actionExecuted = false
            if (typeof call.arguments.triggerElementId === 'string') {
              const batch = await executeActionBatch(
                page,
                [{ kind: 'click', elementId: call.arguments.triggerElementId }],
                obs,
                state,
                step,
              )
              actionHistory.push(...batch.records)
              actionExecuted = batch.executed > 0
              if (batch.executed > 0 || batch.abortedReason) {
                observationInvalidated = true
              }
            }
            await fuzzControl.step()
            const rel = await fuzzControl.release(hold.holdId)
            const raceEvidence = verifyManualWsHoldActReleaseEvidence({
              releasedBy: rel.releasedBy,
              heldMessageCount: rel.releasedCount,
              actionExecutedWhileHeld: actionExecuted,
              postReleaseStateConsistent: state.hardErrors.length === 0,
              hardErrors: state.hardErrors.length,
              screenshotPaths: publicScreenshotPath ? [publicScreenshotPath] : [],
            })
            coverage.recordMachineEvidence(wsRaceKey, raceEvidence)
            toolOutput = {
              holdId: hold.holdId,
              releasedBy: rel.releasedBy,
              releasedCount: rel.releasedCount,
              actionExecuted,
              passed: raceEvidence.passed,
            }
          }
        } else if (call.name === 'pair_test_device') {
          const op = call.arguments.operation === 'revoke_second' ? 'revoke_second' : 'pair_second'
          toolOutput = options.hooks?.pairTestDevice
            ? await options.hooks.pairTestDevice(op)
            : { ok: false, summary: 'pair_test_device hook not configured for this environment' }
        } else if (call.name === 'inject_composio_event') {
          const kind = call.arguments.eventKind === 'ambient_event' || call.arguments.eventKind === 'approval_write'
            ? call.arguments.eventKind
            : 'oauth_complete'
          toolOutput = options.hooks?.injectComposioEvent
            ? await options.hooks.injectComposioEvent(kind)
            : { ok: false, summary: 'inject_composio_event hook not configured for this environment' }
        } else if (call.name === 'report_finding') {
          const title = typeof call.arguments.title === 'string' ? call.arguments.title : 'Visual defect reported'
          const severity: FindingSeverity =
            call.arguments.severity === 'P0' || call.arguments.severity === 'P1'
            || call.arguments.severity === 'P2' || call.arguments.severity === 'P3'
              ? call.arguments.severity
              : 'P2'
          const summary = typeof call.arguments.summary === 'string' ? call.arguments.summary : title
          const trace = await fuzzControl.exportTrace()
          addFindingOnce(`exp:${title}:${step}`, {
            id: `exp-${step}-${findings.length + 1}`,
            title: redactForLlmAndArtifacts(title, options.extraSecrets),
            severity,
            confidence: 'suspected',
            origin: 'explorer_visual',
            deterministicFailure: false,
            feature: typeof call.arguments.feature === 'string' ? (call.arguments.feature as FeatureId) : undefined,
            viewport: state.viewport,
            theme: state.theme,
            locale: state.locale,
            summary: redactForLlmAndArtifacts(summary, options.extraSecrets),
            evidenceSummary: `Reported during ${obsId} at ${obs.url}`,
            screenshotPaths: publicScreenshotPath ? [publicScreenshotPath] : [],
            actionTraceSlice: actionHistory.slice(-6),
            geometrySnapshot: obs.geometry,
            wsTimelineSlice: trace.events.slice(-10),
          })
          toolOutput = { recorded: true }
        } else if (call.name === 'finish_exploration') {
          finished = true
          toolOutput = { finished: true }
        }

        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          name: call.name,
          content: redactForLlmAndArtifacts(JSON.stringify(toolOutput), options.extraSecrets),
        })
      }

      if (finished) break
    }

    if (state.hardErrors.length > 0) {
      addFindingOnce('det:hard-errors', {
        id: 'det-hard-errors',
        title: `Uncaught runtime errors (${state.hardErrors.length})`,
        severity: 'P0',
        confidence: 'confirmed',
        origin: 'deterministic_invariant',
        deterministicFailure: true,
        viewport: state.viewport,
        theme: state.theme,
        locale: state.locale,
        summary: state.hardErrors.slice(0, 5).join(' | '),
        evidenceSummary: `hardErrors=${state.hardErrors.length}`,
        screenshotPaths: curatedScreenshots.slice(-1).map((item) => item.path),
        actionTraceSlice: actionHistory.slice(-6),
      })
    }

    await context.close()
  } finally {
    await browser.close()
    await rm(privateRawDir, { recursive: true, force: true }).catch(() => undefined)
    await options.onTeardown?.()
    teardownDone = true
  }

  const judgeResult = await runIndependentVisualJudge({
    client: options.judgeClient ?? options.explorerClient,
    teardownCompleted: teardownDone,
    findings,
    curatedScreenshots,
    extraSecrets: options.extraSecrets,
  })

  const verdictSummary = coverage.evaluateRunVerdict({
    failOnSeverity: options.failOnSeverity ?? 'P1',
    findings: judgeResult.finalizedFindings,
    hardErrors: state.hardErrors.length,
  })

  const artifacts = await generateSanitizedArtifacts({
    outputDir: options.outputDir,
    runMeta: {
      runId,
      model: options.explorerClient.model,
      targetEnv: options.targetEnv ?? 'fake-agy',
      startedAt,
      finishedAt: new Date().toISOString(),
      stepsExecuted,
      hardErrors: state.hardErrors.length,
    },
    verdictSummary,
    coverage: coverage.listEntries(),
    findings: judgeResult.finalizedFindings,
    verdicts: judgeResult.verdicts,
    extraSecrets: options.extraSecrets,
  })

  return {
    runId,
    verdictSummary,
    findings: judgeResult.finalizedFindings,
    verdicts: judgeResult.verdicts,
    stepsExecuted,
    hardErrors: state.hardErrors.length,
    reportPath: artifacts.reportPath,
    findingsJsonPath: artifacts.findingsJsonPath,
    reportMarkdown: artifacts.reportMarkdown,
  }
}

export function resolveCliExitCode(verdict: RunVerdictSummary['verdict'], allowIncomplete: boolean): number {
  if (verdict === 'FAIL') return 1
  if (verdict === 'INCOMPLETE' && !allowIncomplete) return 2
  return 0
}

async function main(): Promise<void> {
  const parsed = parseArgs({
    options: {
      'target-env': { type: 'string', default: 'fake-agy' },
      'dist-dir': { type: 'string' },
      'static-fixture-dir': { type: 'string' },
      'target-url': { type: 'string' },
      'output-dir': { type: 'string', default: 'live-fuzz-artifacts' },
      model: { type: 'string' },
      steps: { type: 'string', default: '12' },
      'fail-on-severity': { type: 'string', default: 'P1' },
      'scripted-mock': { type: 'boolean', default: false },
      'allow-incomplete': { type: 'boolean', default: false },
    },
  })

  const targetEnv = parsed.values['target-env'] === 'external' ? 'external' : 'fake-agy'
  const model = parsed.values.model || process.env.FUZZ_LLM_MODEL || 'glm-5.3-flash'
  if (!isAllowedMultimodalModel(model)) throw new Error(`Disallowed model: ${model}`)

  const failOnSeverity: FindingSeverity =
    parsed.values['fail-on-severity'] === 'P0' || parsed.values['fail-on-severity'] === 'P2'
      ? parsed.values['fail-on-severity']
      : 'P1'
  const steps = Math.max(1, Math.min(80, Number.parseInt(parsed.values.steps, 10) || 12))

  let targetUrl = parsed.values['target-url'] ?? ''
  let allowedOrigins: readonly string[] | undefined
  let hooks: ExplorerControllerHooks | undefined
  let fuzzControl: FuzzControlChannel | undefined
  let envSecrets: readonly string[] = []
  let teardownTarget: (() => Promise<void>) | undefined

  if (!targetUrl && parsed.values['static-fixture-dir']) {
    const staticServer = await startSafeStaticDistServer(parsed.values['static-fixture-dir'])
    targetUrl = staticServer.url
    teardownTarget = staticServer.close
  } else if (!targetUrl && parsed.values['dist-dir']) {
    if (targetEnv === 'fake-agy') {
      const fakeEnv = await startFakeAgyFuzzEnvironment({ distDir: parsed.values['dist-dir'] })
      targetUrl = fakeEnv.targetUrl
      allowedOrigins = fakeEnv.allowedOrigins
      hooks = fakeEnv.hooks
      fuzzControl = fakeEnv.fuzzControl
      envSecrets = fakeEnv.extraSecrets
      teardownTarget = fakeEnv.close
    } else {
      const staticServer = await startSafeStaticDistServer(parsed.values['dist-dir'])
      targetUrl = staticServer.url
      teardownTarget = staticServer.close
    }
  }
  if (!targetUrl) throw new Error('Provide --dist-dir=<path>, --static-fixture-dir=<path>, or --target-url=<url>')

  const client: MultimodalLlmClient = parsed.values['scripted-mock']
    ? {
        model: `scripted-mock:${model}`,
        baseUrl: 'http://127.0.0.1',
        async completeTurn(req) {
          if (req.expectJsonObject) {
            return { assistantText: '{"verdicts":[],"new_findings":[]}', toolCalls: [], finishReason: 'stop', rawMode: 'text' }
          }
          return {
            assistantText: 'Scripted mock completing pass.',
            toolCalls: [{ id: 'mock_finish', name: 'finish_exploration', arguments: { summary: 'done' } }],
            finishReason: 'tool_calls',
            rawMode: 'tool_calls',
          }
        },
      }
    : createOpenAiCompatibleVisionClient({
        baseUrl: process.env.FUZZ_LLM_BASE_URL ?? '',
        apiKey: process.env.FUZZ_LLM_API_KEY ?? '',
        model,
      })

  const extraSecrets = [
    ...envSecrets,
    ...(process.env.FUZZ_LLM_API_KEY ? [process.env.FUZZ_LLM_API_KEY] : []),
  ]

  const result = await runMultimodalExplorer({
    targetUrl,
    allowedOrigins,
    outputDir: parsed.values['output-dir'],
    explorerClient: client,
    fuzzControl,
    hooks,
    maxSteps: steps,
    failOnSeverity,
    targetEnv,
    extraSecrets,
    onTeardown: teardownTarget,
  })

  console.log(`Multimodal fuzz verdict: ${result.verdictSummary.verdict} (${result.reportPath})`)
  const code = resolveCliExitCode(result.verdictSummary.verdict, parsed.values['allow-incomplete'])
  if (code !== 0) {
    process.exitCode = code
  }
}

if (import.meta.main) {
  await main()
}
