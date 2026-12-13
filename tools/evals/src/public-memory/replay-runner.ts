import { randomBytes, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, chmod, copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import {
  isActiveTurn,
  memoryStateSchema,
  messageV2Schema,
  primaryBootstrapSchema,
  turnV2Schema,
  wsFrameV2Schema,
  wsTicketSchema,
} from '@hachimi/protocol'
import type { MessageV2, TurnV2, WsFrameV2 } from '@hachimi/protocol'
import {
  countEvaluationActiveSupervisorJobs,
  createGateway,
  gatewayOptions,
  serveGateway,
} from '@hachimi/server/product-harness'
import type { Gateway, PromptObservation, ServedGateway } from '@hachimi/server/product-harness'
import {
  cloneConsistentSqliteSnapshot,
  createConsistentSqliteSnapshot,
  importConversationHistory,
  readMemoryConsolidationStatus,
  readSessionMessagesAfterSeq,
  readThreadMaxSeqMap,
} from '../../../../apps/server/src/services/conversation-import.ts'
import type {
  ConversationImportRecord,
  MemoryConsolidationStatus,
} from '../../../../apps/server/src/services/conversation-import.ts'
import {
  buildTemporalMetadata,
  collectProbeReply,
  computeL1BudgetOccupancy,
  drainConsolidationWatermarks,
  evaluateUnitValidity,
  formatBenchmarkDate,
  formatProbePrompt,
  resolveEffectiveProbeDateMs,
} from './replay-helpers.ts'
import type { CollectedProbeReply, ConsolidateApiResponse } from './replay-helpers.ts'
import type {
  AgentReplayInput,
  BenchmarkProbeQuery,
  ConsolidationMode,
  DateShiftMode,
  ProbeExecutionResult,
  UnitReplayResult,
} from './types.ts'

export {
  collectProbeReply,
  computeL1BudgetOccupancy,
  drainConsolidationWatermarks,
  formatBenchmarkDate,
  formatProbePrompt,
  resolveEffectiveProbeDateMs,
}
export type { CollectedProbeReply, ConsolidateApiResponse }

const ALLOWED_AGY_CREDENTIAL_FILES = [
  'antigravity-oauth-token',
  'oauth-token',
  'installation_id',
  'settings.json',
] as const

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

async function copyAgyHomeCredentials(hostHome: string, targetAgyHome: string): Promise<void> {
  const sourceDir = join(hostHome, '.gemini', 'antigravity-cli')
  const targetDir = join(targetAgyHome, '.gemini', 'antigravity-cli')
  await mkdir(targetDir, { recursive: true, mode: 0o700 })
  await chmod(targetDir, 0o700)
  for (const fileName of ALLOWED_AGY_CREDENTIAL_FILES) {
    const src = join(sourceDir, fileName)
    const dst = join(targetDir, fileName)
    try {
      await access(src, constants.R_OK)
      await copyFile(src, dst)
      await chmod(dst, 0o600)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue
      throw error
    }
  }
}

type IsolatedGatewayInstance = {
  rootDir: string
  homeDir: string
  dbPath: string
  vaultKeysPath: string
  baseUrl: string
  authToken: string
  promptObservations: Array<{ source: 'router' | 'worker'; event: PromptObservation }>
  turnSteps: Array<{ turnId: string; sessionId: string; seq: number; text: string }>
  api: <T = unknown>(method: string, path: string, body?: unknown) => Promise<T>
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

async function startIsolatedGatewayInstance(params: {
  label: string
  options: ModeBGatewayOptions
  sourceSnapshotPath?: string
  sourceVaultKeysPath?: string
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
    await copyAgyHomeCredentials(hostHome, agyHomeDir)
    env.HACHIMI_AGY = await resolveAgyExecutable(params.options.agyExecutable)
  }

  const promptObservations: Array<{ source: 'router' | 'worker'; event: PromptObservation }> = []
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
    turnSteps,
    api,
    waitForIdle,
    close,
  }
}

export type ReplayUnitOptions = {
  consolidationMode: ConsolidationMode
  dateShiftMode?: DateShiftMode
  gatewayOptions?: ModeBGatewayOptions
  referenceNowMs?: number
  maxConsolidateRounds?: number
  maxConsolidateStallRounds?: number
  /** When true, still runs probes even if `fully_consolidated` consolidation failed to complete. Defaults to false. */
  runProbesOnIncompleteConsolidation?: boolean
  /** Optional custom consolidation hook for deterministic offline testing. */
  customConsolidate?: (dbPath: string, sessionId: string) => Promise<ConsolidateApiResponse>
  /** Optional custom probe executor receiving the freshly cloned isolated DB & HOME per probe. */
  customProbeExecutor?: (ctx: {
    probe: BenchmarkProbeQuery
    sentPromptText: string
    effectiveQuestionDateMs: number | null
    effectiveQuestionDateText: string | null
    isolatedDbPath: string
    isolatedHomeDir: string
    snapshotPath: string
  }) => Promise<{
    responseText: string
    settledState?: 'idle' | 'blocked_on_user' | 'timeout' | 'error'
    invalidReason?: string | null
    recallContextCalls?: number
    inputTokens?: number
    cacheReadTokens?: number
    outputTokens?: number
  }>
}

/**
 * Executes a full Mode B benchmark replay for one scenario/persona unit:
 * 1. Authentically imports leak-stripped chronological history into an isolated SQLite DB (`provenance='imported'`),
 *    preserving distinct historical `sessionId`s and aligning any timestamp shift strictly to whole weeks.
 * 2. Drives real `POST /api/memory/consolidate` in a watermark-checked loop (`fully_consolidated`)
 *    or records natural schedule coverage (`natural_schedule`).
 * 3. Takes a consistent single-file SQLite snapshot via `VACUUM INTO`.
 * 4. Runs EACH probe query from a fresh isolated clone of that snapshot + fresh isolated `HOME`
 *    (zero shared ACP session, zero cross-query pollution) with frozen unit-consistent `Current Date`.
 */
export async function runModeBUnitReplay(
  input: AgentReplayInput,
  options: ReplayUnitOptions,
): Promise<UnitReplayResult> {
  const unitStartMs = Date.now()
  const referenceNowMs = Math.trunc(options.referenceNowMs ?? Date.now())
  const dateShiftMode: DateShiftMode = options.dateShiftMode ?? 'whole_week_shifted'
  const shiftTimestamps = dateShiftMode !== 'original_timestamps'
  const stageRoot = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-pubmem-unit-')))
  await chmod(stageRoot, 0o700)

  const snapshotPath = join(stageRoot, 'consolidated-snapshot.sqlite')
  let ingestInstance: IsolatedGatewayInstance | undefined

  try {
    let ingestDbPath: string
    let sourceVaultKeysPath: string | undefined

    if (options.customConsolidate) {
      const ingestDataDir = join(stageRoot, 'ingest-data')
      await mkdir(ingestDataDir, { recursive: true, mode: 0o700 })
      ingestDbPath = join(ingestDataDir, 'hachimi.sqlite')
    } else {
      if (!options.gatewayOptions) {
        throw new Error('MODE_B_REPLAY_REQUIRES_GATEWAY_OPTIONS_OR_CUSTOM_HOOKS')
      }
      // Prepare DB via import BEFORE starting the gateway so startup recovery sees the complete imported ledger.
      const preDataDir = join(stageRoot, 'pre-ingest')
      await mkdir(preDataDir, { recursive: true, mode: 0o700 })
      const preDbPath = join(preDataDir, 'hachimi.sqlite')
      const importedPre = importConversationHistory(preDbPath, {
        sourceLabel: input.sourceLabel,
        sessions: input.sessions,
        referenceNowMs,
        anchorTimestampMs: input.anchorTimestampMs,
        shiftTimestamps,
      })
      const preSnap = join(preDataDir, 'pre-snap.sqlite')
      await createConsistentSqliteSnapshot(preDbPath, preSnap)
      ingestInstance = await startIsolatedGatewayInstance({
        label: 'ingest',
        options: options.gatewayOptions,
        sourceSnapshotPath: preSnap,
      })
      ingestDbPath = ingestInstance.dbPath
      sourceVaultKeysPath = ingestInstance.vaultKeysPath

      const consolidation = await drainConsolidationWatermarks({
        mode: options.consolidationMode,
        maxRounds: options.maxConsolidateRounds,
        maxStallRounds: options.maxConsolidateStallRounds,
        readStatus: () => readMemoryConsolidationStatus(ingestDbPath, importedPre.sessionId),
        consolidateOnce: () => ingestInstance!.api<ConsolidateApiResponse>('POST', '/api/memory/consolidate'),
      })

      // Refresh L1 occupancy from HTTP endpoint as a secondary check before shutdown.
      const liveMem = memoryStateSchema.parse(await ingestInstance.api('GET', '/api/memory?format=items&memoryV2=1'))
      consolidation.l1Occupancy = computeL1BudgetOccupancy(liveMem)

      const baselineTelemetry = readMemoryConsolidationStatus(ingestDbPath, importedPre.sessionId).telemetry
      await ingestInstance.close(false)
      await createConsistentSqliteSnapshot(ingestDbPath, snapshotPath)

      const shouldRunProbes = options.consolidationMode !== 'fully_consolidated'
        || consolidation.completed
        || Boolean(options.runProbesOnIncompleteConsolidation)

      const probes = shouldRunProbes
        ? await executeIsolatedProbes({
          input,
          imported: importedPre,
          snapshotPath,
          sourceVaultKeysPath,
          baselineTelemetry,
          options,
        })
        : []

      const validity = evaluateUnitValidity(options.consolidationMode, consolidation, probes)
      await rm(ingestInstance.rootDir, { recursive: true, force: true }).catch(() => undefined)
      return {
        benchmark: input.benchmark,
        unitId: input.unitId,
        sourceLabel: input.sourceLabel,
        ...validity,
        importRecord: {
          importId: importedPre.importId,
          provenance: importedPre.provenance,
          sessionId: importedPre.sessionId,
          importedSessionIds: importedPre.importedSessionIds,
          turnCount: importedPre.turnCount,
          userMessageCount: importedPre.userMessageCount,
          assistantMessageCount: importedPre.assistantMessageCount,
          offsetMs: importedPre.offsetMs,
          offsetWeeks: importedPre.offsetWeeks,
          shiftedMinTimestampMs: importedPre.shiftedMinTimestampMs,
          shiftedMaxTimestampMs: importedPre.shiftedMaxTimestampMs,
          shiftedAnchorTimestampMs: importedPre.shiftedAnchorTimestampMs,
        },
        temporalMetadata: buildTemporalMetadata(dateShiftMode, referenceNowMs, input, importedPre),
        consolidation,
        snapshotPath,
        probes,
        totalWallClockMs: Date.now() - unitStartMs,
      }
    }

    // Custom hook path (used for fast deterministic integration/unit tests without spawning Gateway)
    const imported = importConversationHistory(ingestDbPath, {
      sourceLabel: input.sourceLabel,
      sessions: input.sessions,
      referenceNowMs,
      anchorTimestampMs: input.anchorTimestampMs,
      shiftTimestamps,
    })

    const consolidation = await drainConsolidationWatermarks({
      mode: options.consolidationMode,
      maxRounds: options.maxConsolidateRounds,
      maxStallRounds: options.maxConsolidateStallRounds,
      readStatus: () => readMemoryConsolidationStatus(ingestDbPath, imported.sessionId),
      consolidateOnce: () => options.customConsolidate!(ingestDbPath, imported.sessionId),
    })

    const baselineTelemetry = readMemoryConsolidationStatus(ingestDbPath, imported.sessionId).telemetry
    await createConsistentSqliteSnapshot(ingestDbPath, snapshotPath)

    const shouldRunProbes = options.consolidationMode !== 'fully_consolidated'
      || consolidation.completed
      || Boolean(options.runProbesOnIncompleteConsolidation)

    const probes = shouldRunProbes
      ? await executeIsolatedProbes({
        input,
        imported,
        snapshotPath,
        sourceVaultKeysPath,
        baselineTelemetry,
        options,
      })
      : []

    const validity = evaluateUnitValidity(options.consolidationMode, consolidation, probes)

    return {
      benchmark: input.benchmark,
      unitId: input.unitId,
      sourceLabel: input.sourceLabel,
      ...validity,
      importRecord: {
        importId: imported.importId,
        provenance: imported.provenance,
        sessionId: imported.sessionId,
        importedSessionIds: imported.importedSessionIds,
        turnCount: imported.turnCount,
        userMessageCount: imported.userMessageCount,
        assistantMessageCount: imported.assistantMessageCount,
        offsetMs: imported.offsetMs,
        offsetWeeks: imported.offsetWeeks,
        shiftedMinTimestampMs: imported.shiftedMinTimestampMs,
        shiftedMaxTimestampMs: imported.shiftedMaxTimestampMs,
        shiftedAnchorTimestampMs: imported.shiftedAnchorTimestampMs,
      },
      temporalMetadata: buildTemporalMetadata(dateShiftMode, referenceNowMs, input, imported),
      consolidation,
      snapshotPath,
      probes,
      totalWallClockMs: Date.now() - unitStartMs,
    }
  } finally {
    if (ingestInstance) {
      await ingestInstance.close(true).catch(() => undefined)
    }
    await rm(stageRoot, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function fetchPrimaryMessagesAfter(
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

async function executeIsolatedProbes(params: {
  input: AgentReplayInput
  imported: ConversationImportRecord
  snapshotPath: string
  sourceVaultKeysPath?: string
  baselineTelemetry: MemoryConsolidationStatus['telemetry']
  options: ReplayUnitOptions
}): Promise<ProbeExecutionResult[]> {
  const results: ProbeExecutionResult[] = []

  for (let i = 0; i < params.input.probes.length; i++) {
    const probe = params.input.probes[i]!
    const probeStartMs = Date.now()
    const effectiveQuestionDateMs = resolveEffectiveProbeDateMs(probe, params.input, params.imported)
    const { sentPromptText, effectiveQuestionDateText } = formatProbePrompt(
      probe,
      params.input.benchmark,
      effectiveQuestionDateMs,
    )

    if (params.options.customProbeExecutor) {
      const probeDir = await realpath(await mkdtemp(join(tmpdir(), `hachimi-pubmem-probe-${i}-`)))
      await chmod(probeDir, 0o700)
      const isolatedHomeDir = join(probeDir, 'home')
      const isolatedDbPath = join(probeDir, 'data', 'hachimi.sqlite')
      try {
        await mkdir(isolatedHomeDir, { recursive: true, mode: 0o700 })
        await cloneConsistentSqliteSnapshot(params.snapshotPath, isolatedDbPath)
        const out = await params.options.customProbeExecutor({
          probe,
          sentPromptText,
          effectiveQuestionDateMs,
          effectiveQuestionDateText,
          isolatedDbPath,
          isolatedHomeDir,
          snapshotPath: params.snapshotPath,
        })
        const settledState = out.settledState ?? 'idle'
        const valid = settledState === 'idle' && !out.invalidReason
        const invalidReason = valid
          ? null
          : (out.invalidReason ?? `probe_${settledState}`)
        results.push({
          probeId: probe.probeId,
          queryText: probe.queryText,
          sentPromptText,
          effectiveQuestionDateMs,
          effectiveQuestionDateText,
          responseText: out.responseText,
          replySource: 'custom',
          isolatedSnapshotPath: isolatedDbPath,
          isolatedHomeDir,
          settledState,
          valid,
          invalidReason,
          recallContextCalls: out.recallContextCalls ?? 0,
          wallClockMs: Date.now() - probeStartMs,
          inputTokens: out.inputTokens ?? 0,
          cacheReadTokens: out.cacheReadTokens ?? 0,
          outputTokens: out.outputTokens ?? 0,
        })
      } catch (error) {
        results.push({
          probeId: probe.probeId,
          queryText: probe.queryText,
          sentPromptText,
          effectiveQuestionDateMs,
          effectiveQuestionDateText,
          responseText: '',
          replySource: 'empty',
          isolatedSnapshotPath: isolatedDbPath,
          isolatedHomeDir,
          settledState: 'error',
          valid: false,
          invalidReason: 'probe_error:' + (error instanceof Error ? error.message : String(error)),
          recallContextCalls: 0,
          wallClockMs: Date.now() - probeStartMs,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
        })
      } finally {
        await rm(probeDir, { recursive: true, force: true }).catch(() => undefined)
      }
      continue
    }

    const gatewayOpts = params.options.gatewayOptions
    if (!gatewayOpts) {
      throw new Error('PROBE_EXECUTION_REQUIRES_GATEWAY_OPTIONS')
    }

    const queryInstance = await startIsolatedGatewayInstance({
      label: `probe-${i}`,
      options: gatewayOpts,
      sourceSnapshotPath: params.snapshotPath,
      sourceVaultKeysPath: params.sourceVaultKeysPath,
    })

    try {
      const preBoot = primaryBootstrapSchema.parse(
        await queryInstance.api('GET', '/api/primary/bootstrap?limit=50&taskLimit=20&taskThreads=6'),
      )
      const preSyncedSeq = preBoot.syncedSeq
      const preThreadVersions = new Map((preBoot.taskThreads ?? []).map((t) => [t.sessionId, t.version]))
      const preThreadMaxSeqs = readThreadMaxSeqMap(queryInstance.dbPath, preBoot.session.id)

      const posted = await queryInstance.api<{ message?: { id?: string } }>(
        'POST',
        '/api/primary/messages',
        {
          localId: randomUUID(),
          text: sentPromptText,
        },
      )
      const probeUserMessageId = posted?.message?.id

      const waitState = await queryInstance.waitForIdle(gatewayOpts.queryTimeoutMs ?? 180_000)

      const newPrimaryMessages = await fetchPrimaryMessagesAfter(queryInstance.api, preSyncedSeq)
      const postBoot = primaryBootstrapSchema.parse(
        await queryInstance.api('GET', '/api/primary/bootstrap?limit=50&taskLimit=50&taskThreads=6'),
      )
      const postTasksResp = await queryInstance.api<{ tasks?: unknown[] }>('GET', '/api/primary/tasks?limit=50&offset=0')
      const probeTurns: TurnV2[] = (postTasksResp.tasks ?? [])
        .map((t) => turnV2Schema.safeParse(t))
        .filter((parsed): parsed is { success: true; data: TurnV2 } => parsed.success)
        .map((parsed) => parsed.data)
        .filter((t) => probeUserMessageId !== undefined && t.userMessageId === probeUserMessageId)

      const failedProbeTurn = probeTurns.find(
        (t) => t.executionStatus === 'failed' || t.executionStatus === 'interrupted_unknown' || t.executionStatus === 'cancelled',
      )

      // Collect any new assistant replies produced inside newly created or updated task threads
      // (e.g., if Router routed via reply_task_thread/open_task_thread and supervisor went silent).
      const postThreadMaxSeqs = readThreadMaxSeqMap(queryInstance.dbPath, preBoot.session.id)
      const newSubsessionMessages: MessageV2[] = []
      for (const [threadSessionId, postMaxSeq] of Object.entries(postThreadMaxSeqs)) {
        const preMaxSeq = preThreadMaxSeqs[threadSessionId] ?? 0
        if (postMaxSeq > preMaxSeq) {
          newSubsessionMessages.push(...readSessionMessagesAfterSeq(queryInstance.dbPath, threadSessionId, preMaxSeq))
        }
      }

      const collected = collectProbeReply({
        primaryMessages: newPrimaryMessages,
        subsessionMessages: newSubsessionMessages,
        allowReceiptFallback: !failedProbeTurn,
      })

      const newPendingStartThread = (postBoot.taskThreads ?? []).find(
        (t) => !preThreadVersions.has(t.sessionId) && t.status === 'pending_start',
      )

      let settledState: ProbeExecutionResult['settledState'] = waitState
      let valid = waitState === 'idle'
      let invalidReason: string | null = waitState === 'idle' ? null : `probe_${waitState}`

      if (waitState === 'idle') {
        if (failedProbeTurn && !collected.responseText.trim()) {
          settledState = 'error'
          valid = false
          invalidReason = `probe_turn_${failedProbeTurn.executionStatus}${failedProbeTurn.reason ? ':' + failedProbeTurn.reason : ''}`
        } else if (newPendingStartThread && !collected.responseText.trim()) {
          settledState = 'blocked_on_user'
          valid = false
          invalidReason = 'probe_blocked_on_pending_task_thread'
        }
      }

      const postTelemetry = readMemoryConsolidationStatus(queryInstance.dbPath).telemetry
      const observedToolCalls = queryInstance.promptObservations.filter(
        (o) => o.event.kind === 'tool' && o.event.id.toLowerCase().includes('recall_context'),
      ).length
      const stepMatches = queryInstance.turnSteps.filter((s) =>
        s.text.toLowerCase().includes('recall_context'),
      ).length
      const dbRecallDelta = Math.max(0, postTelemetry.recallContextSteps - params.baselineTelemetry.recallContextSteps)

      results.push({
        probeId: probe.probeId,
        queryText: probe.queryText,
        sentPromptText,
        effectiveQuestionDateMs,
        effectiveQuestionDateText,
        responseText: collected.responseText,
        replySource: collected.source,
        isolatedSnapshotPath: queryInstance.dbPath,
        isolatedHomeDir: queryInstance.homeDir,
        settledState,
        valid,
        invalidReason,
        recallContextCalls: Math.max(observedToolCalls, stepMatches, dbRecallDelta),
        wallClockMs: Date.now() - probeStartMs,
        inputTokens: Math.max(0, postTelemetry.totalInputTokens - params.baselineTelemetry.totalInputTokens),
        cacheReadTokens: Math.max(0, postTelemetry.totalCacheReadTokens - params.baselineTelemetry.totalCacheReadTokens),
        outputTokens: Math.max(0, postTelemetry.totalOutputTokens - params.baselineTelemetry.totalOutputTokens),
      })
    } catch (error) {
      results.push({
        probeId: probe.probeId,
        queryText: probe.queryText,
        sentPromptText,
        effectiveQuestionDateMs,
        effectiveQuestionDateText,
        responseText: '',
        replySource: 'empty',
        isolatedSnapshotPath: queryInstance.dbPath,
        isolatedHomeDir: queryInstance.homeDir,
        settledState: 'error',
        valid: false,
        invalidReason: 'probe_error:' + (error instanceof Error ? error.message : String(error)),
        recallContextCalls: 0,
        wallClockMs: Date.now() - probeStartMs,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
      })
    } finally {
      await queryInstance.close(true)
    }
  }

  return results
}
