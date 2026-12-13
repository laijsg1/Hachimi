import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { access, chmod, copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import {
  isActiveTurn,
  messageV2Schema,
  primaryBootstrapSchema,
  wsFrameV2Schema,
  wsTicketSchema,
} from '@hachimi/protocol'
import type { MessageV2, TurnV2, WsFrameV2 } from '@hachimi/protocol'
import {
  countEvaluationActiveSupervisorJobs,
  createGateway,
  gatewayOptions,
  readEvaluationAutonomyTrace,
  serveGateway,
} from '@hachimi/server/product-harness'
import type {
  FailureDiagnosticEvent,
  Gateway,
  PromptObservation,
  RecallObservation,
  ServedGateway,
} from '@hachimi/server/product-harness'
import { prepareIsolatedAgyHomes } from '../mac-library-links.ts'
import { cloneConsistentSqliteSnapshot } from '../../../../apps/server/src/services/conversation-import.ts'
import { LocalHttpRequestError, localJsonHttpRequest } from './local-http.ts'
import { buildDeferredConsolidationFailureCause } from './replay-helpers.ts'
import type { ConsolidateApiResponse, ConsolidationFailureDiagnosticEvent } from './replay-helpers.ts'
import type { StructuredFailureCause } from './types.ts'

const fakeAgyEntry = new URL('../../../fake-agy/src/main.ts', import.meta.url)

async function resolveAgyExecutable(explicit?: string): Promise<string> {
  const name = explicit ?? process.env.HACHIMI_AGY ?? 'agy'
  const candidates = name.includes('/')
    ? [resolve(name)]
    : [
      ...(process.env.PATH ?? '').split(delimiter).filter(Boolean).map((dir) => join(dir, name)),
      join(homedir(), '.local/bin', name),
      join(homedir(), '.gemini/antigravity-cli/bin', name),
    ]
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK)
      return await realpath(candidate)
    } catch {
      // Try next candidate
    }
  }
  throw new Error('PUBLIC_MEMORY_AGY_UNAVAILABLE')
}

export type IsolatedGatewayInstance = {
  rootDir: string
  homeDir: string
  dbPath: string
  vaultKeysPath: string
  baseUrl: string
  authToken: string
  promptObservations: Array<{ source: 'router' | 'worker'; event: PromptObservation }>
  recallObservations: RecallObservation[]
  failureDiagnostics: FailureDiagnosticEvent[]
  drainConsolidateDiagnostics: () => ConsolidationFailureDiagnosticEvent[]
  turnSteps: Array<{ turnId: string; sessionId: string; seq: number; text: string }>
  api: <T = unknown>(method: string, path: string, body?: unknown) => Promise<T>
  consolidateApi: <T = ConsolidateApiResponse>(timeoutMs: number) => Promise<T>
  waitForIdle: (timeoutMs: number) => Promise<'idle' | 'blocked_on_user' | 'timeout'>
  close: (removeTempDir?: boolean) => Promise<void>
}

export type ModeBGatewayOptions = {
  mode: 'real-agy' | 'fake-agy'
  agyExecutable?: string
  hostAgyHome?: string
  fakeScenario?: Record<string, unknown>
  consolidateTimeoutMs?: number
  queryTimeoutMs?: number
  extraEnv?: Record<string, string>
}

