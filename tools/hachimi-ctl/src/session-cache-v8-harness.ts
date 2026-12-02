import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { realpathSync } from 'node:fs'
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  isActiveTurn, primaryMessageResponseSchema, primaryTasksResponseSchema,
} from '@hachimi/protocol'
import type { MessageV2, TurnV2 } from '@hachimi/protocol'
import { connectAcpClient } from '../../../apps/server/src/acp/acp-client.ts'
import { launchAcpProcess } from '../../../apps/server/src/acp/process-launcher.ts'
import type { PromptObservation } from '../../../apps/server/src/acp/prompt-observer.ts'
import { agyCliDir } from '../../../apps/server/src/acp/router-credentials.ts'
import {
  macRouterProfile, prepareRouterCwd, readRouterAgentProfile, readRouterPromptBody,
  routerGatePath, routerHooksConfig,
} from '../../../apps/server/src/acp/router-profile.ts'
import { routerLaunchArgs, routerToolName, zeroToolAgentName } from '../../../apps/server/src/acp/scoped-router.ts'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { readRouterDecision } from '../../../apps/server/src/db/router-decisions.ts'
import { createRestHandler } from '../../../apps/server/src/http/rest.ts'
import { createGateway, gatewayOptions } from '../../../apps/server/src/services/gateway.ts'
import type { RouterPlatform } from '../../../apps/server/src/services/gateway-router.ts'
import { createRouterCoordServer } from '../../../apps/server/src/services/router-coord-server.ts'
import type { RouterCoordObserver } from '../../../apps/server/src/services/router-coord-server.ts'
import { createRouterTools } from '../../../apps/server/src/services/router-tools.ts'
import { runIsolatedCommand } from './isolated-process.ts'
import { claimProbeTurn } from './session-cache-router.ts'
import type { Runtime } from './session-cache-runtime.ts'

export type CheckStatus = '通过' | '失败' | '无法判定'
export type ObservedRouterSession = { path?: 'new' | 'resume' | 'load' | 'hot'; sessionId: string; processGeneration: number }

export function parsePositiveInt(raw: string | undefined, fallback: number, min = 0, max = 600_000) {
  if (raw === undefined) return fallback
  const value = Number(raw)
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback
}

export function round(value: number | null | undefined, digits = 2) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

export function percentile(values: readonly number[], p: number) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length === 1) return sorted[0]!
  const index = (sorted.length - 1) * p
  const lower = Math.floor(index)
  const upper = Math.ceil(index)
  if (lower === upper) return sorted[lower]!
  return sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (index - lower)
}

export function sanitizeText(text: string, runtime: Runtime, extraRoots: readonly string[] = []) {
  let clean = text
  for (const path of [runtime.executable, runtime.root, runtime.source, tmpdir(), ...extraRoots]) {
    if (path) clean = clean.replaceAll(path, '<redacted>')
  }
  return clean
    .replace(/(?:\/(?:Users|home)\/[A-Za-z0-9._-]+|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+)/gu, '<home>')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gu, 'Bearer <redacted>')
}

export function safeError(error: unknown, runtime: Runtime, extraRoots: readonly string[] = []) {
  const message = error instanceof Error ? error.message : String(error)
  return sanitizeText(message, runtime, extraRoots)
}

export class TagRegistry {
  private readonly items = new Map<string, string>()
  private readonly prefix: string

  constructor(prefix: string) {
    this.prefix = prefix
  }

  tag(id: string | null | undefined) {
    if (!id) return null
    let label = this.items.get(id)
    if (!label) {
      label = this.prefix + '-' + (this.items.size + 1)
      this.items.set(id, label)
    }
    return label
  }

  count() { return this.items.size }
}

type UsageCallRow = {
  id: number
  evidence: string
  model: string | null
  inputTotal: number | null
  inputMiss: number | null
  cacheRead: number | null
  outputTokens: number | null
  pairStatus: 'known' | 'unknown' | 'conflict'
}

