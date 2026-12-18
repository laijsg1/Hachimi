import { randomBytes } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  ambientResponseSchema, appOauthResultSchema, appOauthStartSchema, composioAccountSchema, composioAppsSchema,
  decodePairingBundle, deviceListResponseSchema, pairingCreateResponseSchema, pairingRedeemResponseSchema,
} from '@hachimi/protocol'
import { completePendingComposioOAuth, connectComposioAccount, emitComposioEvent, isSupportedFuzzToolkit, provisionTempVaultKeys, startComposioFuzzMock, withAmbientActiveHours } from './composio-fuzz-mock.ts'
import type { ComposioFuzzMock, ComposioFuzzTarget } from './composio-fuzz-mock.ts'
import { startFuzzProxy } from './fuzz-proxy.ts'
import type { FuzzProxyHandle } from './fuzz-proxy.ts'
import { redactSensitiveObject, redactSensitiveText, writeTraceArtifact } from './fuzz-trace.ts'
import type { FuzzDirection, FuzzHardError, FuzzHoldOutcome, FuzzTraceAction } from './fuzz-trace.ts'
import { createIsolation, startIsolatedServer } from './isolated-process.ts'
import { allocateFreePort, buildFuzzScenario, issueOpsPairing, writeScenarioAtomically } from './ui-fuzz-sandbox.ts'
import type { FuzzScenarioProfile } from './ui-fuzz-sandbox.ts'
import { startRfbScreen } from '../tests/support/rfb-screen.ts'

export const STATIC_DIST_ALLOWED_EXTENSIONS = new Set([
  '.html', '.js', '.mjs', '.css', '.svg', '.png', '.jpg', '.jpeg', '.webp',
  '.woff', '.woff2', '.ttf', '.otf', '.ico', '.json', '.webmanifest', '.txt', '.map', '.wasm',
])
export const MAX_STATIC_DIST_FILES = 2000
export const MAX_STATIC_DIST_BYTES = 150 * 1024 * 1024

const SCENARIO_PROFILES: readonly FuzzScenarioProfile[] = [
  'normal', 'approval', 'slow-gate', 'report', 'subtask', 'rich-reply', 'rich-subtask', 'composio-write',
]

const MANDATORY_CHECKLIST = [
  'Desktop (1280x800) & Mobile (390x844) layout, overflow, and clipping checks',
  'Light & Dark theme contrast and visual consistency (lossless inline PNG)',
  'ZH & EN locale switching and typography/truncation checks',
  'Markdown, code blocks, wide tables, rich replies, and subtask flows',
  'WS streaming hold/release and disconnect/reconnect race recovery',
  'Composio OAuth / ambient event / write-approval workflow (when composioReady)',
  'Multi-device pairing & revocation propagation (when supported)',
] as const

