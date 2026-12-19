import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  appOauthResultSchema, decodePairingBundle, pairingCreateResponseSchema, pairingRedeemResponseSchema,
} from '@hachimi/protocol'
import { isSupportedFuzzToolkit, provisionTempVaultKeys, startComposioFuzzMock, withAmbientActiveHours } from './composio-fuzz-mock.ts'
import type { ComposioFuzzMock } from './composio-fuzz-mock.ts'
import { createBrowserProbeCollector, FUZZ_PROBE_SCRIPT, injectProbeIntoHtml, MAX_PROBE_PAYLOAD_BYTES, mergeHardErrors, readBoundedRequestBody } from './fuzz-browser-probe.ts'
import type { BrowserProbeAction, ViewportBucket } from './fuzz-browser-probe.ts'
import { startFuzzProxy } from './fuzz-proxy.ts'
import type { FuzzProxyHandle } from './fuzz-proxy.ts'
import { MAX_STATIC_DIST_BYTES, MAX_STATIC_DIST_FILES, STATIC_DIST_ALLOWED_EXTENSIONS, validateStaticDistDir } from './fuzz-proxy-transport.ts'
export { MAX_STATIC_DIST_BYTES, MAX_STATIC_DIST_FILES, STATIC_DIST_ALLOWED_EXTENSIONS, validateStaticDistDir }
import { redactSensitiveObject, redactSensitiveText, writeTraceArtifact } from './fuzz-trace.ts'
import type { FuzzDirection, FuzzHardError, FuzzHoldOutcome, FuzzTraceAction } from './fuzz-trace.ts'
import { createIsolation, startIsolatedServer } from './isolated-process.ts'
import { allocateFreePort, buildFuzzScenario, issueOpsPairing, writeScenarioAtomically } from './ui-fuzz-sandbox.ts'
import type { FuzzScenarioProfile } from './ui-fuzz-sandbox.ts'
import { startRfbScreen } from '../tests/support/rfb-screen.ts'

const SCENARIO_PROFILES: readonly FuzzScenarioProfile[] = [
  'normal', 'approval', 'slow-gate', 'report', 'subtask', 'rich-reply', 'rich-subtask', 'composio-write',
]

export type FuzzBridgeOptions = {
  mode: 'fake-agy' | 'external'
  runId?: string
  distDir?: string
  targetUrl?: string
  port?: number
  evidenceOut?: string
  opsUrl?: string
  opsToken?: string
  composioControlUrl?: string
  composioControlToken?: string
  ownerPairingBundle?: string
}

export type FuzzPreflightResult = {
  ok: boolean
  blockingReasons: string[]
  gatewayHealthy: boolean
  desktopEnabled: boolean | null
  composioMockHealthy: boolean | null
}

export type FuzzTimelineEntry = {
  atMs: number
  source: 'browser' | 'mcp'
  viewport?: string
  action: string
  detail: string
}

export type FuzzEvidenceSummary = {
  runId: string
  hardErrors: FuzzHardError[]
  wsGenerations: Record<string, number>
  recentHoldOutcomes: FuzzHoldOutcome[]
  streamSummary: { totalFrames: number; heldFrames: number; droppedFrames: number; framesByType: Record<string, number> }
  exercisedTools: string[]
  desktopEnabled: boolean | null
  probeReady: boolean
  telemetryHealthy: boolean
  rejectedRequests: number
  droppedEvents: number
  failedBatches: number
  effectiveRaceCount: number
  browserActionCount: number
  visitedViewports: ViewportBucket[]
  coverageNudge: string
  preflight: FuzzPreflightResult | null
  timeline: FuzzTimelineEntry[]
}