function summarizeCalls(calls: readonly UsageCallRow[]) {
  const observedCalls = calls.length
  const measured = calls.filter((c) => c.pairStatus === 'known')
  const unmeasured = calls.filter((c) => c.pairStatus !== 'known')
  const measuredCalls = measured.length
  const inputTotal = measuredCalls > 0 ? measured.reduce((sum, c) => sum + (c.inputTotal ?? 0), 0) : null
  const cacheRead = measuredCalls > 0 ? measured.reduce((sum, c) => sum + (c.cacheRead ?? 0), 0) : null
  const knownMiss = measured.every((c) => c.inputMiss !== null)
  const inputMiss = measuredCalls > 0 && knownMiss ? measured.reduce((sum, c) => sum + (c.inputMiss ?? 0), 0) : null
  const outputKnown = calls.some((c) => c.outputTokens !== null)
  const outputTokens = outputKnown ? calls.reduce((sum, c) => sum + (c.outputTokens ?? 0), 0) : null
  const pairCoverage = observedCalls > 0 ? measuredCalls / observedCalls : null
  const cacheHitRate = inputTotal && inputTotal > 0 ? (cacheRead ?? 0) / inputTotal : null
  const unmeasuredKnownInput = unmeasured.reduce((sum, c) => sum + (c.inputTotal ?? c.inputMiss ?? 0), 0)
  const unmeasuredNullInput = unmeasured.filter((c) => c.inputTotal === null && c.inputMiss === null).length
  const baseLower = cacheHitRate === null ? null : (cacheRead ?? 0) / ((inputTotal ?? 0) + unmeasuredKnownInput)
  const cacheHitRateLowerBound = baseLower === null ? null
    : unmeasuredNullInput > 0 ? baseLower * (pairCoverage ?? 0) : baseLower
  const lastPhysical = calls.findLast((c) => c.inputTotal !== null && c.outputTokens !== null)
  const contextTokens = lastPhysical ? (lastPhysical.inputTotal ?? 0) + (lastPhysical.outputTokens ?? 0) : null
  return {
    inputMiss, cacheRead, inputTotal, outputTokens, observedCalls, measuredCalls,
    pairCoverage, cacheHitRate, cacheHitRateLowerBound, contextTokens,
  }
}

export function readAttemptUsage(dbPath: string, query: { turnId?: string; origin?: string; role?: string; sinceMs?: number }) {
  using db = openDatabase(dbPath)
  const clauses: string[] = []
  const params: (string | number)[] = []
  if (query.turnId !== undefined) { clauses.push('turn_id = ?'); params.push(query.turnId) }
  if (query.origin !== undefined) { clauses.push('origin = ?'); params.push(query.origin) }
  if (query.role !== undefined) { clauses.push('role = ?'); params.push(query.role) }
  if (query.sinceMs !== undefined) { clauses.push('started_at_ms >= ?'); params.push(query.sinceMs) }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : ''
  const attempt = db.prepare(`
    SELECT id, role, origin, process_id, process_generation, acp_session_id, negotiated_model,
      started_at_ms, outcome, capture, expected_calls
    FROM usage_attempts ${where} ORDER BY rowid DESC LIMIT 1
  `).get(...params)
  if (!attempt) return undefined
  const attemptId = String(attempt.id)
  const calls = db.prepare(`
    SELECT id, evidence, model, input_total, input_miss, cache_read, output_tokens, pair_status
    FROM usage_calls WHERE attempt_id = ? ORDER BY coalesce(gen_rowid, 0) ASC, id ASC
  `).all(attemptId).map((row) => ({
    id: Number(row.id),
    evidence: String(row.evidence),
    model: typeof row.model === 'string' ? row.model : null,
    inputTotal: typeof row.input_total === 'number' ? row.input_total : null,
    inputMiss: typeof row.input_miss === 'number' ? row.input_miss : null,
    cacheRead: typeof row.cache_read === 'number' ? row.cache_read : null,
    outputTokens: typeof row.output_tokens === 'number' ? row.output_tokens : null,
    pairStatus: String(row.pair_status) as UsageCallRow['pairStatus'],
  }))
  return {
    attemptId,
    role: String(attempt.role),
    origin: String(attempt.origin),
    processId: String(attempt.process_id),
    processGeneration: Number(attempt.process_generation),
    acpSessionId: String(attempt.acp_session_id),
    negotiatedModel: typeof attempt.negotiated_model === 'string' ? attempt.negotiated_model : null,
    startedAtMs: Number(attempt.started_at_ms),
    outcome: String(attempt.outcome),
    capture: String(attempt.capture),
    expectedCalls: typeof attempt.expected_calls === 'number' ? attempt.expected_calls : null,
    calls,
    ...summarizeCalls(calls),
  }
}

