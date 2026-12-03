import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { agyCliDir, routerTokenName } from '../../../apps/server/src/acp/router-credentials.ts'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  isActiveTurn, primaryMessageResponseSchema, primaryTasksResponseSchema,
} from '@hachimi/protocol'
import type { MessageV2, TurnV2 } from '@hachimi/protocol'
import type { PromptObservation } from '../../../apps/server/src/acp/prompt-observer.ts'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { readRouterDecision } from '../../../apps/server/src/db/router-decisions.ts'
import { createRestHandler } from '../../../apps/server/src/http/rest.ts'
import { createGateway, gatewayOptions } from '../../../apps/server/src/services/gateway.ts'
import type { RouterPlatform } from '../../../apps/server/src/services/gateway-router.ts'
import { observeLauncher } from './session-cache-v8-wire.ts'
import { cleanupExperiment, snapshotDatabase } from './session-cache-v8-evidence.ts'
import type { Experiment } from './session-cache-v8-evidence.ts'
import type { Runtime } from './session-cache-runtime.ts'

export type CheckStatus = '通过' | '失败' | '无法判定'
export type ObservedRouterSession = { path?: 'new' | 'resume' | 'load' | 'hot'; sessionId: string; processGeneration: number }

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

type UsageCallRow = {
  id: number
  rowid: number | null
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
  const denominator = (inputTotal ?? 0) + unmeasuredKnownInput
  const cacheHitRateLowerBound = unmeasuredNullInput === 0 && denominator > 0 ? (cacheRead ?? 0) / denominator : null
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
    SELECT id, gen_rowid, evidence, model, input_total, input_miss, cache_read, output_tokens, pair_status
    FROM usage_calls WHERE attempt_id = ? ORDER BY coalesce(gen_rowid, 0) ASC, id ASC
  `).all(attemptId).map((row) => ({
    id: Number(row.id),
    rowid: typeof row.gen_rowid === 'number' ? row.gen_rowid : null,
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
    signal.throwIfAborted()
    if (value) return value
    await delay(intervalMs, undefined, { signal })
  }
}

export async function startV8Gateway(config: Experiment & {
  idleMs?: number
  compactThresholdTokens?: number
  projectRoots?: string
}) {
  const dir = await realpath(await mkdtemp(join(config.parentDir, 'gw-')))
  const dataDir = await mkdtemp(join(config.runtime.root, 'gateway-data-'))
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

  config.measurements['offers-' + basename(config.evidenceDir)] = negotiatedOffers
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

  const authSource = await config.runtime.home(basename(dataDir) + '/source-home')
  if (process.platform === 'darwin' && !existsSync(join(agyCliDir(authSource), routerTokenName)) &&
      existsSync(join(authSource, 'Library/Keychains'))) {
    // Keychain-only identity checks lstat(Keychains). Resolve its parent as
    // in the real source HOME. The launcher only mounts Keychains/Preferences.
    await rm(join(authSource, 'Library'), { recursive: true })
    await symlink(join(config.runtime.source, 'Library'), join(authSource, 'Library'))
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
    HACHIMI_AGY_HOME: authSource,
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

  const trace = observeLauncher(dataDir)
  const gateway = await createGateway({
    ...settings,
    attachmentsVerified: true,
    projectVerified: true,
    routerDiagnostics,
  }).catch(async error => {
    try { if (existsSync(dbPath)) await snapshotDatabase(dbPath, config.evidenceDir) }
    finally {
      trace.close()
      await cleanupExperiment(dir, dataDir, config.keep)
    }
    throw error
  })
  const received = new Map<string, number>()
  const handler = createRestHandler(gateway)
  const http = createServer((req, res) => {
    const id = req.headers['x-v8-request-id']
    if (typeof id === 'string') received.set(id, performance.now())
    void handler(req, res)
  })

  const visibleAt = new Map<string, number>()
  const terminalTasks = new Map<string, TurnV2>()
  const assistantMessagesByTurn = new Map<string, { message: MessageV2; at: number }>()
  const subscription = gateway.subscribe((frame) => {
    if (frame.version !== 2) return
    const now = performance.now()
    if (frame.type === 'reply.preview' && frame.text.trim() && !visibleAt.has(frame.turnId)) {
      visibleAt.set(frame.turnId, now)
    } else if (frame.type === 'task.updated' && !isActiveTurn(frame.task.executionStatus)) {
      terminalTasks.set(frame.task.id, frame.task)
    } else if (frame.type === 'message.created' && frame.message.role === 'assistant' && frame.message.turnId) {
      if (frame.message.text.trim() && !visibleAt.has(frame.message.turnId)) visibleAt.set(frame.message.turnId, now)
      assistantMessagesByTurn.set(frame.message.turnId, { message: frame.message, at: now })
    }
  }, 'active', () => true, 2, true)

  let origin = ''
  async function requestRaw(path: string, init?: RequestInit) {
    const response = await fetch(origin + path, {
      ...init,
      headers: { Authorization: 'Bearer ' + token, ...init?.headers },
      signal: config.signal,
    })
    const text = await response.text()
    return { status: response.status, body: text }
  }

  async function requestJson(path: string, init?: RequestInit) {
    const { status, body } = await requestRaw(path, init)
    if (status < 200 || status >= 300) throw new Error(`HTTP ${status} on ${path}: ${body.slice(0, 200)}`)
    return body ? (JSON.parse(body) as unknown) : null
  }

  try {
    http.listen(0, '127.0.0.1')
    await once(http, 'listening')
    const addr = http.address()
    if (!addr || typeof addr === 'string') throw new Error('v8_http_listen_failed')
    origin = 'http://127.0.0.1:' + addr.port
    await requestJson('/api/v2/capabilities?waitForModels=1')
  } catch (error) {
    await close()
    throw error
  }

  async function postPrimaryTurn(text: string) {
    const eventOffset = promptEvents.length
    const coordOffset = coordCalls.length
    const startedMs = Date.now()
    const localId = randomUUID()
    const parsed = primaryMessageResponseSchema.parse(await requestJson('/api/primary/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-v8-request-id': localId },
      body: JSON.stringify({ localId, text }),
    }))
    const t0 = received.get(localId)!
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
      const recordUsage = readAttemptUsage(dbPath, { turnId: turn.id, origin: 'router_coord' })
      return recordUsage && recordUsage.outcome !== 'pending' ? recordUsage : undefined
    }, 50).catch(() => readAttemptUsage(dbPath, { turnId: turn.id, origin: 'router_coord' }))

    const firstVisible = visibleAt.get(turn.id)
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
    const negotiatedEvents = turnEvents.filter((event): event is Extract<PromptObservation, { kind: 'negotiated' }> =>
      event.kind === 'negotiated' && isCoordEvent(event))
    const negotiatedEvent = negotiatedEvents[0]
    const turnCoordCalls = coordCalls.slice(coordOffset)
    const decision = (() => {
      using db = openDatabase(dbPath)
      return readRouterDecision(db, turn.id)
    })()
    const wire = trace.prompts.find(p => p.sessionId === usage?.acpSessionId && !p.compact && p.startedAt >= t0)
    const acpMs = wire?.firstTextAt == null ? null : wire.firstTextAt - t0
    const visibleMs = firstVisible === undefined ? null : firstVisible - t0
    return {
      turn: settledTask, message: parsed.message, startedMs, receivedAt: t0, wire,
      acpMs, visibleMs, offer: negotiatedEvent?.offer,
      batchingWaitMs: coordStartEntry ? coordStartEntry.at - t0 : null,
      totalMs: finishedAt - t0,
      sessionSetupMs: negotiatedEvent?.setupMs ?? null,
      negotiatedAt: rawTurnEvents.find(entry => entry.event === negotiatedEvent)?.at ?? null,
      sessionEvents: sessionEvents as ObservedRouterSession[],
      negotiatedGenerations: negotiatedEvents.map(e => e.processGeneration),
      coordCalls: turnCoordCalls,
      decision: typeof decision?.committed_action === 'string' ? decision.committed_action : null,
      replyText,
      usage,
    }
  }

  async function close() {
    try { await snapshotDatabase(dbPath, config.evidenceDir) }
    finally {
      try {
        subscription.close()
        await new Promise<void>((resolve) => {
          http.close(() => resolve())
          http.closeAllConnections()
        })
        await gateway.close()
      } finally {
        trace.close()
        await cleanupExperiment(dir, dataDir, config.keep)
      }
    }
  }

  return {
    dir, dataDir, dbPath, gateway, requestRaw, requestJson, postPrimaryTurn, promptEvents, coordCalls, negotiatedOffers,
    terminalTasks, assistantMessagesByTurn, received, trace, close,
  }
}
export type Gateway = Awaited<ReturnType<typeof startV8Gateway>>

export async function withGateway<T>(config: Parameters<typeof startV8Gateway>[0], run: (gw: Gateway) => Promise<T>) {
  const gw = await startV8Gateway(config)
  try { return await run(gw) }
  finally { await gw.close() }
}

export const jsonPost = (body: object): RequestInit => ({
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
})

// End polling as soon as the operation settles. Join both requests before
// closing their gateway, including on timeout or an HTTP rejection.
export async function duringPrompt<T, U, V>(signal: AbortSignal, operation: Promise<T>,
  observe: () => U | undefined, act: (observed: U) => Promise<V>): Promise<[T, V]> {
  const done = new AbortController()
  const watched = operation.finally(() => done.abort(new Error('v8_prompt_window_closed')))
  const inFlight = waitFor(AbortSignal.any([signal, done.signal]), observe, 10).then(act)
  const [first, second] = await Promise.allSettled([watched, inFlight])
  if (first.status === 'rejected') throw first.reason
  if (second.status === 'rejected') throw second.reason
  return [first.value, second.value]
}