export async function startIsolatedGatewayInstance(params: {
  label: string
  options: ModeBGatewayOptions
  sourceSnapshotPath?: string
  sourceVaultKeysPath?: string
  semanticNow?: () => number
  semanticTimeZone?: string
}): Promise<IsolatedGatewayInstance> {
  const rawRoot = await mkdtemp(join(tmpdir(), `hachimi-pubmem-${params.label}-`))
  await chmod(rawRoot, 0o700)
  const rootDir = await realpath(rawRoot)
  const homeDir = join(rootDir, 'home')
  const agyHomeDir = join(rootDir, 'agy-home')
  const workspaceDir = join(rootDir, 'workspace')
  const dataDir = join(rootDir, 'data')
  const tmpDir = join(rootDir, 'tmp')
  const binDir = join(rootDir, 'bin')
  const gatesDir = join(rootDir, 'gates')
  const dbPath = join(dataDir, 'hachimi.sqlite')
  const vaultKeysPath = join(dataDir, 'vault.keys.json')
  const authToken = randomBytes(32).toString('base64url')

  await Promise.all([
    mkdir(homeDir, { mode: 0o700 }),
    mkdir(agyHomeDir, { mode: 0o700 }),
    mkdir(workspaceDir, { mode: 0o700 }),
    mkdir(dataDir, { mode: 0o700 }),
    mkdir(tmpDir, { mode: 0o700 }),
    mkdir(binDir, { mode: 0o700 }),
    mkdir(gatesDir, { mode: 0o700 }),
  ])

  if (params.sourceVaultKeysPath) {
    await copyFile(params.sourceVaultKeysPath, vaultKeysPath)
    await chmod(vaultKeysPath, 0o600)
  } else {
    await writeFile(
      vaultKeysPath,
      JSON.stringify({ currentKeyId: 'pubmem', keys: { pubmem: randomBytes(32).toString('base64') } }),
      { mode: 0o600 },
    )
  }

  if (params.sourceSnapshotPath) {
    await cloneConsistentSqliteSnapshot(params.sourceSnapshotPath, dbPath)
  }

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    LANG: process.env.LANG ?? 'C.UTF-8',
    ...(process.env.http_proxy && { http_proxy: process.env.http_proxy }),
    ...(process.env.https_proxy && { https_proxy: process.env.https_proxy }),
    ...(process.env.all_proxy && { all_proxy: process.env.all_proxy }),
    ...(process.env.no_proxy && { no_proxy: process.env.no_proxy }),
    ...(process.env.HTTP_PROXY && { HTTP_PROXY: process.env.HTTP_PROXY }),
    ...(process.env.HTTPS_PROXY && { HTTPS_PROXY: process.env.HTTPS_PROXY }),
    ...(process.env.ALL_PROXY && { ALL_PROXY: process.env.ALL_PROXY }),
    ...(process.env.NO_PROXY && { NO_PROXY: process.env.NO_PROXY }),
    TMPDIR: tmpDir,
    HOME: homeDir,
    HACHIMI_AGY_HOME: agyHomeDir,
    HACHIMI_WORKSPACE: workspaceDir,
    HACHIMI_PROJECT_ROOTS: workspaceDir,
    HACHIMI_DATA_DIR: dataDir,
    HACHIMI_DATABASE: dbPath,
    HACHIMI_VAULT_KEYS_PATH: vaultKeysPath,
    HACHIMI_LOCAL_MODE: '1',
    HACHIMI_ISOLATED: '0',
    HACHIMI_DESKTOP_ENABLED: 'false',
    HACHIMI_HEARTBEAT_ENABLED: 'false',
    HACHIMI_REMINDERS_ENABLED: 'false',
    HACHIMI_PORT: '0',
    HACHIMI_BROKER_PORT: '0',
    HACHIMI_AUTH_TOKEN: authToken,
    ...params.options.extraEnv,
  }

  if (params.options.mode === 'fake-agy') {
    const fakeExecutable = join(binDir, 'fake-agy')
    const scenarioPath = join(rootDir, 'fake-scenario.json')
    const dumpPath = join(rootDir, 'fake-dump.jsonl')
    await writeFile(fakeExecutable, `#!${process.execPath}\nimport(${JSON.stringify(fakeAgyEntry.href)})\n`, { mode: 0o700 })
    await writeFile(scenarioPath, JSON.stringify(params.options.fakeScenario ?? { steps: [] }), { mode: 0o600 })
    env.HACHIMI_AGY = fakeExecutable
    env.HACHIMI_ROUTER_MODEL_COORDINATION = env.HACHIMI_ROUTER_MODEL_COORDINATION ?? 'true'
    env.HACHIMI_APNS_URL = env.HACHIMI_APNS_URL ?? 'http://127.0.0.1:1'
    env.FAKE_AGY_SCENARIO = scenarioPath
    env.FAKE_AGY_DUMP = dumpPath
    env.FAKE_AGY_GATE_DIR = gatesDir
  } else {
    const hostHome = params.options.hostAgyHome ?? process.env.HACHIMI_AGY_HOME ?? homedir()
    await prepareIsolatedAgyHomes({ homeDir, agyHomeDir, hostSourceHome: hostHome })
    env.HACHIMI_AGY = await resolveAgyExecutable(params.options.agyExecutable)
  }

  const promptObservations: Array<{ source: 'router' | 'worker'; event: PromptObservation }> = []
  const recallObservations: RecallObservation[] = []
  const failureDiagnostics: FailureDiagnosticEvent[] = []
  const turnSteps: Array<{ turnId: string; sessionId: string; seq: number; text: string }> = []

  const baseOpts = gatewayOptions(env)
  let gateway: Gateway | undefined
  let served: ServedGateway | undefined
  let ws: WebSocket | undefined

  try {
    gateway = await createGateway({
      ...baseOpts,
      launch: {
        ...baseOpts.launch,
        home: agyHomeDir,
      },
      routerDiagnostics: {
        observePrompt: (event) => promptObservations.push({ source: 'router', event }),
      },
      workerDiagnostics: {
        observePrompt: (event) => promptObservations.push({ source: 'worker', event }),
      },
      recallObserver: (event) => recallObservations.push(event),
      failureObserver: (event) => failureDiagnostics.push(event),
      ...(params.semanticNow && { semanticNow: params.semanticNow }),
      ...(params.semanticTimeZone && { semanticTimeZone: params.semanticTimeZone }),
    })
    served = await serveGateway(gateway, 0, { signals: false, announce: false })
    if (params.options.mode === 'real-agy') {
      const topology = gateway.runtimeTopology()
      if (!topology.routerResident || !topology.microChannel || !topology.workerEnabled) {
        throw new Error('PUBLIC_MEMORY_REAL_AGY_TOPOLOGY_UNAVAILABLE:' + JSON.stringify(topology))
      }
    }
  } catch (error) {
    await served?.close().catch(() => undefined)
    if (!served) await gateway?.close().catch(() => undefined)
    await rm(rootDir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }

  const baseUrl = served.url
  async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await fetch(baseUrl + path, {
      method,
      headers: {
        authorization: 'Bearer ' + authToken,
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    if (!response.ok) {
      throw new Error(`HTTP_${response.status} ${method} ${path}: ${text}`)
    }
    return (text ? JSON.parse(text) : undefined) as T
  }

  let consolidateDiagCursor = 0
  function drainConsolidateDiagnostics(): ConsolidationFailureDiagnosticEvent[] {
    const drained = failureDiagnostics
      .slice(consolidateDiagCursor)
      .filter((d): d is ConsolidationFailureDiagnosticEvent => d.source !== 'primary_router')
    consolidateDiagCursor = failureDiagnostics.length
    return drained
  }

  async function consolidateApi<T = ConsolidateApiResponse>(timeoutMs: number): Promise<T> {
    try {
      const body = await localJsonHttpRequest<T>({
        url: baseUrl + '/api/memory/consolidate',
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + authToken,
        },
        timeoutMs,
        stage: 'consolidate',
      })
      const recentDiags = drainConsolidateDiagnostics()
      if (body && typeof body === 'object') {
        const resp = body as ConsolidateApiResponse
        const deferredCause = buildDeferredConsolidationFailureCause(resp.result, recentDiags)
        if (deferredCause) {
          return {
            ...resp,
            failureCause: deferredCause,
            failureDiagnostics: recentDiags,
          } as T
        }
      }
      return body
    } catch (error) {
      const recentDiags = drainConsolidateDiagnostics()
      const latestDiag = recentDiags.at(-1)
      if (error instanceof LocalHttpRequestError && latestDiag) {
        const enriched: StructuredFailureCause = {
          ...error.failureCause,
          code: error.httpStatus !== null
            ? `http_${error.httpStatus}:${latestDiag.code}`
            : latestDiag.code,
          detail: latestDiag.detail ?? error.failureCause.detail,
          rawCause: latestDiag,
        }
        throw new LocalHttpRequestError(error.message, error.httpStatus, error.responseText, enriched)
      }
      throw error
    }
  }

  const frameWaiters = new Set<() => void>()
  const wakeWaiters = () => {
    for (const resolveWaiter of frameWaiters) resolveWaiter()
    frameWaiters.clear()
  }
  const waitNextFrame = (ms: number) =>
    new Promise<void>((resolveWaiter) => {
      const timer = setTimeout(() => {
        frameWaiters.delete(done)
        resolveWaiter()
      }, ms).unref()
      const done = () => {
        clearTimeout(timer)
        resolveWaiter()
      }
      frameWaiters.add(done)
    })

  try {
    const ticket = wsTicketSchema.parse(await api('POST', '/api/ws-ticket')).ticket
    const wsUrl = `${baseUrl.replace(/^http:/u, 'ws:')}/ws?protocol=2&taskThreads=6&appState=background&ticket=${encodeURIComponent(ticket)}`
    ws = new WebSocket(wsUrl)
    await new Promise<void>((resolveOpen, rejectOpen) => {
      ws!.addEventListener('open', () => resolveOpen(), { once: true })
      ws!.addEventListener('error', () => rejectOpen(new Error('WS_CONNECT_FAILED')), { once: true })
    })
    ws.addEventListener('message', (event) => {
      try {
        const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data as ArrayBuffer).toString('utf8')
        const parsed = wsFrameV2Schema.safeParse(JSON.parse(raw))
        if (!parsed.success) return
        const frame: WsFrameV2 = parsed.data
        if (frame.type === 'turn.step') {
          turnSteps.push({ turnId: frame.turnId, sessionId: frame.sessionId, seq: frame.step.seq, text: frame.step.text })
        }
        wakeWaiters()
      } catch {
        // Ignore malformed frame
      }
    })
  } catch {
    // WebSocket observer is best-effort; polling bootstrap remains authoritative.
  }

  async function waitForIdle(timeoutMs: number): Promise<'idle' | 'blocked_on_user' | 'timeout'> {
    const deadline = Date.now() + timeoutMs
    let stable = 0
    for (;;) {
      const boot = primaryBootstrapSchema.parse(await api('GET', '/api/primary/bootstrap?limit=50&taskLimit=50&taskThreads=6'))
      const activeTasks = boot.activeTasks.filter((t) => isActiveTurn(t.executionStatus))
      const activeThreads = (boot.taskThreads ?? []).filter((t) => ['queued', 'running', 'awaiting_permission'].includes(t.status))
      const activeSupervisorJobs = countEvaluationActiveSupervisorJobs(dbPath)
      const blocked = boot.pendingPermissions.length > 0
        || (boot.taskThreads ?? []).some((t) => t.status === 'awaiting_permission')
      if (blocked) return 'blocked_on_user'
      if (activeTasks.length === 0 && activeThreads.length === 0 && activeSupervisorJobs === 0) {
        stable += 1
        if (stable >= 2) return 'idle'
      } else {
        stable = 0
      }
      if (Date.now() >= deadline) return 'timeout'
      await waitNextFrame(50)
    }
  }

  async function close(removeTempDir = true): Promise<void> {
    if (ws && ws.readyState !== WebSocket.CLOSED && ws.readyState !== WebSocket.CLOSING) {
      ws.close()
    }
    await served?.close().catch(() => undefined)
    if (!served) await gateway?.close().catch(() => undefined)
    if (removeTempDir) {
      await rm(rootDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  return {
    rootDir,
    homeDir,
    dbPath,
    vaultKeysPath,
    baseUrl,
    authToken,
    promptObservations,
    recallObservations,
    failureDiagnostics,
    drainConsolidateDiagnostics,
    turnSteps,
    api,
    consolidateApi,
    waitForIdle,
    close,
  }
}

export async function fetchPrimaryMessagesAfter(
  api: IsolatedGatewayInstance['api'],
  afterSeq: number,
): Promise<MessageV2[]> {
  const all: MessageV2[] = []
  let cursor = afterSeq
  for (;;) {
    const resp = await api<{ messages?: unknown[] }>(
      'GET',
      `/api/primary/messages?after_seq=${cursor}&limit=100&taskThreads=6`,
    )
    const batch = (resp.messages ?? []).map((m) => messageV2Schema.parse(m))
    if (batch.length === 0) break
    all.push(...batch)
    const nextCursor = batch.at(-1)!.seq
    if (nextCursor <= cursor || batch.length < 100) break
    cursor = nextCursor
  }
  return all
}

export function extractProbeDiagnostics(
  dbPath: string,
  probeTurns: readonly TurnV2[],
  failureDiagnostics: readonly FailureDiagnosticEvent[],
): {
  resolvedModel: string | null
  resolvedTier: string | null
  routerFailureCause: StructuredFailureCause | null
} {
  const probeTurnIds = new Set(probeTurns.map((t) => t.id))
  const routerEvents = failureDiagnostics.filter(
    (e): e is Extract<FailureDiagnosticEvent, { source: 'primary_router' }> =>
      e.source === 'primary_router' && (probeTurnIds.size === 0 || probeTurnIds.has(e.turnId)),
  )
  const latestRouterEvent = routerEvents.at(-1)

  let resolvedModel: string | null = latestRouterEvent?.resolvedModel ?? null
  let resolvedTier: string | null = latestRouterEvent?.resolvedTier ?? null
  let routerFailureCause: StructuredFailureCause | null = latestRouterEvent
    ? {
      code: latestRouterEvent.cause,
      detail: latestRouterEvent.detail ?? latestRouterEvent.acpDiagnostic?.detail ?? null,
      stage: 'probe',
      rawCause: latestRouterEvent,
    }
    : null

  try {
    const trace = readEvaluationAutonomyTrace(dbPath)
    const matchedDecision = [...trace.routerDecisions]
      .reverse()
      .find((d) => probeTurnIds.size === 0 || probeTurnIds.has(d.turnId))
    if (matchedDecision) {
      resolvedModel ??= matchedDecision.resolvedModel ?? matchedDecision.model ?? null
      resolvedTier ??= matchedDecision.resolvedTier ?? null
      if (!routerFailureCause && matchedDecision.failureCause) {
        routerFailureCause = {
          code: matchedDecision.failureCause,
          detail: matchedDecision.failureDetail ?? matchedDecision.acpDiagnostic?.detail ?? null,
          stage: 'probe',
          rawCause: matchedDecision,
        }
      }
    }
    const matchedExec = [...(trace.modelExecutions ?? [])]
      .reverse()
      .find((e) => (e.turnId && probeTurnIds.has(e.turnId)) || e.origin === 'router' || e.origin === 'worker')
    if (matchedExec) {
      resolvedModel ??= matchedExec.resolvedModel ?? null
      resolvedTier ??= matchedExec.resolvedTier ?? null
    }
  } catch {
    // Best-effort readback if DB read fails
  }

  return { resolvedModel, resolvedTier, routerFailureCause }
}