export async function validateStaticDistDir(distDir: string): Promise<{ distDir: string; fileCount: number; totalBytes: number }> {
  const resolved = resolve(distDir)
  const rootStat = await lstat(resolved)
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Invalid static dist directory (must be real directory): ${resolved}`)
  }
  let fileCount = 0
  let totalBytes = 0
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir)
    for (const name of entries) {
      const full = join(dir, name)
      const st = await lstat(full)
      if (st.isSymbolicLink()) throw new Error(`Symlink rejected in static dist: ${full}`)
      if (st.isDirectory()) {
        await walk(full)
        continue
      }
      if (!st.isFile()) throw new Error(`Non-regular file rejected in static dist: ${full}`)
      const ext = extname(name).toLowerCase()
      if (!ext || !STATIC_DIST_ALLOWED_EXTENSIONS.has(ext)) {
        throw new Error(`Disallowed file extension in static dist: ${name}`)
      }
      fileCount += 1
      if (fileCount > MAX_STATIC_DIST_FILES) {
        throw new Error(`Static dist exceeds max file count (${MAX_STATIC_DIST_FILES})`)
      }
      totalBytes += st.size
      if (totalBytes > MAX_STATIC_DIST_BYTES) {
        throw new Error(`Static dist exceeds max size (${MAX_STATIC_DIST_BYTES} bytes)`)
      }
    }
  }
  await walk(resolved)
  const indexStat = await lstat(join(resolved, 'index.html')).catch(() => null)
  if (!indexStat || indexStat.isSymbolicLink() || !indexStat.isFile()) {
    throw new Error(`Static dist missing regular index.html: ${resolved}`)
  }
  return { distDir: resolved, fileCount, totalBytes }
}

export type FuzzBridgeOptions = {
  mode: 'fake-agy' | 'external'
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

export type FuzzEvidenceSummary = {
  hardErrors: FuzzHardError[]
  wsGenerations: Record<string, number>
  recentHoldOutcomes: FuzzHoldOutcome[]
  streamSummary: { totalFrames: number; heldFrames: number; droppedFrames: number; framesByType: Record<string, number> }
  exercisedTools: string[]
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

const BOOTSTRAP_HTML = [
  '<!doctype html><html><head><meta charset="utf-8"><title>Hachimi Fuzz Bootstrap</title></head><body><script>',
  '(async()=>{const r=await fetch("/__fuzz/bootstrap-redeem",{method:"POST"});if(!r.ok){document.body.textContent="Bootstrap failed: "+r.status;return;}',
  'const p=await r.json();localStorage.setItem("hachimi.data-consent.v1","accepted");localStorage.setItem("hachimi.remote-profile",JSON.stringify(p));location.replace("/");})();',
  '</script></body></html>',
].join('')

const TOOL_SPECS: McpToolSpec[] = [
  { name: 'fuzz_target_info', description: 'Return target URL, safe bootstrap URL, mode, capabilities, and mandatory exploration checklist (no secrets).', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'fuzz_scenario', description: 'Switch fake-agy scenario profile (normal|approval|slow-gate|report|subtask|rich-reply|rich-subtask|composio-write) and optionally release active gate.', inputSchema: { type: 'object', properties: { scenario: { type: 'string', enum: [...SCENARIO_PROFILES] }, releaseGate: { type: 'boolean' } }, required: ['scenario'], additionalProperties: false } },
  { name: 'ws_hold', description: 'Hold matching WebSocket frames in FuzzProxy for deterministic mid-stream race testing.', inputSchema: { type: 'object', properties: { direction: { type: 'string', enum: ['server->client', 'client->server'] }, type: { type: 'string' }, matchText: { type: 'string' }, timeoutMs: { type: 'number' }, reachTimeoutMs: { type: 'number' } }, additionalProperties: false } },
  { name: 'ws_release', description: 'Release one holdId or all active holds in FuzzProxy and return exact hold outcomes.', inputSchema: { type: 'object', properties: { holdId: { type: 'string' } }, additionalProperties: false } },
  { name: 'ws_disconnect', description: 'Force an expected WebSocket disconnect on FuzzProxy to test reconnect recovery.', inputSchema: { type: 'object', properties: { reason: { type: 'string' }, code: { type: 'number' }, path: { type: 'string' } }, additionalProperties: false } },
  { name: 'ws_block_reconnect', description: 'Block or allow WebSocket reconnect attempts (HTTP 503 on /api/ws-ticket and /ws).', inputSchema: { type: 'object', properties: { enabled: { type: 'boolean' } }, required: ['enabled'], additionalProperties: false } },
  { name: 'ws_status', description: 'Inspect redacted FuzzProxy active connections, holds, frame counts, WS generations, and hardErrors.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'composio_event', description: 'Drive Composio mock workflows: oauth_complete, ambient_event, or approval_write.', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['oauth_complete', 'ambient_event', 'approval_write'] }, toolkit: { type: 'string' }, subject: { type: 'string' }, from: { type: 'string' }, snippet: { type: 'string' }, grantWrites: { type: 'boolean' } }, required: ['action'], additionalProperties: false } },
  { name: 'pair_secondary_device', description: 'Pair and redeem a secondary device server-side (never exposes raw tokens or pairing bundles).', inputSchema: { type: 'object', properties: { label: { type: 'string' }, role: { type: 'string', enum: ['device', 'owner'] } }, additionalProperties: false } },
  { name: 'revoke_secondary_device', description: 'Revoke a paired secondary device server-side and return updated device count.', inputSchema: { type: 'object', properties: { deviceId: { type: 'string' } }, additionalProperties: false } },
  { name: 'collect_evidence', description: 'Export redacted FuzzProxy trace artifact and return ground-truth telemetry summary.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
]

export async function createHachimiFuzzBridge(options: FuzzBridgeOptions): Promise<HachimiFuzzBridge> {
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
  const scrub = <T>(value: T): T => {
    const first = redactSensitiveObject(value)
    if (runtimeSecrets.size === 0) return first
    return JSON.parse(scrubString(JSON.stringify(first))) as T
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
  let desktopEnabled = false

  addSecret(opsToken)
  addSecret(composioControlToken)
  addSecret(pendingOwnerPairing)

  const secondaryDevices: Array<{ deviceId: string; label: string; role: string }> = []
  const exercisedTools = new Set<string>()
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
    const secFetchSite = incoming.headers['sec-fetch-site']
    if (secFetchSite === 'cross-site') {
      response.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'cross_site_rejected' }))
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

      fuzzProxy = await startFuzzProxy({ targetUrl: gatewayUrl, distDir: validatedDistDir, port: proxyPort, onCustomHttp: handleCustomHttp })
    } else {
      if (!options.targetUrl) throw new Error('External mode requires targetUrl')
      gatewayUrl = options.targetUrl.replace(/\/+$/u, '')
      fuzzProxy = await startFuzzProxy({ targetUrl: gatewayUrl, distDir: validatedDistDir, port: options.port, onCustomHttp: handleCustomHttp })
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
  const composioTarget = (): ComposioFuzzTarget | null => {
    if (!composioControlUrl || !composioControlToken || !ownerAuthToken) return null
    return { gatewayUrl, authToken: ownerAuthToken, composioControlUrl, composioControlToken, composioBrokerUrl: composioMock?.brokerUrl }
  }

  async function externalMockControlJson<T>(path: string, method: 'GET' | 'POST', body?: unknown): Promise<T> {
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
    if (!res.ok) throw new Error(`External composio mock ${method} ${path} failed (${res.status})`)
    return (await res.json()) as T
  }

  async function gatewayAuthJson<T>(path: string, method: 'GET' | 'POST' | 'PATCH' = 'GET', body?: unknown, expected: number[] = [200]): Promise<T> {
    if (!ownerAuthToken) throw new Error('owner_session_not_bootstrapped')
    const res = await fetch(`${gatewayUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${ownerAuthToken}`,
        'Accept-Language': 'zh-CN',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    })
    if (!expected.includes(res.status)) throw new Error(`Gateway ${method} ${path} failed (${res.status})`)
    if (res.status === 204) return undefined as T
    return (await res.json()) as T
  }

  async function ensureToolkitWriteReady(toolkit: string, useExternalControl: boolean, grantWrites = true): Promise<{ toolkit: string; accountId: string; grantedWriteTools: string[] }> {
    const apps = composioAppsSchema.parse(await gatewayAuthJson<unknown>('/api/apps/composio'))
    const existing = apps.accounts.find((a) => a.toolkit === toolkit && a.status === 'ready')
    let accountId = existing?.id
    if (!accountId) {
      if (!useExternalControl) {
        const target = composioTarget()
        if (!target) throw new Error('composio_not_configured')
        const connected = await connectComposioAccount(target, { toolkit, grantWrites })
        return { toolkit: connected.toolkit, accountId: connected.accountId, grantedWriteTools: connected.grantedWriteTools }
      }
      const created = composioAccountSchema.parse(await gatewayAuthJson<unknown>('/api/apps/composio/accounts', 'POST', { toolkit, label: `Fuzz ${toolkit}` }, [201]))
      const started = appOauthStartSchema.parse(await gatewayAuthJson<unknown>(`/api/apps/composio/accounts/${created.id}/connect`, 'POST'))
      const completed = await externalMockControlJson<{ callbackUrl: string }>('/__mock/oauth/complete', 'POST', { authorizeUrl: started.authorizeUrl, activate: true, status: 'success' })
      appOauthResultSchema.parse(await gatewayAuthJson<unknown>('/api/apps/oauth/complete', 'POST', { callbackUrl: completed.callbackUrl }))
      accountId = created.id
    }
    if (!grantWrites) {
      return { toolkit, accountId, grantedWriteTools: [] }
    }
    const refreshed = composioAppsSchema.parse(await gatewayAuthJson<unknown>('/api/apps/composio'))
    const acct = refreshed.accounts.find((a) => a.id === accountId)
    const writeTools = (acct?.tools ?? []).filter((t) => t.access === 'write' && !t.granted)
    if (writeTools.length > 0) {
      await gatewayAuthJson<unknown>(`/api/apps/composio/accounts/${accountId}/tools`, 'PATCH', {
        tools: writeTools.map((t) => ({ name: t.name, granted: true })),
      })
    }
    return { toolkit, accountId, grantedWriteTools: writeTools.map((t) => t.name) }
  }

  async function handleExternalComposioEvent(action: string, toolkit: string | undefined, args: Record<string, unknown>) {
    if (action === 'oauth_complete') {
      const state = await externalMockControlJson<{ accounts?: Array<{ id: string; status: string; toolkit?: { slug?: string } }> }>('/__mock/state', 'GET')
      const pending = (state.accounts ?? []).filter((a) => a.status === 'INITIATED')
      let completedCount = 0
      for (const acct of pending) {
        const res = await externalMockControlJson<{ callbackUrl: string }>('/__mock/oauth/complete', 'POST', { accountId: acct.id, activate: true, status: 'success' })
        appOauthResultSchema.parse(await gatewayAuthJson<unknown>('/api/apps/oauth/complete', 'POST', { callbackUrl: res.callbackUrl }))
        completedCount += 1
      }
      if (completedCount === 0 && toolkit) {
        const ready = await ensureToolkitWriteReady(toolkit, true, args.grantWrites === true)
        return { ok: true, action, connected: ready }
      }
      const ambient = ambientResponseSchema.parse(await gatewayAuthJson<unknown>('/api/ambient?v=2'))
      return { ok: true, action, completedCount, invitedGrants: ambient.grants.filter((g) => g.lastStatus === 'invited').map((g) => ({ id: g.id, accountId: g.accountId })) }
    }
    if (action === 'ambient_event') {
      const tk = toolkit ?? 'gmail'
      const ts = Date.now()
      const isoNow = new Date(ts).toISOString()
      const nonce = randomBytes(3).toString('hex')
      const subject = optString(args, 'subject') || `Fuzz external event (${nonce})`
      const sender = optString(args, 'from') || 'oncall@external.example'
      const snippet = optString(args, 'snippet') || 'Synthetic external event from live fuzz bridge.'
      if (tk === 'gmail') {
        await externalMockControlJson('/__mock/world/email', 'POST', {
          id: `msg_fuzz_${ts}_${nonce}`, threadId: `thr_fuzz_${ts}_${nonce}`, labelIds: ['INBOX', 'UNREAD'],
          sender, to: 'me@example.test', subject, snippet, bodyText: snippet, timestampMs: ts,
        })
      } else if (tk === 'github') {
        await externalMockControlJson('/__mock/world/github-issue', 'POST', {
          id: 7000 + (ts % 100_000), number: 200 + (ts % 10_000), repoFullName: 'moka/hachimi-demo', repoPrivate: false,
          title: subject, body: snippet, state: 'open', labels: ['external-trigger'], updated_at: isoNow,
        })
      } else if (tk === 'googlecalendar') {
        await externalMockControlJson('/__mock/world/calendar-event', 'POST', {
          id: `evt_fuzz_${ts}_${nonce}`, summary: subject, description: snippet,
          startIso: new Date(ts + 15 * 60_000).toISOString(), endIso: new Date(ts + 45 * 60_000).toISOString(),
          updatedIso: isoNow, status: 'confirmed',
        })
      } else if (tk === 'slack') {
        await externalMockControlJson('/__mock/world/slack-message', 'POST', {
          channelId: 'C01HACHIMI', ts: `${Math.floor(ts / 1000)}.000001`, user: 'U02ALICE', username: sender, text: snippet, type: 'message',
        })
      } else if (tk === 'googledrive') {
        await externalMockControlJson('/__mock/world/drive-file', 'POST', {
          id: `doc_fuzz_${ts}_${nonce}`, name: subject, mimeType: 'text/markdown', description: snippet,
          modifiedTime: isoNow, trashed: false, lastModifyingUser: { me: false, displayName: sender }, content: snippet,
        })
      } else if (tk === 'notion') {
        await externalMockControlJson('/__mock/world/notion-page', 'POST', {
          id: `page_fuzz_${ts}_${nonce}`, object: 'page', title: subject, lastEditedIso: isoNow,
          archived: false, inTrash: false, blocks: [{ id: `blk_${nonce}`, text: snippet }],
        })
      } else if (tk === 'linear') {
        await externalMockControlJson('/__mock/world/linear-issue', 'POST', {
          id: `lin_fuzz_${ts}_${nonce}`, identifier: `HCH-${200 + (ts % 10_000)}`, title: subject,
          description: snippet, state: 'Triage', priority: 2, updatedAtIso: isoNow,
        })
      } else if (tk === 'outlook') {
        await externalMockControlJson('/__mock/world/outlook-message', 'POST', {
          id: `out_fuzz_${ts}_${nonce}`, conversationId: `conv_fuzz_${ts}_${nonce}`, folder: 'inbox',
          fromAddress: sender, to: 'me@example.test', subject, bodyPreview: snippet, bodyText: snippet,
          receivedAtMs: ts, lastModifiedAtMs: ts,
        })
      } else if (tk === 'confluence') {
        await externalMockControlJson('/__mock/world/confluence-page', 'POST', {
          id: `conf_fuzz_${ts}_${nonce}`, title: subject, status: 'current', spaceId: 'ENG',
          updatedAtIso: isoNow, bodyHtml: `<p>${snippet}</p>`,
        })
      } else if (tk === 'todoist') {
        await externalMockControlJson('/__mock/world/todoist-task', 'POST', {
          id: `td_fuzz_${ts}_${nonce}`, content: subject, description: snippet,
          isCompleted: false, isDeleted: false, addedAtIso: isoNow, updatedAtIso: isoNow,
        })
      } else {
        throw new Error(`Unsupported external ambient_event toolkit: ${tk}`)
      }
      return { ok: true, action, toolkit: tk }
    }
    if (action === 'approval_write') {
      const ready = await ensureToolkitWriteReady(toolkit ?? 'github', true)
      return { ok: true, action, connectedToolkit: ready.toolkit, accountId: ready.accountId }
    }
    throw new Error('Invalid composio_event action')
  }

  async function queryDeviceCount(): Promise<number | null> {
    if (!ownerAuthToken) return null
    try {
      const res = await fetch(`${gatewayUrl}/api/devices`, {
        headers: { Authorization: `Bearer ${ownerAuthToken}` },
        signal: AbortSignal.timeout(5000),
      })
      if (!res.ok) return null
      return deviceListResponseSchema.parse(await res.json()).devices.length
    } catch {
      return null
    }
  }

  async function collectEvidence(): Promise<FuzzEvidenceSummary> {
    const snap = activeProxy.step()
    const summary: FuzzEvidenceSummary = scrub({
      hardErrors: snap.hardErrors,
      wsGenerations: snap.wsGenerations,
      recentHoldOutcomes: snap.recentHoldOutcomes,
      streamSummary: snap.streamSummary,
      exercisedTools: [...exercisedTools].sort(),
    })
    if (options.evidenceOut) {
      const artifact = activeProxy.exportTrace(actions, {
        mode: options.mode,
        currentScenario,
        streamSummary: summary.streamSummary,
        exercisedTools: summary.exercisedTools,
      }, { scenario: currentScenario ?? undefined })
      await writeTraceArtifact(options.evidenceOut, scrub(artifact))
    }
    return summary
  }

  async function dispatchTool(name: string, args: Record<string, unknown>): Promise<{ result: Record<string, unknown>; isError?: boolean }> {
    try {
      if (name === 'fuzz_target_info') {
        const canBootstrap = !bootstrapped && !bootstrapInFlight && Boolean(pendingOwnerPairing || (opsUrl && opsToken))
        return {
          result: scrub({
            targetUrl: `${activeProxy.url}/`,
            bootstrapUrl: canBootstrap ? `${activeProxy.url}/__fuzz/bootstrap` : null,
            mode: options.mode,
            currentScenario,
            desktopEnabled,
            composioReady: Boolean(composioControlUrl && composioControlToken),
            mandatoryChecklist: [...MANDATORY_CHECKLIST],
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
        activeProxy.blockReconnect(args.enabled)
        recordAction('proxy_block_reconnect', { enabled: args.enabled })
        return { result: { ok: true, reconnectBlocked: args.enabled } }
      }
      if (name === 'ws_status') {
        const snap = activeProxy.step()
        return { result: scrub({ activeConnections: activeProxy.activeConnections(), ...snap }) }
      }
      if (name === 'composio_event') {
        const action = optString(args, 'action')
        if (!action) throw new Error('Expected string for "action"')
        const target = composioTarget()
        if (!target) return { result: { ok: false, error: 'composio_not_configured' }, isError: true }
        const rawToolkit = optString(args, 'toolkit')?.trim().toLowerCase()
        if (rawToolkit !== undefined && !isSupportedFuzzToolkit(rawToolkit)) {
          throw new Error(`Unsupported Composio toolkit: ${rawToolkit}`)
        }
        const toolkit = rawToolkit !== undefined && isSupportedFuzzToolkit(rawToolkit) ? rawToolkit : undefined
        if (options.mode === 'external') {
          const extResult = await handleExternalComposioEvent(action, toolkit, args)
          recordAction('custom', { tool: name, action, toolkit: toolkit ?? null })
          return { result: scrub(extResult) }
        }
        if (action === 'oauth_complete') {
          const completed = await completePendingComposioOAuth(target)
          if (completed.completedCount === 0 && toolkit) {
            const connected = await connectComposioAccount(target, { toolkit, grantWrites: args.grantWrites === true })
            recordAction('custom', { tool: name, action, toolkit })
            return { result: scrub({ ok: true, action, connected }) }
          }
          recordAction('custom', { tool: name, action, completedCount: completed.completedCount })
          return { result: scrub({ ok: completed.ok, action, completedCount: completed.completedCount, invitedGrants: completed.invitedGrants }) }
        }
        if (action === 'ambient_event') {
          const emitted = await emitComposioEvent(target, {
            toolkit,
            subject: optString(args, 'subject'),
            from: optString(args, 'from'),
            snippet: optString(args, 'snippet'),
          })
          recordAction('custom', { tool: name, action, toolkit: emitted.toolkit })
          return { result: scrub({ ok: true, action, toolkit: emitted.toolkit, triggeredGrantsCount: emitted.triggeredGrants.length, skippedGrantsCount: emitted.skippedGrants.length }) }
        }
        if (action === 'approval_write') {
          const ready = await ensureToolkitWriteReady(toolkit ?? 'github', false)
          if (scenarioPath) {
            const built = buildFuzzScenario('composio-write')
            await writeScenarioAtomically(scenarioPath, built.scenario)
            currentScenario = 'composio-write'
            lastGateName = built.gateName
          }
          recordAction('custom', { tool: name, action })
          return { result: scrub({ ok: true, action, scenario: currentScenario, connectedToolkit: ready.toolkit, accountId: ready.accountId }) }
        }
        throw new Error('Invalid composio_event action')
      }
      if (name === 'pair_secondary_device') {
        const label = optString(args, 'label') ?? `Fuzz Secondary ${secondaryDevices.length + 1}`
        const role = args.role === 'owner' ? 'owner' : 'device'
        const bundle = await createPairingViaOps(label, role, activeProxy.url)
        const redeemed = await redeemPairingServerSide(bundle, label)
        secondaryDevices.push({ deviceId: redeemed.deviceId, label: redeemed.label, role: redeemed.role })
        const deviceCount = await queryDeviceCount()
        recordAction('custom', { tool: name, deviceId: redeemed.deviceId, role })
        return { result: scrub({ ok: true, deviceId: redeemed.deviceId, summary: `Paired ${redeemed.label} (${redeemed.role})`, deviceCount }) }
      }
      if (name === 'revoke_secondary_device') {
        if (!ownerAuthToken) return { result: { ok: false, error: 'owner_session_not_bootstrapped' }, isError: true }
        const requestedId = optString(args, 'deviceId')
        if (requestedId !== undefined) {
          const found = secondaryDevices.find((entry) => entry.deviceId === requestedId)
          if (!found) return { result: { ok: false, error: 'unknown_secondary_device_id' }, isError: true }
        }
        const target = requestedId !== undefined
          ? secondaryDevices.find((entry) => entry.deviceId === requestedId)
          : secondaryDevices.at(-1)
        if (!target) return { result: { ok: false, error: 'no_secondary_device_to_revoke' }, isError: true }
        const res = await fetch(`${gatewayUrl}/api/devices/${encodeURIComponent(target.deviceId)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${ownerAuthToken}` },
          signal: AbortSignal.timeout(5000),
        })
        if (res.status !== 204 && res.status !== 200) throw new Error(`Device revoke failed (${res.status})`)
        const idx = secondaryDevices.findIndex((entry) => entry.deviceId === target.deviceId)
        if (idx !== -1) secondaryDevices.splice(idx, 1)
        const deviceCount = await queryDeviceCount()
        recordAction('custom', { tool: name, revokedDeviceId: target.deviceId })
        return { result: scrub({ ok: true, summary: `Revoked ${target.label}`, deviceCount }) }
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
      exercisedTools.add(name)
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

  return { proxyUrl: activeProxy.url, tools: TOOL_SPECS, callTool, collectEvidence, close }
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