export async function waitFor<T>(signal: AbortSignal, read: () => T | undefined | Promise<T | undefined>, intervalMs = 100): Promise<T> {
  for (;;) {
    signal.throwIfAborted()
    const value = await read()
    if (value !== undefined) return value
    await delay(intervalMs, undefined, { signal })
  }
}

export async function findAgyPids(executable: string, signal: AbortSignal, mode: 'coord' | 'any' = 'coord') {
  const res = await runIsolatedCommand('/bin/ps', ['-axo', 'pid=,args='], { signal })
  if (res.exitCode !== 0) return []
  const pids: number[] = []
  for (const line of res.output.split('\n')) {
    const match = /^\s*(\d+)\s+(.+)$/u.exec(line)
    if (!match) continue
    const pid = Number(match[1])
    const args = match[2]!
    if (!Number.isSafeInteger(pid) || pid <= 0 || !args.includes(executable)) continue
    if (mode === 'coord') {
      if (args.includes('--agent ' + zeroToolAgentName)) continue
      if (process.platform === 'darwin' && args.includes('--sandbox')) continue
    }
    pids.push(pid)
  }
  return pids
}

export async function startV8Gateway(config: {
  parentDir: string
  runtime: Runtime
  signal: AbortSignal
  idleMs?: number
  compactThresholdTokens?: number
  projectRoots?: string
}) {
  const dir = await realpath(await mkdtemp(join(config.parentDir, 'gw-')))
  const dataDir = join(dir, 'data')
  const workspace = join(dir, 'workspace')
  const dbPath = join(dataDir, 'gateway.sqlite')
  const vaultKeysPath = join(dataDir, 'vault.keys.json')
  await Promise.all([mkdir(dataDir, { recursive: true, mode: 0o700 }), mkdir(workspace, { recursive: true, mode: 0o700 })])
  await writeFile(vaultKeysPath, JSON.stringify({
    currentKeyId: 'v8', keys: { v8: randomBytes(32).toString('base64') },
  }), { mode: 0o600 })
  const token = randomBytes(32).toString('base64url')

  const coordCalls: { method: string; name?: string; ok?: boolean; turnId?: string; at: number }[] = []
  const promptEvents: { at: number; event: PromptObservation }[] = []
  const negotiatedOffers: { tier: string; mode: string; model: string | null; thoughtLevel: string | null }[] = []

  const routerDiagnostics: Pick<RouterPlatform, 'observe' | 'onNegotiated' | 'observePrompt' | 'onTiming'> = {
    observe(event) {
      coordCalls.push({
        method: event.method,
        ...(event.method === 'tools/call' ? { name: event.name, ok: event.ok, turnId: event.turnId } : {}),
        at: performance.now(),
      })
    },
    onNegotiated({ tier, mode, model, thoughtLevel }) {
      negotiatedOffers.push({ tier, mode, model, thoughtLevel })
    },
    observePrompt(event) {
      promptEvents.push({ at: performance.now(), event })
    },
  }

  const settings = gatewayOptions({
    PATH: process.env.PATH,
    LANG: 'C',
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    HTTP_PROXY: process.env.HTTP_PROXY,
    ALL_PROXY: process.env.ALL_PROXY,
    NO_PROXY: process.env.NO_PROXY,
    https_proxy: process.env.https_proxy,
    http_proxy: process.env.http_proxy,
    all_proxy: process.env.all_proxy,
    no_proxy: process.env.no_proxy,
    HACHIMI_DATABASE: dbPath,
    HACHIMI_DATA_DIR: dataDir,
    HACHIMI_AUTH_TOKEN: token,
    HACHIMI_WORKSPACE: workspace,
    HACHIMI_AGY: config.runtime.executable,
    HACHIMI_AGY_HOME: config.runtime.source,
    HACHIMI_LOCAL_MODE: '1',
    HACHIMI_PORT: '0',
    HACHIMI_WORKBENCH_ATTACHMENTS_VERIFIED: 'true',
    HACHIMI_PROJECT_EXECUTION_VERIFIED: 'true',
    HACHIMI_HEARTBEAT_ENABLED: 'false',
    HACHIMI_REMINDERS_ENABLED: 'false',
    HACHIMI_VAULT_KEYS_PATH: vaultKeysPath,
    HACHIMI_PROJECT_ROOTS: config.projectRoots ?? workspace,
    ...(config.idleMs !== undefined && { HACHIMI_ROUTER_CACHE_IDLE_MS: String(config.idleMs) }),
    ...(config.compactThresholdTokens !== undefined && { HACHIMI_ROUTER_COMPACT_THRESHOLD_TOKENS: String(config.compactThresholdTokens) }),
    ...(process.env.HACHIMI_ROUTER_MODEL && { HACHIMI_ROUTER_MODEL: process.env.HACHIMI_ROUTER_MODEL }),
    ...(process.env.HACHIMI_ROUTER_THOUGHT_LEVEL && { HACHIMI_ROUTER_THOUGHT_LEVEL: process.env.HACHIMI_ROUTER_THOUGHT_LEVEL }),
  })

  const gateway = await createGateway({
    ...settings,
    attachmentsVerified: true,
    projectVerified: true,
    routerDiagnostics,
  })
  const http = createServer(createRestHandler(gateway))

  const previewAt = new Map<string, number>()
  const terminalTasks = new Map<string, TurnV2>()
  const assistantMessagesByTurn = new Map<string, { message: MessageV2; at: number }>()
  const subscription = gateway.subscribe((frame) => {
    if (frame.version !== 2) return
    const now = performance.now()
    if (frame.type === 'reply.preview' && !previewAt.has(frame.turnId)) {
      previewAt.set(frame.turnId, now)
    } else if (frame.type === 'task.updated' && !isActiveTurn(frame.task.executionStatus)) {
      terminalTasks.set(frame.task.id, frame.task)
    } else if (frame.type === 'message.created' && frame.message.role === 'assistant' && frame.message.turnId) {
      assistantMessagesByTurn.set(frame.message.turnId, { message: frame.message, at: now })
    }
  }, 'active', () => true, 2, true)

  let origin = ''
  async function requestJson(path: string, init?: RequestInit) {
    const response = await fetch(origin + path, {
      ...init,
      headers: { Authorization: 'Bearer ' + token, ...init?.headers },
      signal: config.signal,
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`HTTP ${response.status} on ${path}: ${text.slice(0, 200)}`)
    return text ? (JSON.parse(text) as unknown) : null
  }

  try {
    http.listen(0, '127.0.0.1')
    await once(http, 'listening')
    const addr = http.address()
    if (!addr || typeof addr === 'string') throw new Error('v8_http_listen_failed')
    origin = 'http://127.0.0.1:' + addr.port
    await requestJson('/api/v2/capabilities?waitForModels=1')
  } catch (error) {
    subscription.close()
    await new Promise<void>((resolve) => {
      http.close(() => resolve())
      http.closeAllConnections()
    }).catch(() => undefined)
    await gateway.close().catch(() => undefined)
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }

  async function postPrimaryTurn(text: string) {
    const eventOffset = promptEvents.length
    const coordOffset = coordCalls.length
    const startedMs = Date.now()
    const t0 = performance.now()
    const parsed = primaryMessageResponseSchema.parse(await requestJson('/api/primary/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ localId: randomUUID(), text }),
    }))
    const turn = parsed.turn
    if (!turn) throw new Error('primary_turn_not_admitted')
    const settledTask = await waitFor(config.signal, async () => {
      const done = terminalTasks.get(turn.id)
      if (done) return done
      const { tasks } = primaryTasksResponseSchema.parse(await requestJson('/api/primary/tasks?limit=50'))
      const found = tasks.find((entry) => entry.id === turn.id)
      return found && !isActiveTurn(found.executionStatus) ? found : undefined
    }, 100)
    const finishedAt = performance.now()
    const usage = await waitFor(AbortSignal.any([config.signal, AbortSignal.timeout(5_000)]), () => {
      const recordUsage = readAttemptUsage(dbPath, { turnId: turn.id })
      return recordUsage && recordUsage.outcome !== 'pending' ? recordUsage : undefined
    }, 50).catch(() => readAttemptUsage(dbPath, { turnId: turn.id }))

    const firstPreview = previewAt.get(turn.id)
    const assistant = assistantMessagesByTurn.get(turn.id)
    const replyText = assistant?.message.text ?? (() => {
      using db = openDatabase(dbPath)
      const row = db.prepare("SELECT text FROM messages WHERE turn_id = ? AND role = 'assistant' ORDER BY seq DESC LIMIT 1").get(turn.id)
      return typeof row?.text === 'string' ? row.text : ''
    })()
    const rawTurnEvents = promptEvents.slice(eventOffset)
    const coordStartEntry = rawTurnEvents.find(({ event }) => event.kind === 'start' && event.mode === 'coord')
    const turnEvents = rawTurnEvents.map(({ event }) => event)
    const isCoordEvent = (event: PromptObservation) => !('mode' in event) || event.mode === undefined || event.mode === 'coord'
    const sessionEvents = turnEvents.filter((event): event is Extract<PromptObservation, { kind: 'session' }> =>
      event.kind === 'session' && isCoordEvent(event))
    const negotiatedEvent = turnEvents.find((event): event is Extract<PromptObservation, { kind: 'negotiated' }> =>
      event.kind === 'negotiated' && isCoordEvent(event))
    const turnCoordCalls = coordCalls.slice(coordOffset)
    const decision = (() => {
      using db = openDatabase(dbPath)
      return readRouterDecision(db, turn.id)
    })()
    const firstAt = firstPreview ?? assistant?.at ?? finishedAt
    const endToEndTtftMs = firstAt - t0
    const routerTtftMs = coordStartEntry ? firstAt - coordStartEntry.at : endToEndTtftMs
    const batchingWaitMs = coordStartEntry ? coordStartEntry.at - t0 : null

    return {
      turn: settledTask,
      message: parsed.message,
      startedMs,
      ttftMs: routerTtftMs,
      routerTtftMs,
      endToEndTtftMs,
      batchingWaitMs,
      hasReplyPreview: firstPreview !== undefined,
      totalMs: finishedAt - t0,
      sessionSetupMs: negotiatedEvent?.setupMs ?? null,
      sessionEvents: sessionEvents as ObservedRouterSession[],
      coordCalls: turnCoordCalls,
      decision: typeof decision?.committed_action === 'string' ? decision.committed_action : null,
      replyText,
      usage,
    }
  }

  async function close() {
    subscription.close()
    try {
      await new Promise<void>((resolve) => {
        http.close(() => resolve())
        http.closeAllConnections()
      })
    } finally {
      await gateway.close()
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  return {
    dir, dbPath, gateway, requestJson, postPrimaryTurn, promptEvents, coordCalls, negotiatedOffers,
    terminalTasks, assistantMessagesByTurn, close,
  }
}

export async function runBaselinePerTurnResume(options: {
  parentDir: string
  runtime: Runtime
  prompts: readonly string[]
  model: string | null
  thoughtLevel: string | null
  signal: AbortSignal
}) {
  const dir = await realpath(await mkdtemp(join(options.parentDir, 'baseline-')))
  const key = randomBytes(32).toString('hex')
  const macMode = process.platform === 'darwin'
  const coordEvents: { event: Parameters<RouterCoordObserver>[0]; at: number }[] = []
  const coord = await createRouterCoordServer({
    proxyKey: key,
    localMode: macMode,
    observe: (event) => coordEvents.push({ event, at: performance.now() }),
  })
  const mac = macMode ? await macRouterProfile({
    dataDir: dir, sourceHome: options.runtime.source, executable: options.runtime.executable,
    port: coord.port, proxyKey: key,
  }) : undefined
  const cwd = mac?.cwd ?? await prepareRouterCwd(dir)
  const routerBody = readRouterPromptBody()
  let sessionId: string | undefined
  let previousHome: string | undefined
  let negotiatedModel = options.model ?? undefined
  let negotiatedThought = options.thoughtLevel && options.thoughtLevel.length > 0 ? options.thoughtLevel : undefined

  const turns: {
    turnIndex: number
    processStartMs: number
    resumeAndMcpMs: number
    mcpFirstRequestOffsetMs: number | null
    mcpToolsListedOffsetMs: number | null
    sessionSetupMs: number
    ttftMs: number
    totalMs: number
    replyLen: number
    toolsCalled: string[]
    resumed: boolean
  }[] = []

  try {
    for (let index = 0; index < options.prompts.length; index++) {
      process.stderr.write(`[V8] Check 1 baseline turn ${index + 1}/${options.prompts.length}\n`)
      for (let attempt = 0; attempt < (index === 0 ? 2 : 1); attempt++) {
        using memDb = openDatabase(':memory:')
        const task = claimProbeTurn(memDb, 'router')
        const turnController = new AbortController()
        const turnSignal = AbortSignal.any([options.signal, turnController.signal])
        const tools = createRouterTools(memDb, task, {
          signal: turnSignal, maxSettledOrder: 0, opening: () => '', onMutation: () => {},
        })
        const issued = coord.issue(task, turnSignal, tools.live, tools.tool, () => turnController.abort())
        const turnHome = join(dir, 'turn-' + index + (attempt > 0 ? '-retry-' + attempt : ''))
        if (!macMode) {
          const baseHome = await options.runtime.home('baseline-linux-' + index + '-' + attempt)
          await mkdir(join(baseHome, '.gemini/config/agents'), { recursive: true, mode: 0o700 })
          await writeFile(join(baseHome, '.gemini/config/agents/hachimi-router.md'), readRouterAgentProfile(), { mode: 0o400 })
          await writeFile(join(baseHome, '.gemini/config/hooks.json'), routerHooksConfig(realpathSync(process.execPath), routerGatePath()), { mode: 0o400 })
          await cp(baseHome, turnHome, { recursive: true })
        }
        if (previousHome && sessionId) {
          const prevConv = join(agyCliDir(previousHome), 'conversations')
          const nextConv = join(agyCliDir(turnHome), 'conversations')
          await mkdir(nextConv, { recursive: true, mode: 0o700 })
          for (const suffix of ['.db', '.db-wal', '.db-shm']) {
            const src = join(prevConv, sessionId + suffix)
            await cp(src, join(nextConv, sessionId + suffix)).catch((error: unknown) => {
              if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
            })
          }
        }
        const launch = mac ? await mac.prepare(turnHome, 'coord') : {
          executable: options.runtime.executable,
          args: routerLaunchArgs('coord'),
          cwd,
          home: turnHome,
        }

        const coordOffset = coordEvents.length
        let firstChunkAt: number | undefined
        let replyText = ''
        const t0 = performance.now()
        const child = launchAcpProcess(launch, process.platform === 'linux')
        const client = connectAcpClient(child, {
          onUpdate(update) {
            if (update.type === 'agent_message_chunk' && update.text.length > 0) {
              firstChunkAt ??= performance.now()
              replyText += update.text
            }
          },
          async onPermission(request) {
            const option = request.options.find(({ kind }) => kind === 'allow_once')
            if (option && typeof request.toolCall.name === 'string' && routerToolName.test(request.toolCall.name)) {
              return { outcome: 'selected', optionId: option.optionId }
            }
            return { outcome: 'cancelled' }
          },
        })
        let retried = false
        try {
          await client.initialize(AbortSignal.any([turnSignal, AbortSignal.timeout(15_000)]))
          const initDoneAt = performance.now()
          const setupConfig = {
            signal: turnSignal,
            requireMode: false,
            mcpServers: [issued.server],
            systemPromptAppend: routerBody,
            requireSystemPromptAppend: true,
            model: negotiatedModel,
            thoughtLevel: negotiatedThought,
          }
          const offer = sessionId
            ? await client.resumeSession(sessionId, cwd, setupConfig)
            : await client.newSession(cwd, setupConfig)
          if (index === 0 && attempt === 0 && !offer.model) {
            process.stderr.write('[V8] Check 1 baseline turn 1 unreported model, retrying once...\n')
            retried = true
            continue
          }
          sessionId ??= offer.sessionId
          if (index === 0) {
            negotiatedModel ??= offer.model ?? undefined
            if (!negotiatedThought && offer.thoughtLevel) negotiatedThought = offer.thoughtLevel
          }
          const sessionReadyAt = performance.now()
          const promptRes = await client.prompt(sessionId, [{ type: 'text', text: options.prompts[index]! }])
          if (promptRes.stopReason !== 'end_turn') throw new Error('baseline_stop_reason_' + promptRes.stopReason)
          const endAt = performance.now()
          const turnCoord = coordEvents.slice(coordOffset)
          const mcpFirstAt = turnCoord.find(({ event }) => event.method === 'initialize' || event.method === 'tools/list')?.at
          const mcpListedAt = turnCoord.find(({ event }) => event.method === 'tools/list')?.at
          const setupEnd = mcpListedAt !== undefined ? Math.max(sessionReadyAt, mcpListedAt) : sessionReadyAt
          turns.push({
            turnIndex: index + 1,
            processStartMs: round(initDoneAt - t0) ?? 0,
            resumeAndMcpMs: round(setupEnd - initDoneAt) ?? 0,
            mcpFirstRequestOffsetMs: mcpFirstAt !== undefined ? round(mcpFirstAt - initDoneAt) : null,
            mcpToolsListedOffsetMs: mcpListedAt !== undefined ? round(mcpListedAt - initDoneAt) : null,
            sessionSetupMs: round(setupEnd - t0) ?? 0,
            ttftMs: round((firstChunkAt ?? endAt) - t0) ?? 0,
            totalMs: round(endAt - t0) ?? 0,
            replyLen: replyText.length,
            toolsCalled: turnCoord.flatMap(({ event }) => event.method === 'tools/call' ? [event.name] : []),
            resumed: index > 0,
          })
          previousHome = turnHome
        } finally {
          turnController.abort()
          await issued.drain().catch(() => undefined)
          client.close()
          await child.stop().catch(() => undefined)
        }
        if (!retried) break
      }
    }
    const turns2to10Ttft = turns.slice(1).map((t) => t.ttftMs)
    const turns2to10Setup = turns.slice(1).map((t) => t.sessionSetupMs)
    const turns2to10ProcessStart = turns.slice(1).map((t) => t.processStartMs)
    const turns2to10ResumeMcp = turns.slice(1).map((t) => t.resumeAndMcpMs)
    return {
      status: turns.length === options.prompts.length ? 'ok' : 'partial',
      model: negotiatedModel ?? null,
      thoughtLevel: negotiatedThought ?? null,
      turns,
      turns2to10: {
        ttftMs: { p50: round(percentile(turns2to10Ttft, 0.5)), p95: round(percentile(turns2to10Ttft, 0.95)) },
        sessionSetupMs: { p50: round(percentile(turns2to10Setup, 0.5)), p95: round(percentile(turns2to10Setup, 0.95)) },
        processStartMs: { p50: round(percentile(turns2to10ProcessStart, 0.5)), p95: round(percentile(turns2to10ProcessStart, 0.95)) },
        resumeAndMcpMs: { p50: round(percentile(turns2to10ResumeMcp, 0.5)), p95: round(percentile(turns2to10ResumeMcp, 0.95)) },
      },
    }
  } finally {
    await mac?.cleanup().catch(() => undefined)
    await coord.close().catch(() => undefined)
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}
