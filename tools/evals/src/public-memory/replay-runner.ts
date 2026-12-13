import { randomBytes, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, chmod, copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import {
  isActiveTurn,
  memoryStateSchema,
  primaryBootstrapSchema,
  wsFrameV2Schema,
  wsTicketSchema,
} from '@hachimi/protocol'
import type { MemoryState, WsFrameV2 } from '@hachimi/protocol'
import { createGateway, gatewayOptions, serveGateway } from '@hachimi/server/product-harness'
import type { Gateway, PromptObservation, ServedGateway } from '@hachimi/server/product-harness'
import {
  cloneConsistentSqliteSnapshot,
  createConsistentSqliteSnapshot,
  importConversationHistory,
  readMemoryConsolidationStatus,
} from '../../../../apps/server/src/services/conversation-import.ts'
import type { MemoryConsolidationStatus } from '../../../../apps/server/src/services/conversation-import.ts'
import type {
  AgentReplayInput,
  BenchmarkProbeQuery,
  ConsolidationMode,
  ConsolidationRoundLog,
  ConsolidationRunReport,
  L1BudgetOccupancy,
  ProbeExecutionResult,
  UnitReplayResult,
} from './types.ts'

const COMBINED_L1_BUDGET_BYTES = 11 * 1024
const DEFAULT_USER_BUCKET_LIMIT = 3584
const DEFAULT_MEMORY_BUCKET_LIMIT = 7168
const ALLOWED_AGY_CREDENTIAL_FILES = [
  'antigravity-oauth-token',
  'oauth-token',
  'installation_id',
  'settings.json',
] as const

const fakeAgyEntry = new URL('../../../fake-agy/src/main.ts', import.meta.url)

export type ConsolidateApiResponse = {
  memory?: MemoryState
  result?: {
    reviewed?: number
    skipped?: number
    applied?: number
    waiting?: boolean
    dream?: number | 'deferred' | 'lost' | 'retry' | 'idle' | string
    migration?: string
  }
}

export function computeL1BudgetOccupancy(memory: MemoryState): L1BudgetOccupancy {
  const userUsedBytes = memory.budgets?.user.usedBytes ?? 0
  const userLimitBytes = memory.budgets?.user.limitBytes ?? DEFAULT_USER_BUCKET_LIMIT
  const memoryUsedBytes = memory.budgets?.memory.usedBytes ?? 0
  const memoryLimitBytes = memory.budgets?.memory.limitBytes ?? DEFAULT_MEMORY_BUCKET_LIMIT
  const totalUsedBytes = userUsedBytes + memoryUsedBytes
  const totalLimitBytes = userLimitBytes + memoryLimitBytes
  return {
    userUsedBytes,
    userLimitBytes,
    memoryUsedBytes,
    memoryLimitBytes,
    totalUsedBytes,
    totalLimitBytes,
    combinedBudgetBytes: COMBINED_L1_BUDGET_BYTES,
    utilizationRatio: COMBINED_L1_BUDGET_BYTES > 0 ? totalUsedBytes / COMBINED_L1_BUDGET_BYTES : 0,
    activeItemCount: memory.items.length,
  }
}

function watermarkSignature(status: MemoryConsolidationStatus): string {
  return JSON.stringify(
    status.sessions.map((s) => ({
      id: s.sessionId,
      r: s.reviewedThroughSeq,
      d: s.dreamedThroughSeq,
      pr: s.pendingReviewMessages,
      pd: s.pendingDreamMessages,
      sk: s.skippedReviewJobs,
      c: s.completedReviewJobs,
    })),
  )
}

function didWatermarksProgress(prev: MemoryConsolidationStatus, next: MemoryConsolidationStatus): boolean {
  if (next.totalPendingReviewMessages < prev.totalPendingReviewMessages) return true
  if (next.totalPendingDreamMessages < prev.totalPendingDreamMessages) return true
  if (next.totalSkippedReviewJobs > prev.totalSkippedReviewJobs) return true
  return watermarkSignature(prev) !== watermarkSignature(next)
}

/**
 * Drives real `POST /api/memory/consolidate` in a watermark-checked loop until BOTH
 * `reviewed_through_seq` AND `dreamed_through_seq` catch up across every session (handling
 * 32 KiB Reviewer windows and 24 KiB Dream chunks without ever stopping early on `applied === 0`).
 *
 * When `mode === 'natural_schedule'`, skips forced consolidation loops and reports exact
 * natural watermark coverage so callers can compare natural vs fully consolidated modes honestly.
 */
export async function drainConsolidationWatermarks(params: {
  mode: ConsolidationMode
  readStatus: () => MemoryConsolidationStatus | Promise<MemoryConsolidationStatus>
  consolidateOnce: () => Promise<ConsolidateApiResponse>
  maxRounds?: number
  maxStallRounds?: number
}): Promise<ConsolidationRunReport> {
  const startMs = Date.now()
  const maxRounds = params.maxRounds ?? 64
  const maxStallRounds = params.maxStallRounds ?? 3
  const rounds: ConsolidationRoundLog[] = []

  let status = await params.readStatus()

  if (params.mode === 'natural_schedule') {
    return buildConsolidationReport(params.mode, status, rounds, Date.now() - startMs, status.allReviewed && status.allDreamed, null)
  }

  let stallRounds = 0
  let stalledReason: string | null = null

  for (let round = 1; round <= maxRounds; round++) {
    if (status.allReviewed && status.allDreamed) {
      break
    }
    const roundStartMs = Date.now()
    const response = await params.consolidateOnce()
    const nextStatus = await params.readStatus()
    const elapsedMs = Date.now() - roundStartMs

    const res = response.result ?? {}
    rounds.push({
      round,
      reviewed: Number(res.reviewed ?? 0),
      skipped: Number(res.skipped ?? 0),
      applied: Number(res.applied ?? 0),
      waiting: Boolean(res.waiting),
      dream: res.dream ?? 'idle',
      pendingReviewAfter: nextStatus.totalPendingReviewMessages,
      pendingDreamAfter: nextStatus.totalPendingDreamMessages,
      elapsedMs,
    })

    const progressed = didWatermarksProgress(status, nextStatus)
    status = nextStatus

    if (status.allReviewed && status.allDreamed) {
      break
    }

    if (progressed) {
      stallRounds = 0
    } else {
      stallRounds += 1
      if (stallRounds >= maxStallRounds) {
        stalledReason = `consolidation_stalled_after_${stallRounds}_zero_progress_rounds(waiting=${String(res.waiting ?? false)},dream=${String(res.dream ?? 'unknown')},pendingReview=${status.totalPendingReviewMessages},pendingDream=${status.totalPendingDreamMessages})`
        break
      }
    }
  }

  const completed = status.allReviewed && status.allDreamed
  if (!completed && !stalledReason) {
    stalledReason = `max_rounds_exceeded(${maxRounds},pendingReview=${status.totalPendingReviewMessages},pendingDream=${status.totalPendingDreamMessages})`
  }

  return buildConsolidationReport(params.mode, status, rounds, Date.now() - startMs, completed, stalledReason)
}

function buildConsolidationReport(
  mode: ConsolidationMode,
  status: MemoryConsolidationStatus,
  rounds: ConsolidationRoundLog[],
  totalWallClockMs: number,
  completed: boolean,
  stalledReason: string | null,
): ConsolidationRunReport {
  return {
    mode,
    completed,
    stalledReason,
    rounds,
    totalWallClockMs,
    finalPendingReviewMessages: status.totalPendingReviewMessages,
    finalPendingDreamMessages: status.totalPendingDreamMessages,
    skippedReviewJobs: status.totalSkippedReviewJobs,
    l1Occupancy: computeL1BudgetOccupancy(status.memory),
    triageCalls: status.telemetry.triageCalls,
    reviewerExtractCalls: status.telemetry.reviewerExtractCalls,
    dreamExtractCalls: status.telemetry.dreamExtractCalls,
    hydrogenSkipRate: status.telemetry.hydrogenSkipRate,
    inputTokens: status.telemetry.totalInputTokens,
    cacheReadTokens: status.telemetry.totalCacheReadTokens,
    outputTokens: status.telemetry.totalOutputTokens,
  }
}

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
      const blocked = boot.pendingPermissions.length > 0
      if (blocked) return 'blocked_on_user'
      if (activeTasks.length === 0 && activeThreads.length === 0) {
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
  gatewayOptions?: ModeBGatewayOptions
  referenceNowMs?: number
  maxConsolidateRounds?: number
  /** Optional custom consolidation hook for deterministic offline testing. */
  customConsolidate?: (dbPath: string, sessionId: string) => Promise<ConsolidateApiResponse>
  /** Optional custom probe executor receiving the freshly cloned isolated DB & HOME per probe. */
  customProbeExecutor?: (ctx: {
    probe: BenchmarkProbeQuery
    isolatedDbPath: string
    isolatedHomeDir: string
    snapshotPath: string
  }) => Promise<{
    responseText: string
    settledState?: 'idle' | 'blocked_on_user' | 'timeout'
    recallContextCalls?: number
    inputTokens?: number
    cacheReadTokens?: number
    outputTokens?: number
  }>
}

/**
 * Executes a full Mode B benchmark replay for one scenario/persona unit:
 * 1. Authentically imports leak-stripped chronological history into an isolated SQLite DB (`provenance='imported'`),
 *    shifting historical timestamps cleanly relative to wall-clock `now`.
 * 2. Drives real `POST /api/memory/consolidate` in a watermark-checked loop (`fully_consolidated`)
 *    or records natural schedule coverage (`natural_schedule`).
 * 3. Takes a consistent single-file SQLite snapshot via `VACUUM INTO`.
 * 4. Runs EACH probe query from a fresh isolated clone of that snapshot + fresh isolated `HOME`
 *    (zero shared ACP session, zero cross-query pollution).
 */
export async function runModeBUnitReplay(
  input: AgentReplayInput,
  options: ReplayUnitOptions,
): Promise<UnitReplayResult> {
  const unitStartMs = Date.now()
  const referenceNowMs = options.referenceNowMs ?? Date.now()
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
        shiftTimestamps: true,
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
        readStatus: () => readMemoryConsolidationStatus(ingestDbPath, importedPre.sessionId),
        consolidateOnce: () => ingestInstance!.api<ConsolidateApiResponse>('POST', '/api/memory/consolidate'),
      })

      // Refresh L1 occupancy from HTTP endpoint as a secondary check before shutdown.
      const liveMem = memoryStateSchema.parse(await ingestInstance.api('GET', '/api/memory?format=items&memoryV2=1'))
      consolidation.l1Occupancy = computeL1BudgetOccupancy(liveMem)

      const baselineTelemetry = readMemoryConsolidationStatus(ingestDbPath, importedPre.sessionId).telemetry
      await ingestInstance.close(false)
      await createConsistentSqliteSnapshot(ingestDbPath, snapshotPath)

      const probes = await executeIsolatedProbes({
        probes: input.probes,
        snapshotPath,
        sourceVaultKeysPath,
        baselineTelemetry,
        options,
      })

      await rm(ingestInstance.rootDir, { recursive: true, force: true }).catch(() => undefined)
      return {
        benchmark: input.benchmark,
        unitId: input.unitId,
        sourceLabel: input.sourceLabel,
        importRecord: {
          importId: importedPre.importId,
          provenance: importedPre.provenance,
          sessionId: importedPre.sessionId,
          turnCount: importedPre.turnCount,
          userMessageCount: importedPre.userMessageCount,
          assistantMessageCount: importedPre.assistantMessageCount,
          offsetMs: importedPre.offsetMs,
          shiftedMinTimestampMs: importedPre.shiftedMinTimestampMs,
          shiftedMaxTimestampMs: importedPre.shiftedMaxTimestampMs,
          shiftedAnchorTimestampMs: importedPre.shiftedAnchorTimestampMs,
        },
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
      shiftTimestamps: true,
    })

    const consolidation = await drainConsolidationWatermarks({
      mode: options.consolidationMode,
      maxRounds: options.maxConsolidateRounds,
      readStatus: () => readMemoryConsolidationStatus(ingestDbPath, imported.sessionId),
      consolidateOnce: () => options.customConsolidate!(ingestDbPath, imported.sessionId),
    })

    const baselineTelemetry = readMemoryConsolidationStatus(ingestDbPath, imported.sessionId).telemetry
    await createConsistentSqliteSnapshot(ingestDbPath, snapshotPath)

    const probes = await executeIsolatedProbes({
      probes: input.probes,
      snapshotPath,
      sourceVaultKeysPath,
      baselineTelemetry,
      options,
    })

    return {
      benchmark: input.benchmark,
      unitId: input.unitId,
      sourceLabel: input.sourceLabel,
      importRecord: {
        importId: imported.importId,
        provenance: imported.provenance,
        sessionId: imported.sessionId,
        turnCount: imported.turnCount,
        userMessageCount: imported.userMessageCount,
        assistantMessageCount: imported.assistantMessageCount,
        offsetMs: imported.offsetMs,
        shiftedMinTimestampMs: imported.shiftedMinTimestampMs,
        shiftedMaxTimestampMs: imported.shiftedMaxTimestampMs,
        shiftedAnchorTimestampMs: imported.shiftedAnchorTimestampMs,
      },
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

async function executeIsolatedProbes(params: {
  probes: readonly BenchmarkProbeQuery[]
  snapshotPath: string
  sourceVaultKeysPath?: string
  baselineTelemetry: MemoryConsolidationStatus['telemetry']
  options: ReplayUnitOptions
}): Promise<ProbeExecutionResult[]> {
  const results: ProbeExecutionResult[] = []

  for (let i = 0; i < params.probes.length; i++) {
    const probe = params.probes[i]!
    const probeStartMs = Date.now()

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
          isolatedDbPath,
          isolatedHomeDir,
          snapshotPath: params.snapshotPath,
        })
        results.push({
          probeId: probe.probeId,
          queryText: probe.queryText,
          responseText: out.responseText,
          isolatedSnapshotPath: isolatedDbPath,
          isolatedHomeDir,
          settledState: out.settledState ?? 'idle',
          recallContextCalls: out.recallContextCalls ?? 0,
          wallClockMs: Date.now() - probeStartMs,
          inputTokens: out.inputTokens ?? 0,
          cacheReadTokens: out.cacheReadTokens ?? 0,
          outputTokens: out.outputTokens ?? 0,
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
      const preIds = new Set(preBoot.tailMessages.map((m) => m.id))

      await queryInstance.api('POST', '/api/primary/messages', {
        localId: randomUUID(),
        text: probe.queryText,
      })

      const settledState = await queryInstance.waitForIdle(gatewayOpts.queryTimeoutMs ?? 180_000)

      const postBoot = primaryBootstrapSchema.parse(
        await queryInstance.api('GET', '/api/primary/bootstrap?limit=50&taskLimit=20&taskThreads=6'),
      )
      const newAssistantMsgs = postBoot.tailMessages.filter(
        (m) => !preIds.has(m.id) && m.role === 'assistant' && m.kind !== 'receipt' && !m.ambientAlert,
      )
      const responseText = newAssistantMsgs.map((m) => m.text).filter(Boolean).join('\n\n')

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
        responseText,
        isolatedSnapshotPath: queryInstance.dbPath,
        isolatedHomeDir: queryInstance.homeDir,
        settledState,
        recallContextCalls: Math.max(observedToolCalls, stepMatches, dbRecallDelta),
        wallClockMs: Date.now() - probeStartMs,
        inputTokens: Math.max(0, postTelemetry.totalInputTokens - params.baselineTelemetry.totalInputTokens),
        cacheReadTokens: Math.max(0, postTelemetry.totalCacheReadTokens - params.baselineTelemetry.totalCacheReadTokens),
        outputTokens: Math.max(0, postTelemetry.totalOutputTokens - params.baselineTelemetry.totalOutputTokens),
      })
    } finally {
      await queryInstance.close(true)
    }
  }

  return results
}