export type McpToolSpec = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export type HachimiFuzzBridge = {
  proxyUrl: string
  tools: McpToolSpec[]
  callTool: (name: string, rawArgs: unknown) => Promise<{ result: Record<string, unknown>; isError?: boolean }>
  runPreflight: () => Promise<FuzzPreflightResult>
  collectEvidence: () => Promise<FuzzEvidenceSummary>
  close: () => Promise<void>
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function optString(rec: Record<string, unknown>, key: string): string | undefined {
  const value = rec[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new Error(`Expected string for "${key}"`)
  return value
}

function optNumber(rec: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const value = rec[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`Expected number in [${min}, ${max}] for "${key}"`)
  }
  return Math.trunc(value)
}

function isLoopbackAddr(addr: string | undefined): boolean {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

function buildExternalWorldEvent(tk: string, subject: string, sender: string, snippet: string): { path: string; body: Record<string, unknown> } {
  const ts = Date.now()
  const isoNow = new Date(ts).toISOString()
  const nonce = randomBytes(3).toString('hex')
  const builders: Record<string, { path: string; body: Record<string, unknown> }> = {
    gmail: { path: '/__mock/world/email', body: { id: `msg_fuzz_${ts}_${nonce}`, threadId: `thr_fuzz_${ts}_${nonce}`, labelIds: ['INBOX', 'UNREAD'], sender, to: 'me@example.test', subject, snippet, bodyText: snippet, timestampMs: ts } },
    github: { path: '/__mock/world/github-issue', body: { id: 7000 + (ts % 100_000), number: 200 + (ts % 10_000), repoFullName: 'moka/hachimi-demo', repoPrivate: false, title: subject, body: snippet, state: 'open', labels: ['external-trigger'], updated_at: isoNow } },
    googlecalendar: { path: '/__mock/world/calendar-event', body: { id: `evt_fuzz_${ts}_${nonce}`, summary: subject, description: snippet, startIso: new Date(ts + 15 * 60_000).toISOString(), endIso: new Date(ts + 45 * 60_000).toISOString(), updatedIso: isoNow, status: 'confirmed' } },
    slack: { path: '/__mock/world/slack-message', body: { channelId: 'C01HACHIMI', ts: `${Math.floor(ts / 1000)}.000001`, user: 'U02ALICE', username: sender, text: snippet, type: 'message' } },
    googledrive: { path: '/__mock/world/drive-file', body: { id: `doc_fuzz_${ts}_${nonce}`, name: subject, mimeType: 'text/markdown', description: snippet, modifiedTime: isoNow, trashed: false, lastModifyingUser: { me: false, displayName: sender }, content: snippet } },
    notion: { path: '/__mock/world/notion-page', body: { id: `page_fuzz_${ts}_${nonce}`, object: 'page', title: subject, lastEditedIso: isoNow, archived: false, inTrash: false, blocks: [{ id: `blk_${nonce}`, text: snippet }] } },
    linear: { path: '/__mock/world/linear-issue', body: { id: `lin_fuzz_${ts}_${nonce}`, identifier: `HCH-${200 + (ts % 10_000)}`, title: subject, description: snippet, state: 'Triage', priority: 2, updatedAtIso: isoNow } },
    outlook: { path: '/__mock/world/outlook-message', body: { id: `out_fuzz_${ts}_${nonce}`, conversationId: `conv_fuzz_${ts}_${nonce}`, folder: 'inbox', fromAddress: sender, to: 'me@example.test', subject, bodyPreview: snippet, bodyText: snippet, receivedAtMs: ts, lastModifiedAtMs: ts } },
    confluence: { path: '/__mock/world/confluence-page', body: { id: `conf_fuzz_${ts}_${nonce}`, title: subject, status: 'current', spaceId: 'ENG', updatedAtIso: isoNow, bodyHtml: `<p>${snippet}</p>` } },
    todoist: { path: '/__mock/world/todoist-task', body: { id: `td_fuzz_${ts}_${nonce}`, content: subject, description: snippet, isCompleted: false, isDeleted: false, addedAtIso: isoNow, updatedAtIso: isoNow } },
  }
  const entry = builders[tk]
  if (!entry) throw new Error(`Unsupported external ambient_event toolkit: ${tk}`)
  return entry
}

function buildCompactTimeline(browserActions: readonly BrowserProbeAction[], mcpActions: readonly FuzzTraceAction[]): FuzzTimelineEntry[] {
  const fromBrowser: FuzzTimelineEntry[] = browserActions.map((entry) => {
    const vp = entry.viewport ? `${entry.viewport.width}x${entry.viewport.height}` : undefined
    const targetParts = [
      entry.target?.tag ?? '',
      entry.target?.role ? `[role=${entry.target.role}]` : '',
      entry.target?.ariaLabel ? ` "${entry.target.ariaLabel}"` : '',
      entry.target?.text ? ` "${entry.target.text}"` : '',
      entry.key ? ` key=${entry.key}` : '',
    ].filter(Boolean).join('')
    const detail = [entry.url ?? '', targetParts].filter(Boolean).join(' ').trim() || '-'
    return { atMs: entry.atMs, source: 'browser', ...(vp ? { viewport: vp } : {}), action: entry.action, detail }
  })
  const fromMcp: FuzzTimelineEntry[] = mcpActions.map((entry) => ({
    atMs: entry.atMs,
    source: 'mcp',
    action: entry.kind,
    detail: entry.detail ? JSON.stringify(entry.detail) : '-',
  }))
  return [...fromBrowser, ...fromMcp].sort((a, b) => a.atMs - b.atMs).slice(-250)
}

const BOOTSTRAP_HTML = [
  '<!doctype html><html><head><meta charset="utf-8"><title>Hachimi Fuzz Bootstrap</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"></head><body><script>',
  '(async()=>{const r=await fetch("/__fuzz/bootstrap-redeem",{method:"POST"});if(!r.ok){document.body.textContent="Bootstrap failed: "+r.status;return;}',
  'const p=await r.json();localStorage.setItem("hachimi.data-consent.v1","accepted");localStorage.setItem("hachimi.remote-profile",JSON.stringify(p));location.replace("/");})();',
  '</script></body></html>',
].join('')

const TOOL_SPECS: McpToolSpec[] = [
  { name: 'fuzz_target_info', description: 'Return target URL, safe bootstrap URL, mode, capabilities, and preflight status (no secrets).', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'fuzz_scenario', description: 'Switch fake-agy scenario profile (normal|approval|slow-gate|report|subtask|rich-reply|rich-subtask|composio-write) and optionally release active gate.', inputSchema: { type: 'object', properties: { scenario: { type: 'string', enum: [...SCENARIO_PROFILES] }, releaseGate: { type: 'boolean' } }, required: ['scenario'], additionalProperties: false } },
  { name: 'ws_hold', description: 'Hold matching WebSocket frames in FuzzProxy for deterministic mid-stream race testing.', inputSchema: { type: 'object', properties: { direction: { type: 'string', enum: ['server->client', 'client->server'] }, type: { type: 'string' }, matchText: { type: 'string' }, timeoutMs: { type: 'number' }, reachTimeoutMs: { type: 'number' } }, additionalProperties: false } },
  { name: 'ws_release', description: 'Release one holdId or all active holds in FuzzProxy and return exact hold outcomes.', inputSchema: { type: 'object', properties: { holdId: { type: 'string' } }, additionalProperties: false } },
  { name: 'ws_disconnect', description: 'Force an expected WebSocket disconnect on FuzzProxy to test reconnect recovery.', inputSchema: { type: 'object', properties: { reason: { type: 'string' }, code: { type: 'number' }, path: { type: 'string' } }, additionalProperties: false } },
  { name: 'ws_block_reconnect', description: 'Block or allow WebSocket reconnect attempts (HTTP 503 on /api/ws-ticket and /ws).', inputSchema: { type: 'object', properties: { enabled: { type: 'boolean' } }, required: ['enabled'], additionalProperties: false } },
  { name: 'ws_status', description: 'Inspect redacted FuzzProxy active connections, holds, frame counts, WS generations, coverage, and hardErrors.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'composio_event', description: 'Drive external-world Composio mock actions: oauth_complete (completes pending OAuth initiated in UI) or ambient_event (injects third-party external event).', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['oauth_complete', 'ambient_event'] }, toolkit: { type: 'string' }, subject: { type: 'string' }, from: { type: 'string' }, snippet: { type: 'string' } }, required: ['action'], additionalProperties: false } },
  { name: 'pair_secondary_device', description: 'Simulate out-of-band phone pairing via ops and return device summary (revoke in Settings -> Devices UI; never exposes raw tokens).', inputSchema: { type: 'object', properties: { label: { type: 'string' }, role: { type: 'string', enum: ['device', 'owner'] } }, additionalProperties: false } },
  { name: 'collect_evidence', description: 'Export redacted FuzzProxy trace artifact and return ground-truth telemetry summary.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
]

export async function createHachimiFuzzBridge(options: FuzzBridgeOptions): Promise<HachimiFuzzBridge> {
  const runId = options.runId ?? randomBytes(8).toString('hex')
  let validatedDistDir: string | undefined
  if (options.distDir) {
    validatedDistDir = (await validateStaticDistDir(options.distDir)).distDir
  } else if (options.mode === 'fake-agy') {
    const defaultDist = fileURLToPath(new URL('../../../apps/web/dist', import.meta.url))
    validatedDistDir = (await validateStaticDistDir(defaultDist)).distDir
  }

  const runtimeSecrets = new Set<string>()
  const addSecret = (secret: string | undefined | null) => {
    if (secret && secret.length >= 8) runtimeSecrets.add(secret)
  }
  const scrubString = (text: string): string => {
    let out = text
    for (const secret of runtimeSecrets) {
      if (out.includes(secret)) out = out.replaceAll(secret, '[REDACTED]')
    }
    return redactSensitiveText(out)
  }
  const scrubObjectLeaves = (value: unknown, seen: WeakSet<object>, depth: number): unknown => {
    if (depth > 20) return '[TRUNCATED]'
    if (typeof value === 'string') return scrubString(value)
    if (value === null || typeof value !== 'object') return value
    if (seen.has(value)) return '[CIRCULAR]'
    seen.add(value)
    if (Array.isArray(value)) return value.map((item) => scrubObjectLeaves(item, seen, depth + 1))
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = scrubObjectLeaves(v, seen, depth + 1)
    }
    return out
  }
  const scrub = <T>(value: T): T => {
    const first = redactSensitiveObject(value)
    if (runtimeSecrets.size === 0) return first
    return scrubObjectLeaves(first, new WeakSet<object>(), 0) as T
  }

  let isolation: Awaited<ReturnType<typeof createIsolation>> | null = null
  let gateway: Awaited<ReturnType<typeof startIsolatedServer>> | null = null
  let composioMock: ComposioFuzzMock | null = null
  let rfbScreen: Awaited<ReturnType<typeof startRfbScreen>> | null = null
  let fuzzProxy: FuzzProxyHandle | null = null
  let scenarioPath: string | null = null
  let gateDir: string | null = null
  let lastGateName: string | null = null
  let currentScenario: FuzzScenarioProfile | null = null
  let gatewayUrl = ''
  let ownerAuthToken = ''
  let opsUrl: string | null = options.opsUrl ?? null
  let opsToken: string | null = options.opsToken ?? null
  let composioControlUrl: string | null = options.composioControlUrl ?? null
  let composioControlToken: string | null = options.composioControlToken ?? null
  let pendingOwnerPairing: string | null = options.ownerPairingBundle ?? null
  let bootstrapped = false
  let bootstrapInFlight = false
  let reconnectBlocked = false
  let desktopEnabled: boolean | null = options.mode === 'fake-agy' ? true : null
  let lastPreflight: FuzzPreflightResult | null = null

  const probe = createBrowserProbeCollector({ secretScrubber: scrubString })
  const inFlightProbePosts = new Set<Promise<void>>()
  addSecret(probe.token)
  addSecret(opsToken)
  addSecret(composioControlToken)
  addSecret(pendingOwnerPairing)

  async function refreshCapabilities(): Promise<boolean> {
    if (options.mode !== 'external') {
      desktopEnabled = Boolean(rfbScreen)
      return true
    }
    try {
      const headers: Record<string, string> = {}
      if (ownerAuthToken) headers.Authorization = `Bearer ${ownerAuthToken}`
      const res = await fetch(`${gatewayUrl}/api/capabilities`, { headers, signal: AbortSignal.timeout(3000) })
      if (!res.ok) return false
      const parsed = asRecord(await res.json())
      if (typeof parsed.desktopEnabled === 'boolean') desktopEnabled = parsed.desktopEnabled
      return true
    } catch {
      return false
    }
  }

  const exercisedTools = new Set<string>()
  let effectiveRaceCount = 0
  const actions: FuzzTraceAction[] = []
  let actionSeq = 1
  const recordAction = (kind: FuzzTraceAction['kind'], detail?: Record<string, unknown>) => {
    actions.push({ seq: actionSeq++, atMs: Date.now(), kind, scenario: currentScenario ?? undefined, detail })
  }

  async function redeemPairingServerSide(pairingBundle: string, deviceName: string) {
    addSecret(pairingBundle)
    const { code, label: bundleLabel } = decodePairingBundle(pairingBundle)
    addSecret(code)
    const res = await fetch(`${gatewayUrl}/api/pairing/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, deviceName }),
      signal: AbortSignal.timeout(5000),
    })
    if (!res.ok) throw new Error(`Pairing redemption failed (${res.status})`)
    const redeemed = pairingRedeemResponseSchema.parse(await res.json())
    addSecret(redeemed.bearerToken)
    return { ...redeemed, label: bundleLabel || deviceName }
  }

  async function createPairingViaOps(label: string, role: 'owner' | 'device', proxyOrigin: string): Promise<string> {
    if (!opsUrl || !opsToken) throw new Error('ops_pairing_not_configured')
    const parsed = new URL(opsUrl)
    if (options.mode === 'fake-agy' && parsed.hostname === '127.0.0.1') {
      const created = await issueOpsPairing(Number(parsed.port), opsToken, proxyOrigin, label, role)
      addSecret(created.pairing)
      return created.pairing
    }
    const res = await fetch(`${opsUrl.replace(/\/+$/u, '')}/api/pairing/create`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${opsToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label, role, url: proxyOrigin }),
      signal: AbortSignal.timeout(5000),
    })
    if (res.status !== 201) throw new Error(`External ops pairing failed (${res.status})`)
    const created = pairingCreateResponseSchema.parse(await res.json())
    addSecret(created.pairing)
    return created.pairing
  }

  async function handleCustomHttp(incoming: IncomingMessage, response: ServerResponse, pathname: string): Promise<boolean> {
    if (!isLoopbackAddr(incoming.socket.remoteAddress)) {
      response.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'loopback_only' }))
      return true
    }
    if (!fuzzProxy) {
      response.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'proxy_not_ready' }))
      return true
    }
    const expectedHost = new URL(fuzzProxy.url).host
    const hostHeader = incoming.headers.host
    if (!hostHeader || hostHeader !== expectedHost) {
      response.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'host_mismatch' }))
      return true
    }
    const originHeader = incoming.headers.origin
    if (originHeader !== undefined && originHeader !== fuzzProxy.url) {
      response.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'origin_not_allowed' }))
      return true
    }
    if (incoming.headers['sec-fetch-site'] === 'cross-site') {
      response.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'cross_site_rejected' }))
      return true
    }
    if (pathname === '/__fuzz/probe.js' && incoming.method === 'GET') {
      const tokenParam = new URL(incoming.url ?? '/', fuzzProxy.url).searchParams.get('t')
      if (!probe.validateToken(tokenParam)) {
        response.writeHead(403, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: 'invalid_probe_token' }))
        return true
      }
      response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' }).end(FUZZ_PROBE_SCRIPT)
      return true
    }
    if (pathname === '/__fuzz/events' && incoming.method === 'POST') {
      const tokenParam = new URL(incoming.url ?? '/', fuzzProxy.url).searchParams.get('t')
      if (!probe.validateToken(tokenParam)) {
        response.writeHead(403, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: 'invalid_probe_token' }))
        return true
      }
      const task = (async () => {
        const bodyRes = await readBoundedRequestBody(incoming, MAX_PROBE_PAYLOAD_BYTES)
        if (!bodyRes.ok) {
          probe.recordRejectedRequest()
          response.writeHead(bodyRes.status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: bodyRes.error }))
          return
        }
        const ingested = probe.ingestPayload(bodyRes.body)
        if (!ingested.ok) {
          response.writeHead(ingested.status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: ingested.error }))
          return
        }
        response.writeHead(204, { 'cache-control': 'no-store' }).end()
      })()
      inFlightProbePosts.add(task)
      try {
        await task
      } finally {
        inFlightProbePosts.delete(task)
      }
      return true
    }
    if (pathname === '/__fuzz/bootstrap' && incoming.method === 'GET') {
      if (bootstrapped || bootstrapInFlight) {
        response.writeHead(410, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: 'bootstrap_already_used' }))
        return true
      }
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(BOOTSTRAP_HTML)
      return true
    }
    if (pathname === '/__fuzz/bootstrap-redeem' && incoming.method === 'POST') {
      if (bootstrapped) {
        response.writeHead(410, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: 'bootstrap_already_used' }))
        return true
      }
      if (bootstrapInFlight) {
        response.writeHead(409, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: 'bootstrap_in_progress' }))
        return true
      }
      bootstrapInFlight = true
      try {
        let bundle: string | null = pendingOwnerPairing
        if (!bundle && opsUrl && opsToken) {
          bundle = await createPairingViaOps('Live Fuzz Owner', 'owner', fuzzProxy.url)
        }
        if (!bundle) {
          response.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'bootstrap_unavailable' }))
          return true
        }
        const redeemed = await redeemPairingServerSide(bundle, 'Live Fuzz Owner')
        bootstrapped = true
        pendingOwnerPairing = null
        if (!ownerAuthToken) ownerAuthToken = redeemed.bearerToken
        await refreshCapabilities()
        if (lastPreflight) lastPreflight = { ...lastPreflight, desktopEnabled }
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({
          origin: fuzzProxy.url,
          deviceId: redeemed.deviceId,
          bearer: redeemed.bearerToken,
          label: redeemed.label,
          role: redeemed.role,
        }))
        return true
      } finally {
        bootstrapInFlight = false
      }
    }
    return false
  }

  try {
    if (options.mode === 'fake-agy') {
      isolation = await createIsolation()
      scenarioPath = join(isolation.root, 'scenario.json')
      gateDir = isolation.gateDir
      const dumpPath = join(isolation.root, 'fake-agy-dump.json')
      const initial = buildFuzzScenario('normal')
      currentScenario = 'normal'
      lastGateName = initial.gateName
      await writeScenarioAtomically(scenarioPath, initial.scenario)

      const vaultKeysPath = await provisionTempVaultKeys(isolation.root)
      composioMock = await startComposioFuzzMock()
      composioControlUrl = composioMock.controlUrl
      composioControlToken = composioMock.controlToken
      addSecret(composioControlToken)

      rfbScreen = await startRfbScreen()
      desktopEnabled = true

      const proxyPort = options.port ?? await allocateFreePort()
      const opsPort = await allocateFreePort()
      const proxyOrigin = `http://127.0.0.1:${proxyPort}`
      opsUrl = `http://127.0.0.1:${opsPort}`
      opsToken = randomBytes(24).toString('base64url')
      addSecret(opsToken)

      gateway = await startIsolatedServer(withAmbientActiveHours(isolation), 'http://127.0.0.1:9000', {
        routerEnabled: true,
        workerSlots: 2,
        localMode: true,
        composioBrokerUrl: composioMock.brokerUrl,
        vaultKeysPath,
        vncPort: rfbScreen.port,
        ops: { port: opsPort, token: opsToken, publicOrigin: proxyOrigin },
        fakeAgy: { scenarioPath, dumpPath, gateDir: isolation.gateDir },
      })
      gatewayUrl = gateway.url
      ownerAuthToken = gateway.authToken
      addSecret(ownerAuthToken)

      fuzzProxy = await startFuzzProxy({
        targetUrl: gatewayUrl,
        distDir: validatedDistDir,
        port: proxyPort,
        transformHtml: (html) => injectProbeIntoHtml(html, probe.token),
        onCustomHttp: handleCustomHttp,
      })
    } else {
      if (!options.targetUrl) throw new Error('External mode requires targetUrl')
      gatewayUrl = options.targetUrl.replace(/\/+$/u, '')
      fuzzProxy = await startFuzzProxy({
        targetUrl: gatewayUrl,
        distDir: validatedDistDir,
        port: options.port,
        transformHtml: (html) => injectProbeIntoHtml(html, probe.token),
        onCustomHttp: handleCustomHttp,
      })
      await refreshCapabilities()
    }
  } catch (error) {
    await fuzzProxy?.close().catch(() => undefined)
    await gateway?.stop('SIGTERM', 2000).catch(() => undefined)
    await composioMock?.close().catch(() => undefined)
    await rfbScreen?.close().catch(() => undefined)
    await isolation?.cleanup().catch(() => undefined)
    throw error
  }

  const activeProxy = fuzzProxy

  async function mockControlJson<T>(path: string, method: 'GET' | 'POST', body?: unknown): Promise<T> {
    if (!composioControlUrl || !composioControlToken) throw new Error('composio_not_configured')
    const res = await fetch(`${composioControlUrl.replace(/\/+$/u, '')}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${composioControlToken}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) throw new Error(`Composio mock ${method} ${path} failed (${res.status})`)
    return (await res.json()) as T
  }

  async function submitOauthCallbackToGateway(callbackUrl: string): Promise<void> {
    if (!ownerAuthToken) throw new Error('owner_session_not_bootstrapped')
    const res = await fetch(`${gatewayUrl}/api/apps/oauth/complete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerAuthToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ callbackUrl }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) throw new Error(`Gateway POST /api/apps/oauth/complete failed (${res.status})`)
    appOauthResultSchema.parse(await res.json())
  }

  async function handleComposioEvent(action: string, toolkit: string | undefined, args: Record<string, unknown>) {
    if (action === 'oauth_complete') {
      if (!composioControlUrl || !composioControlToken) return { ok: false, error: 'composio_not_configured' }
      if (!ownerAuthToken) return { ok: false, error: 'owner_session_not_bootstrapped' }
      let pendingIds: string[] = []
      if (options.mode === 'external') {
        const state = await mockControlJson<{ accounts?: Array<{ id: string; status: string; toolkit?: { slug?: string } }> }>('/__mock/state', 'GET')
        pendingIds = (state.accounts ?? [])
          .filter((a) => a.status === 'INITIATED' && (!toolkit || a.toolkit?.slug === toolkit))
          .map((a) => a.id)
      } else if (composioMock) {
        pendingIds = Array.from(composioMock.mock.accounts.values())
          .filter((a) => a.status === 'INITIATED' && (!toolkit || a.toolkit.slug === toolkit))
          .map((a) => a.id)
      }
      if (pendingIds.length === 0) {
        return { ok: false, error: 'no_pending_oauth_from_ui: click Connect in Settings -> Apps first', completedCount: 0 }
      }
      let completedCount = 0
      const outcomes: Array<{ accountId: string; ok: boolean; error?: string }> = []
      for (const accountId of pendingIds) {
        try {
          if (options.mode === 'external') {
            const mockDone = await mockControlJson<{ callbackUrl: string }>('/__mock/oauth/complete', 'POST', { accountId, activate: true, status: 'success' })
            await submitOauthCallbackToGateway(mockDone.callbackUrl)
          } else {
            const mockDone = await mockControlJson<{ completed: Array<{ callbackUrl: string }> }>('/oauth/complete', 'POST', { accountId, activate: true, status: 'success' })
            for (const item of mockDone.completed) await submitOauthCallbackToGateway(item.callbackUrl)
          }
          completedCount += 1
          outcomes.push({ accountId, ok: true })
        } catch (err) {
          outcomes.push({ accountId, ok: false, error: scrubString(err instanceof Error ? err.message : String(err)) })
        }
      }
      const failedCount = outcomes.filter((o) => !o.ok).length
      return { ok: failedCount === 0 && completedCount > 0, action: 'oauth_complete', completedCount, failedCount, outcomes }
    }
    if (action === 'ambient_event') {
      if (!composioControlUrl || !composioControlToken) return { ok: false, error: 'composio_not_configured' }
      const tk = toolkit ?? 'gmail'
      const nonce = randomBytes(3).toString('hex')
      const subject = optString(args, 'subject') || `Fuzz external event (${nonce})`
      const sender = optString(args, 'from') || 'oncall@external.example'
      const snippet = optString(args, 'snippet') || 'Synthetic external event from live fuzz bridge.'
      if (options.mode === 'external') {
        const worldEvent = buildExternalWorldEvent(tk, subject, sender, snippet)
        await mockControlJson(worldEvent.path, 'POST', worldEvent.body)
      } else {
        await mockControlJson('/events/emit', 'POST', { toolkit: tk, subject, from: sender, snippet, timestampMs: Date.now() })
      }
      return { ok: true, action: 'ambient_event', injected: true, toolkit: tk }
    }
    throw new Error('Invalid composio_event action')
  }

  async function runPreflight(): Promise<FuzzPreflightResult> {
    const blockingReasons: string[] = []
    let gatewayHealthy = false
    try {
      const res = await fetch(`${gatewayUrl}/health`, { signal: AbortSignal.timeout(5000) })
      gatewayHealthy = res.status === 200
    } catch {
      gatewayHealthy = false
    }
    if (!gatewayHealthy) blockingReasons.push('gateway_unhealthy')
    if (options.mode === 'external' && !validatedDistDir) {
      blockingReasons.push('missing_static_dist_for_probe')
    }
    if (options.mode === 'external') await refreshCapabilities()
    else desktopEnabled = Boolean(rfbScreen)

    let composioMockHealthy: boolean | null = null
    if (composioControlUrl && composioControlToken) {
      const healthPath = options.mode === 'external' ? '/__mock/state' : '/health'
      try {
        const res = await fetch(`${composioControlUrl.replace(/\/+$/u, '')}${healthPath}`, {
          headers: { Authorization: `Bearer ${composioControlToken}` },
          signal: AbortSignal.timeout(5000),
        })
        composioMockHealthy = res.status === 200
      } catch {
        composioMockHealthy = false
      }
      if (!composioMockHealthy) blockingReasons.push('composio_mock_unhealthy')
    }
    const result: FuzzPreflightResult = { ok: blockingReasons.length === 0, blockingReasons, gatewayHealthy, desktopEnabled, composioMockHealthy }
    lastPreflight = result
    return result
  }

  async function collectEvidence(): Promise<FuzzEvidenceSummary> {
    if (probe.snapshot().probeReady) {
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
    if (inFlightProbePosts.size > 0) {
      await Promise.allSettled([...inFlightProbePosts])
    }
    const snap = activeProxy.step()
    const probeSnap = probe.snapshot()
    const mergedErrors = mergeHardErrors(snap.hardErrors, probeSnap.hardErrors)
    const timeline = buildCompactTimeline(probeSnap.browserActions, actions)
    const summary: FuzzEvidenceSummary = scrub({
      runId,
      hardErrors: mergedErrors,
      wsGenerations: snap.wsGenerations,
      recentHoldOutcomes: snap.recentHoldOutcomes,
      streamSummary: snap.streamSummary,
      exercisedTools: [...exercisedTools].sort(),
      desktopEnabled,
      probeReady: probeSnap.probeReady,
      telemetryHealthy: probeSnap.telemetryHealthy,
      rejectedRequests: probeSnap.rejectedRequests,
      droppedEvents: probeSnap.droppedEvents,
      failedBatches: probeSnap.failedBatches,
      effectiveRaceCount,
      browserActionCount: probeSnap.browserActionCount,
      visitedViewports: probeSnap.visitedViewports,
      coverageNudge: probeSnap.coverageNudge,
      preflight: lastPreflight,
      timeline,
    })
    if (options.evidenceOut) {
      const artifact = activeProxy.exportTrace(actions, {
        runId,
        mode: options.mode,
        currentScenario,
        streamSummary: summary.streamSummary,
        exercisedTools: summary.exercisedTools,
        desktopEnabled: summary.desktopEnabled,
        probeReady: summary.probeReady,
        telemetryHealthy: summary.telemetryHealthy,
        rejectedRequests: summary.rejectedRequests,
        droppedEvents: summary.droppedEvents,
        failedBatches: summary.failedBatches,
        effectiveRaceCount: summary.effectiveRaceCount,
        browserActionCount: summary.browserActionCount,
        visitedViewports: summary.visitedViewports,
        coverageNudge: summary.coverageNudge,
        preflight: summary.preflight,
        timeline: summary.timeline,
      }, { scenario: currentScenario ?? undefined, hardErrors: probeSnap.hardErrors })
      artifact.hardErrors = mergeHardErrors(snap.hardErrors, probeSnap.hardErrors)
      await writeTraceArtifact(options.evidenceOut, scrub(artifact))
    }
    return summary
  }

  async function dispatchTool(name: string, args: Record<string, unknown>): Promise<{ result: Record<string, unknown>; isError?: boolean }> {
    try {
      if (name === 'fuzz_target_info') {
        const preflight = await runPreflight()
        const canBootstrap = !bootstrapped && !bootstrapInFlight && Boolean(pendingOwnerPairing || (opsUrl && opsToken))
        return {
          result: scrub({
            targetUrl: `${activeProxy.url}/`,
            bootstrapUrl: canBootstrap ? `${activeProxy.url}/__fuzz/bootstrap` : null,
            mode: options.mode,
            currentScenario,
            desktopEnabled,
            composioReady: Boolean(composioControlUrl && composioControlToken),
            preflight,
          }),
        }
      }
      if (name === 'fuzz_scenario') {
        if (options.mode !== 'fake-agy' || !scenarioPath) {
          return { result: { ok: false, error: 'fuzz_scenario is only supported in fake-agy mode' }, isError: true }
        }
        const scenario = optString(args, 'scenario') as FuzzScenarioProfile | undefined
        if (!scenario || !SCENARIO_PROFILES.includes(scenario)) {
          throw new Error(`Invalid scenario. Allowed: ${SCENARIO_PROFILES.join(', ')}`)
        }
        if (args.releaseGate === true && gateDir && lastGateName) {
          await mkdir(gateDir, { recursive: true })
          await writeFile(join(gateDir, `${lastGateName}.release`), 'release\n')
        }
        const built = buildFuzzScenario(scenario)
        await writeScenarioAtomically(scenarioPath, built.scenario)
        currentScenario = scenario
        lastGateName = built.gateName
        recordAction('custom', { tool: name, scenario })
        return { result: scrub({ ok: true, scenario, gateName: built.gateName }) }
      }
      if (name === 'ws_hold') {
        const direction = optString(args, 'direction') as FuzzDirection | undefined
        if (direction && direction !== 'server->client' && direction !== 'client->server') {
          throw new Error('Invalid direction (expected server->client or client->server)')
        }
        const handle = activeProxy.hold({
          direction,
          type: optString(args, 'type'),
          matchText: optString(args, 'matchText'),
          timeoutMs: optNumber(args, 'timeoutMs', 100, 120_000),
          reachTimeoutMs: optNumber(args, 'reachTimeoutMs', 100, 120_000),
        })
        handle.reached.catch(() => undefined)
        recordAction('proxy_hold', { holdId: handle.id, direction, type: args.type })
        return { result: { ok: true, holdId: handle.id, active: true } }
      }
      if (name === 'ws_release') {
        const holdId = optString(args, 'holdId')
        const outcomes = activeProxy.release(holdId)
        for (const outcome of outcomes) {
          if (outcome.releasedBy === 'manual' && outcome.matchedCount > 0) effectiveRaceCount += 1
        }
        recordAction('proxy_release', { holdId: holdId ?? 'all', releasedCount: outcomes.length })
        return { result: scrub({ ok: true, outcomes }) }
      }
      if (name === 'ws_disconnect') {
        const disconnected = activeProxy.disconnect({
          reason: optString(args, 'reason') ?? 'fuzz-disconnect',
          code: optNumber(args, 'code', 1000, 4999),
          path: optString(args, 'path'),
          expected: true,
        })
        recordAction('proxy_disconnect', { disconnected })
        return { result: { ok: true, disconnected } }
      }
      if (name === 'ws_block_reconnect') {
        if (typeof args.enabled !== 'boolean') throw new Error('Expected boolean for "enabled"')
        const changed = args.enabled !== reconnectBlocked
        reconnectBlocked = args.enabled
        activeProxy.blockReconnect(args.enabled)
        recordAction('proxy_block_reconnect', { enabled: args.enabled, changed })
        return { result: { ok: true, reconnectBlocked: args.enabled, changed } }
      }
      if (name === 'ws_status') {
        if (options.mode === 'external' && await refreshCapabilities() && lastPreflight) {
          lastPreflight = { ...lastPreflight, desktopEnabled }
        }
        const snap = activeProxy.step()
        const probeSnap = probe.snapshot()
        return {
          result: scrub({
            activeConnections: activeProxy.activeConnections(),
            ...snap,
            hardErrors: mergeHardErrors(snap.hardErrors, probeSnap.hardErrors),
            desktopEnabled,
            probeReady: probeSnap.probeReady,
            telemetryHealthy: probeSnap.telemetryHealthy,
            rejectedRequests: probeSnap.rejectedRequests,
            droppedEvents: probeSnap.droppedEvents,
            failedBatches: probeSnap.failedBatches,
            effectiveRaceCount,
            browserActionCount: probeSnap.browserActionCount,
            visitedViewports: probeSnap.visitedViewports,
            coverageNudge: probeSnap.coverageNudge,
          }),
        }
      }
      if (name === 'composio_event') {
        const action = optString(args, 'action')
        if (!action) throw new Error('Expected string for "action"')
        const rawToolkit = optString(args, 'toolkit')?.trim().toLowerCase()
        if (rawToolkit !== undefined && !isSupportedFuzzToolkit(rawToolkit)) {
          throw new Error(`Unsupported Composio toolkit: ${rawToolkit}`)
        }
        const toolkit = rawToolkit !== undefined && isSupportedFuzzToolkit(rawToolkit) ? rawToolkit : undefined
        const result = await handleComposioEvent(action, toolkit, args)
        if (result.ok === false) return { result: scrub(result), isError: true }
        recordAction('custom', { tool: name, action, toolkit: toolkit ?? null })
        return { result: scrub(result) }
      }
      if (name === 'pair_secondary_device') {
        const label = optString(args, 'label') ?? 'Fuzz Secondary Device'
        const role = args.role === 'owner' ? 'owner' : 'device'
        const bundle = await createPairingViaOps(label, role, activeProxy.url)
        const redeemed = await redeemPairingServerSide(bundle, label)
        recordAction('custom', { tool: name, deviceId: redeemed.deviceId, role })
        return { result: scrub({ ok: true, deviceId: redeemed.deviceId, summary: `Paired ${redeemed.label} (${redeemed.role}). Revoke via Settings -> Devices UI.` }) }
      }
      if (name === 'collect_evidence') {
        const summary = await collectEvidence()
        return { result: summary as unknown as Record<string, unknown> }
      }
      return { result: { ok: false, error: `Unknown tool: ${name}` }, isError: true }
    } catch (error) {
      const message = scrubString(error instanceof Error ? error.message : String(error))
      return { result: { ok: false, error: message }, isError: true }
    }
  }

  async function callTool(name: string, rawArgs: unknown): Promise<{ result: Record<string, unknown>; isError?: boolean }> {
    const response = await dispatchTool(name, asRecord(rawArgs))
    if (!response.isError && name !== 'collect_evidence') {
      const noOpRelease = name === 'ws_release' && (!Array.isArray(response.result.outcomes) || !response.result.outcomes.some((o) => typeof o === 'object' && o !== null && Number((o as { matchedCount?: unknown }).matchedCount ?? 0) > 0))
      const noOpDisconnect = name === 'ws_disconnect' && Number(response.result.disconnected ?? 0) === 0
      const noOpBlockReconnect = name === 'ws_block_reconnect' && response.result.changed === false
      if (!noOpRelease && !noOpDisconnect && !noOpBlockReconnect) {
        exercisedTools.add(name)
      }
    }
    return response
  }

  let closedPromise: Promise<void> | null = null
  async function close(): Promise<void> {
    if (closedPromise) return closedPromise
    closedPromise = (async () => {
      let evidenceError: unknown = null
      try {
        await collectEvidence()
      } catch (error) {
        evidenceError = error
        process.stderr.write(`fuzz-agent-mcp: failed to flush evidence: ${scrubString(error instanceof Error ? error.message : String(error))}\n`)
      }
      await activeProxy.close().catch(() => undefined)
      await gateway?.stop('SIGTERM', 3000).catch(() => undefined)
      await composioMock?.close().catch(() => undefined)
      await rfbScreen?.close().catch(() => undefined)
      await isolation?.cleanup().catch(() => undefined)
      if (evidenceError) throw evidenceError
    })()
    return closedPromise
  }

  return { proxyUrl: activeProxy.url, tools: TOOL_SPECS, callTool, runPreflight, collectEvidence, close }
}

export async function serveStdioMcp(
  bridge: HachimiFuzzBridge,
  io: { input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream } = {},
): Promise<void> {
  const input = io.input ?? process.stdin
  const output = io.output ?? process.stdout
  const writeMsg = (payload: Record<string, unknown>) => {
    output.write(JSON.stringify(payload) + '\n')
  }
  const rl = createInterface({ input, crlfDelay: Infinity })
  for await (const line of rl) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let req: Record<string, unknown>
    try {
      req = asRecord(JSON.parse(trimmed))
    } catch {
      writeMsg({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      continue
    }
    const id = 'id' in req ? req.id : undefined
    const method = typeof req.method === 'string' ? req.method : ''
    const params = asRecord(req.params)
    if (id === undefined) continue
    if (method === 'initialize') {
      writeMsg({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'hachimi-fuzz', version: '1.0.0' },
        },
      })
    } else if (method === 'ping') {
      writeMsg({ jsonrpc: '2.0', id, result: {} })
    } else if (method === 'tools/list') {
      writeMsg({ jsonrpc: '2.0', id, result: { tools: bridge.tools } })
    } else if (method === 'tools/call') {
      const toolName = typeof params.name === 'string' ? params.name : ''
      const { result, isError } = await bridge.callTool(toolName, params.arguments)
      writeMsg({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(result) }], ...(isError ? { isError: true } : {}) },
      })
    } else {
      writeMsg({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
    }
  }
}

async function loadSecretsFile(filePath: string | undefined): Promise<{ opsToken?: string; composioControlToken?: string; ownerPairingBundle?: string }> {
  if (!filePath) return {}
  const raw = await readFile(filePath, 'utf8')
  const parsed = asRecord(JSON.parse(raw))
  return {
    opsToken: typeof parsed.opsToken === 'string' ? parsed.opsToken : undefined,
    composioControlToken: typeof parsed.composioControlToken === 'string' ? parsed.composioControlToken : undefined,
    ownerPairingBundle: typeof parsed.ownerPairingBundle === 'string' ? parsed.ownerPairingBundle : undefined,
  }
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      'validate-dist': { type: 'string' },
      mode: { type: 'string', default: 'fake-agy' },
      'run-id': { type: 'string' },
      'dist-dir': { type: 'string' },
      'target-url': { type: 'string' },
      port: { type: 'string' },
      'evidence-out': { type: 'string' },
      'ops-url': { type: 'string' },
      'composio-control-url': { type: 'string' },
      'secrets-file': { type: 'string' },
      'unlink-secrets-file': { type: 'boolean', default: false },
    },
  })

  if (values['validate-dist']) {
    const info = await validateStaticDistDir(values['validate-dist'])
    process.stdout.write(JSON.stringify({ ok: true, ...info }) + '\n')
    return
  }

  const mode = values.mode === 'external' ? 'external' : values.mode === 'fake-agy' ? 'fake-agy' : null
  if (!mode) throw new Error(`Invalid --mode: ${values.mode}`)

  const secrets = await loadSecretsFile(values['secrets-file'])
  if (values['unlink-secrets-file'] && values['secrets-file']) {
    await rm(values['secrets-file'], { force: true }).catch(() => undefined)
  }

  const bridge = await createHachimiFuzzBridge({
    mode,
    runId: values['run-id'],
    distDir: values['dist-dir'],
    targetUrl: values['target-url'],
    port: values.port ? Number(values.port) : undefined,
    evidenceOut: values['evidence-out'],
    opsUrl: values['ops-url'],
    opsToken: secrets.opsToken,
    composioControlUrl: values['composio-control-url'],
    composioControlToken: secrets.composioControlToken,
    ownerPairingBundle: secrets.ownerPairingBundle,
  })

  const onSignal = () => {
    void bridge.close().then(
      () => process.exit(0),
      () => process.exit(1),
    )
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  try {
    await serveStdioMcp(bridge)
  } finally {
    await bridge.close()
  }
}

if (import.meta.main) {
  await main()
}
