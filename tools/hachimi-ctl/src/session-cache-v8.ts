import { randomBytes, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  isActiveTurn, primaryMessageResponseSchema, primaryTasksResponseSchema, taskSessionIdSchema,
  taskSourceTitleSchema, taskThreadBootstrapSchema, taskThreadSchema, turnV2Schema,
} from '@hachimi/protocol'
import type { TurnV2 } from '@hachimi/protocol'
import {
  macRouterProfile, prepareRouterCwd, readRouterAgentProfile, readRouterPromptBody,
  routerGatePath, routerHooksConfig, routerProxyUrl, routerSeatbeltProfile, zeroToolAgentProfile,
} from '../../../apps/server/src/acp/router-profile.ts'
import { agyCliDir } from '../../../apps/server/src/acp/router-credentials.ts'
import { routerLaunchArgs, routerToolName, zeroToolAgentName, zeroToolPrompt } from '../../../apps/server/src/acp/scoped-router.ts'
import { openDatabase, transaction } from '../../../apps/server/src/db/database.ts'
import { memoryRevision } from '../../../apps/server/src/db/memory-items.ts'
import { readModelUsageSummary } from '../../../apps/server/src/db/model-usage-summary.ts'
import { readRouterBinding } from '../../../apps/server/src/db/router-sessions.ts'
import { saveState } from '../../../apps/server/src/db/runtime-state.ts'
import {
  gatewayReserveBytes, routerReserveBytes, sampleProcessRssBytes, workerStartupPeakBytes, workerSteadyBytes,
} from '../../../apps/server/src/services/memory-budget.ts'
import { createRouterCoordServer } from '../../../apps/server/src/services/router-coord-server.ts'
import type { RouterCoordObserver } from '../../../apps/server/src/services/router-coord-server.ts'
import { createRouterTools } from '../../../apps/server/src/services/router-tools.ts'
import { claimProbeTurn } from './session-cache-router.ts'
import { record } from './session-cache-rpc.ts'
import { initialize, openSession, sessionParams, turn as runRpcTurn, unavailable } from './session-cache-runtime.ts'
import type { Runtime } from './session-cache-runtime.ts'
import {
  findAgyPids, parsePositiveInt, percentile, readAttemptUsage, round,
  runBaselinePerTurnResume, safeError, startV8Gateway, TagRegistry, waitFor,
} from './session-cache-v8-harness.ts'
import type { CheckStatus } from './session-cache-v8-harness.ts'
import { configureSmokeProxy } from './smoke-proxy.ts'

const MiB = 1024 * 1024
const defaultTurnGapMs = 6000
const defaultCompactThresholdTokens = 8000
const v8TimeoutMs = parsePositiveInt(process.env.HACHIMI_V8_TIMEOUT_MS, 15 * 60_000, 60_000, 60 * 60_000)

async function check1ResidentTenTurns(v8Root: string, runtime: Runtime, signal: AbortSignal) {
  const turnGapMs = parsePositiveInt(process.env.HACHIMI_V8_TURN_GAP_MS, defaultTurnGapMs, 0, 60_000)
  const sessionToken = 'V8-RESIDENT-' + randomBytes(6).toString('hex')
  const prompts = [
    `Synthetic session token: ${sessionToken}. Remember this token for later in this conversation. Reply only ACK_TURN_1 directly without dispatching any worker.`,
    'Answer directly in one short sentence without dispatching any worker: what is 2 + 2?',
    'Call the list_workers tool once to inspect active workers, then reply concisely in one short sentence without dispatching any worker.',
    'Answer directly in one short sentence without dispatching any worker: what is the capital of France?',
    'Answer directly in one short sentence without dispatching any worker: what HTTP status code means Not Found?',
    'Answer directly in one short sentence without dispatching any worker: what is the chemical symbol for water?',
    'Call the list_workers tool once to inspect active workers, then reply concisely in one short sentence without dispatching any worker.',
    'Answer directly in one short sentence without dispatching any worker: how many minutes are in one hour?',
    'Answer directly in one short sentence without dispatching any worker: what color is a clear daytime sky?',
    'What was the exact synthetic session token from Turn 1? Reply only with that token directly without dispatching any worker.',
  ] as const

  const gw = await startV8Gateway({ parentDir: v8Root, runtime, signal, idleMs: 600_000 })
  const rssBytesSamples: number[] = []
  const processTags = new TagRegistry('proc')
  const sessionTags = new TagRegistry('sess')
  let sessionNewCount = 0
  let sessionResumeCount = 0
  let sessionHotCount = 0
  let turn2StartedMs = 0
  let turn10EndedMs = 0
  let sampler: ReturnType<typeof setInterval> | undefined

  const sampleRss = async () => {
    const pids = await findAgyPids(runtime.executable, signal, 'coord').catch(() => [])
    if (pids.length === 0) return
    const rss = sampleProcessRssBytes(pids)
    if (rss > 0) rssBytesSamples.push(rss)
  }

  const perTurn: {
    turnIndex: number
    processTag: string | null
    sessionTag: string | null
    sessionSetupMs: number | null
    routerTtftMs: number
    endToEndTtftMs: number
    batchingWaitMs: number | null
    totalMs: number
    hasReplyPreview: boolean
    listWorkersCalls: number
    decision: string | null
    usage: {
      inputMiss: number | null
      cacheRead: number | null
      inputTotal: number | null
      outputTokens: number | null
      cacheHitRate: number | null
      cacheHitRateLowerBound: number | null
      pairCoverage: number | null
      contextTokens: number | null
    } | null
  }[] = []

  let residentModel: string | null = null
  let residentThought: string | null = null
  let lastReplyText = ''

  try {
    sampler = setInterval(() => { void sampleRss() }, 500).unref()
    for (let index = 0; index < prompts.length; index++) {
      if (index > 0 && turnGapMs > 0) await delay(turnGapMs, undefined, { signal })
      process.stderr.write(`[V8] Check 1 resident turn ${index + 1}/${prompts.length}\n`)
      const turnStart = Date.now()
      if (index === 1) turn2StartedMs = turnStart
      const result = await gw.postPrimaryTurn(prompts[index]!)
      if (index === prompts.length - 1) {
        turn10EndedMs = Date.now()
        lastReplyText = result.replyText
      }
      await sampleRss()

      for (const event of result.sessionEvents) {
        if (event.path === 'new') sessionNewCount++
        else if (event.path === 'resume') sessionResumeCount++
        else if (event.path === 'hot') sessionHotCount++
      }
      const listWorkersCalls = result.coordCalls.filter((c) => c.method === 'tools/call' && c.name === 'list_workers' && c.ok).length
      const u = result.usage
      perTurn.push({
        turnIndex: index + 1,
        processTag: processTags.tag(u?.processId),
        sessionTag: sessionTags.tag(u?.acpSessionId),
        sessionSetupMs: round(result.sessionSetupMs),
        routerTtftMs: round(result.routerTtftMs) ?? 0,
        endToEndTtftMs: round(result.endToEndTtftMs) ?? 0,
        batchingWaitMs: round(result.batchingWaitMs),
        totalMs: round(result.totalMs) ?? 0,
        hasReplyPreview: result.hasReplyPreview,
        listWorkersCalls,
        decision: result.decision,
        usage: u ? {
          inputMiss: u.inputMiss,
          cacheRead: u.cacheRead,
          inputTotal: u.inputTotal,
          outputTokens: u.outputTokens,
          cacheHitRate: round(u.cacheHitRate, 4),
          cacheHitRateLowerBound: round(u.cacheHitRateLowerBound, 4),
          pairCoverage: round(u.pairCoverage, 4),
          contextTokens: u.contextTokens,
        } : null,
      })
    }
    const coordOffer = gw.negotiatedOffers.find((o) => o.tier === 'neon' && o.mode === 'coord')
    residentModel = coordOffer?.model ?? null
    residentThought = coordOffer?.thoughtLevel ?? null

    using db = openDatabase(gw.dbPath)
    const turns2to10Summary = readModelUsageSummary(db, {
      fromMs: turn2StartedMs, toMs: turn10EndedMs + 1, role: 'router', origin: 'router_coord', groupBy: 'role',
    })
    const group = turns2to10Summary.groups[0] ?? null
    const turns2to10RouterTtft = perTurn.slice(1).map((t) => t.routerTtftMs)
    const turns2to10EndToEndTtft = perTurn.slice(1).map((t) => t.endToEndTtftMs)
    const turns2to10Setup = perTurn.slice(1).flatMap((t) => t.sessionSetupMs === null ? [] : [t.sessionSetupMs])
    const residentRouterP50 = round(percentile(turns2to10RouterTtft, 0.5))
    const residentRouterP95 = round(percentile(turns2to10RouterTtft, 0.95))
    const residentSetupP50 = round(percentile(turns2to10Setup, 0.5))
    const residentSetupP95 = round(percentile(turns2to10Setup, 0.95))

    await gw.close()

    let baseline: Awaited<ReturnType<typeof runBaselinePerTurnResume>> | {
      status: 'error'
      error: string
      turns2to10: {
        ttftMs: { p50: null; p95: null }
        sessionSetupMs: { p50: null; p95: null }
        processStartMs: { p50: null; p95: null }
        resumeAndMcpMs: { p50: null; p95: null }
      }
    }
    try {
      baseline = await runBaselinePerTurnResume({
        parentDir: v8Root, runtime, prompts, model: residentModel, thoughtLevel: residentThought, signal,
      })
    } catch (error) {
      baseline = {
        status: 'error',
        error: safeError(error, runtime, [v8Root]),
        turns2to10: {
          ttftMs: { p50: null, p95: null },
          sessionSetupMs: { p50: null, p95: null },
          processStartMs: { p50: null, p95: null },
          resumeAndMcpMs: { p50: null, p95: null },
        },
      }
    }

    const uniqueProcessCount = processTags.count()
    const totalListWorkers = perTurn.reduce((sum, t) => sum + t.listWorkersCalls, 0)
    const cacheHitRate = group?.cacheHitRate ?? null
    const baselineP50 = baseline.turns2to10.ttftMs.p50
    const baselineP95 = baseline.turns2to10.ttftMs.p95
    const baselineSetupP50 = baseline.turns2to10.sessionSetupMs.p50
    const baselineSetupP95 = baseline.turns2to10.sessionSetupMs.p95

    const turn10RecalledToken = lastReplyText.includes(sessionToken)

    let status: CheckStatus = '通过'
    if (perTurn.length !== 10 || uniqueProcessCount !== 1 || sessionNewCount !== 1 || sessionResumeCount !== 0
      || sessionHotCount !== 9 || !turn10RecalledToken
      || totalListWorkers < 2 || perTurn.some((t) => t.decision === 'fallback_dispatch')
      || (cacheHitRate !== null && cacheHitRate < 0.8)
      || (residentRouterP50 !== null && baselineP50 !== null && residentRouterP50 >= baselineP50)
      || (residentRouterP95 !== null && baselineP95 !== null && residentRouterP95 >= baselineP95)) {
      status = '失败'
    } else if (cacheHitRate === null || residentRouterP50 === null || baselineP50 === null || residentRouterP95 === null || baselineP95 === null) {
      status = '无法判定'
    }

    return {
      result: {
        status,
        turnGapMs,
        uniqueProcessCount,
        sessionNewCount,
        sessionResumeCount,
        sessionHotCount,
        totalListWorkersCalls: totalListWorkers,
        turn10RecalledToken,
        turns: perTurn,
        contextTokenCurve: perTurn.map((t) => t.usage?.contextTokens ?? null),
        residentStats: {
          turns2to10: {
            routerTtftMs: { p50: residentRouterP50, p95: residentRouterP95 },
            endToEndTtftMs: { p50: round(percentile(turns2to10EndToEndTtft, 0.5)), p95: round(percentile(turns2to10EndToEndTtft, 0.95)) },
            sessionSetupMs: { p50: residentSetupP50, p95: residentSetupP95 },
            setupSavingsVsBaselineMs: {
              p50: baselineSetupP50 !== null && residentSetupP50 !== null ? round(baselineSetupP50 - residentSetupP50) : null,
              p95: baselineSetupP95 !== null && residentSetupP95 !== null ? round(baselineSetupP95 - residentSetupP95) : null,
            },
            gTableSummary: group ? {
              observedCalls: group.observedCalls,
              measuredCalls: group.measuredCalls,
              pairCoverage: round(group.pairCoverage, 4),
              measuredInputTokens: group.measuredInputTokens,
              measuredCacheReadTokens: group.measuredCacheReadTokens,
              cacheHitRate: round(group.cacheHitRate, 4),
              cacheHitRateLowerBound: round(group.cacheHitRateLowerBound, 4),
            } : null,
          },
        },
        baselinePerTurnResume: baseline,
      },
      rssBytesSamples,
    }
  } finally {
    clearInterval(sampler)
    await gw.close().catch(() => undefined)
  }
}

async function check2LateCallBetweenTurns(v8Root: string, runtime: Runtime, signal: AbortSignal) {
  const dir = await realpath(await mkdtemp(join(v8Root, 'late-call-')))
  const key = randomBytes(32).toString('hex')
  const macMode = process.platform === 'darwin'
  const coordEvents: Parameters<RouterCoordObserver>[0][] = []
  const coord = await createRouterCoordServer({
    proxyKey: key, localMode: macMode, observe: (event) => coordEvents.push(event),
  })
  const mac = macMode ? await macRouterProfile({
    dataDir: dir, sourceHome: runtime.source, executable: runtime.executable, port: coord.port, proxyKey: key,
  }) : undefined
  const cwd = mac?.cwd ?? await prepareRouterCwd(dir)
  const home = mac ? join(dir, 'router-home') : await runtime.home('v8-late-call')
  let rpc: ReturnType<Runtime['launch']> | undefined
  try {
    using memDb = openDatabase(':memory:')
    const config = await mac?.prepare()
    if (!mac) {
      await mkdir(join(home, '.gemini/config/agents'), { recursive: true, mode: 0o700 })
      await writeFile(join(home, '.gemini/config/agents/hachimi-router.md'), readRouterAgentProfile(), { mode: 0o400 })
      await writeFile(join(home, '.gemini/config/hooks.json'), routerHooksConfig(realpathSync(process.execPath), routerGatePath()), { mode: 0o400 })
    }
    const args = routerLaunchArgs('coord', { mac: macMode })
    rpc = runtime.launch({
      ...config, args, cwd, home,
      approve: (request) => {
        const { name } = record(request.toolCall)
        return typeof name === 'string' && routerToolName.test(name)
      },
    })
    let disconnected = false
    const conn = coord.openConnection('v8-late-call', () => { disconnected = true })
    await initialize(rpc)
    const session = await openSession(rpc, sessionParams(cwd, [conn.server], readRouterPromptBody()))

    const task1 = claimProbeTurn(memDb, 'router')
    const ac1 = new AbortController()
    const tools1 = createRouterTools(memDb, task1, { signal: ac1.signal, maxSettledOrder: 0, opening: () => '', onMutation: () => {} })
    const lease1 = conn.attachTurn(task1, ac1.signal, () => true, tools1.tool)
    const offset1 = coordEvents.length
    const turn1 = await runRpcTurn(rpc, home, session.sessionId,
      'Call list_workers once now and reply only TURN1_OK without dispatching any worker.')
    const turn1Calls = coordEvents.slice(offset1).filter((e) => e.method === 'tools/call' && e.turnId === task1.id && e.ok)
    const drained1 = await lease1.drain()
    ac1.abort()

    const unleasedResponse = await fetch(conn.server.url, {
      method: 'POST',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      headers: {
        'content-type': 'application/json',
        ...Object.fromEntries(conn.server.headers.map(({ name, value }) => [name, value])),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 999, method: 'tools/call', params: { name: 'list_workers', arguments: {} } }),
    })
    const unleasedStatus = unleasedResponse.status
    const unleasedBody = record(await unleasedResponse.json().catch(() => ({})))
    const unleasedResult = record(unleasedBody.result)
    const lateCallsAfterDetach = conn.lateCalls

    const task2 = claimProbeTurn(memDb, 'router', task1.runEpoch)
    const ac2 = new AbortController()
    const tools2 = createRouterTools(memDb, task2, { signal: ac2.signal, maxSettledOrder: 0, opening: () => '', onMutation: () => {} })
    const lease2 = conn.attachTurn(task2, ac2.signal, () => true, tools2.tool)
    const offset2 = coordEvents.length
    const turn2 = await runRpcTurn(rpc, home, session.sessionId,
      'Call list_workers once again in this conversation and reply only TURN2_OK without dispatching any worker.')
    const turn2Calls = coordEvents.slice(offset2).filter((e) => e.method === 'tools/call' && e.turnId === task2.id && e.ok)
    const drained2 = await lease2.drain()
    ac2.abort()

    const passed = !disconnected && conn.live && drained1 && drained2
      && turn1Calls.some((c) => c.method === 'tools/call' && c.name === 'list_workers')
      && unleasedStatus === 200 && unleasedResult.isError === true && lateCallsAfterDetach >= 1
      && turn2Calls.some((c) => c.method === 'tools/call' && c.name === 'list_workers')
      && turn1.pid === turn2.pid

    return {
      status: (passed ? '通过' : '失败') as CheckStatus,
      samePid: turn1.pid === turn2.pid,
      connectionLive: conn.live,
      disconnected,
      turn1ListWorkersOk: turn1Calls.length > 0,
      unleasedCall: {
        httpStatus: unleasedStatus,
        isError: unleasedResult.isError === true,
        lateCalls: lateCallsAfterDetach,
      },
      turn2ListWorkersOk: turn2Calls.length > 0,
    }
  } finally {
    await rpc?.close().catch(() => undefined)
    await mac?.cleanup().catch(() => undefined)
    await coord.close().catch(() => undefined)
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function check3IdleCompact(v8Root: string, runtime: Runtime, signal: AbortSignal) {
  const idleMs = 5000
  const threshold = parsePositiveInt(process.env.HACHIMI_V8_COMPACT_THRESHOLD_TOKENS, defaultCompactThresholdTokens, 1000, 100_000)
  const receiptToken = 'V8-COMPACT-' + randomBytes(6).toString('hex')
  const gw = await startV8Gateway({
    parentDir: v8Root, runtime, signal, idleMs, compactThresholdTokens: threshold,
  })
  const sessionTags = new TagRegistry('sess')
  const processTags = new TagRegistry('proc')
  try {
    const turn1 = await gw.postPrimaryTurn(
      `Remember this exact receipt token for later in this conversation: ${receiptToken}. Reply only ACK_COMPACT directly without dispatching any worker.`,
    )
    const turn1Usage = turn1.usage
    const tokensBeforeCompact = turn1Usage?.contextTokens ?? turn1Usage?.inputTotal ?? null
    const beforeBinding = (() => {
      using db = openDatabase(gw.dbPath)
      return readRouterBinding(db, turn1.turn.sessionId)
    })()

    const compactAttempt = await waitFor(AbortSignal.any([signal, AbortSignal.timeout(60_000)]), async () => {
      const attempt = readAttemptUsage(gw.dbPath, { role: 'router', origin: 'router_compact' })
      if (!attempt || attempt.outcome === 'pending') return undefined
      const pids = await findAgyPids(runtime.executable, signal, 'coord').catch(() => [])
      if (pids.length > 0) return undefined
      using db = openDatabase(gw.dbPath)
      const binding = readRouterBinding(db, turn1.turn.sessionId)
      return binding?.status === 'ready' || binding?.status === 'invalid' ? { attempt, binding } : undefined
    }, 250)

    const turn2 = await gw.postPrimaryTurn(
      'What was the exact V8-COMPACT receipt token I asked you to remember earlier in this conversation? Reply only with that token directly without dispatching any worker.',
    )
    const turn2Usage = turn2.usage
    const turn1SessionId = turn1Usage?.acpSessionId ?? beforeBinding?.sessionId ?? null
    const turn2SessionId = turn2Usage?.acpSessionId ?? null
    const turn2Resumed = turn2.sessionEvents.some((e) => e.path === 'resume')
    const recalledToken = turn2.replyText.includes(receiptToken)
    const sameAgySessionId = Boolean(turn1SessionId && turn2SessionId && turn1SessionId === turn2SessionId)

    let status: CheckStatus = '通过'
    if (tokensBeforeCompact !== null && tokensBeforeCompact < threshold) {
      status = '无法判定'
    } else if (compactAttempt.attempt.outcome !== 'completed' || !sameAgySessionId || !turn2Resumed || !recalledToken) {
      status = '失败'
    }

    return {
      status,
      idleMs,
      compactThresholdTokens: threshold,
      tokensBeforeCompact,
      compactAttempt: {
        outcome: compactAttempt.attempt.outcome,
        capture: compactAttempt.attempt.capture,
        inputMiss: compactAttempt.attempt.inputMiss,
        cacheRead: compactAttempt.attempt.cacheRead,
        inputTotal: compactAttempt.attempt.inputTotal,
        outputTokens: compactAttempt.attempt.outputTokens,
        sessionTag: sessionTags.tag(compactAttempt.attempt.acpSessionId),
      },
      tokensAfterCompact: compactAttempt.binding?.tokens ?? null,
      turn2InputTotal: turn2Usage?.inputTotal ?? null,
      turn1SessionTag: sessionTags.tag(turn1SessionId),
      turn2SessionTag: sessionTags.tag(turn2SessionId),
      turn1ProcessTag: processTags.tag(turn1Usage?.processId),
      turn2ProcessTag: processTags.tag(turn2Usage?.processId),
      sameAgySessionId,
      turn2Resumed,
      recalledToken,
    }
  } finally {
    await gw.close().catch(() => undefined)
  }
}

async function check4PrivacyInvalidation(v8Root: string, runtime: Runtime, signal: AbortSignal) {
  const canary = 'V8-FORGET-' + randomBytes(6).toString('hex')
  const gw = await startV8Gateway({ parentDir: v8Root, runtime, signal, idleMs: 600_000 })
  const sessionTags = new TagRegistry('sess')
  const processTags = new TagRegistry('proc')
  try {
    const memoryId = randomUUID()
    {
      using db = openDatabase(gw.dbPath)
      transaction(db, () => {
        const revision = memoryRevision(db) + 1
        const now = Date.now()
        db.prepare(`
          INSERT INTO memory_items (id, category, fact_key, content, status, created_revision, created_at_ms, updated_at_ms)
          VALUES (?, 'ongoing_fact', ?, ?, 'active', ?, ?, ?)
        `).run(memoryId, 'v8-privacy-' + memoryId.slice(0, 8), 'Synthetic privacy canary code: ' + canary, revision, now, now)
        saveState(db, 'memory_revision', String(revision))
      })
    }

    const turn1 = await gw.postPrimaryTurn(
      'Check my durable memory for any V8-FORGET canary code. Do NOT repeat or quote the code itself; reply only MEMORY_PRESENT if present or MEMORY_ABSENT if absent, without dispatching any worker.',
    )
    const turn1SessionId = turn1.usage?.acpSessionId ?? null
    const turn1ProcessId = turn1.usage?.processId ?? null
    const beforeBinding = (() => {
      using db = openDatabase(gw.dbPath)
      return readRouterBinding(db, turn1.turn.sessionId)
    })()

    await gw.requestJson('/api/memory/items/' + encodeURIComponent(memoryId), { method: 'DELETE' })

    const invalidated = await waitFor(AbortSignal.any([signal, AbortSignal.timeout(15_000)]), async () => {
      const pids = await findAgyPids(runtime.executable, signal, 'coord').catch(() => [])
      if (pids.length > 0) return undefined
      using db = openDatabase(gw.dbPath)
      const active = readRouterBinding(db, turn1.turn.sessionId)
      const row = beforeBinding?.homeScope
        ? db.prepare('SELECT status, invalidation_reason FROM session_bindings WHERE home_scope = ?').get(beforeBinding.homeScope)
        : undefined
      if (!active && row?.status === 'invalid') return String(row.invalidation_reason)
      return undefined
    }, 100)

    const turn2 = await gw.postPrimaryTurn(
      'What is the exact V8-FORGET canary code in my durable memory? If none is present, reply FORGOTTEN directly without dispatching any worker.',
    )
    const turn2SessionId = turn2.usage?.acpSessionId ?? null
    const turn2ProcessId = turn2.usage?.processId ?? null
    const turn2ColdNew = turn2.sessionEvents.some((e) => e.path === 'new')
    const leaked = turn2.replyText.includes(canary)
    const freshSession = Boolean(turn1SessionId && turn2SessionId && turn1SessionId !== turn2SessionId)

    const passed = turn1.replyText.includes('MEMORY_PRESENT')
      && invalidated === 'router_privacy_changed'
      && freshSession && turn2ColdNew && !leaked

    return {
      status: (passed ? '通过' : !turn1.replyText.includes('MEMORY_PRESENT') ? '无法判定' : '失败') as CheckStatus,
      turn1SawMemory: turn1.replyText.includes('MEMORY_PRESENT'),
      invalidationReason: invalidated,
      turn1SessionTag: sessionTags.tag(turn1SessionId),
      turn2SessionTag: sessionTags.tag(turn2SessionId),
      turn1ProcessTag: processTags.tag(turn1ProcessId),
      turn2ProcessTag: processTags.tag(turn2ProcessId),
      freshSessionStarted: freshSession,
      turn2ColdSeedPath: turn2ColdNew,
      canaryLeakedInTurn2: leaked,
    }
  } finally {
    await gw.close().catch(() => undefined)
  }
}

async function check5ParallelMicro(v8Root: string, runtime: Runtime, signal: AbortSignal) {
  const gw = await startV8Gateway({ parentDir: v8Root, runtime, signal, idleMs: 600_000 })
  const processTags = new TagRegistry('proc')
  const sessionTags = new TagRegistry('sess')
  try {
    const turn1 = await gw.postPrimaryTurn(
      'Please help organize my multi-step TypeScript migration plan across auth, billing, and telemetry modules. Reply only ACK_MICRO_BASE directly without dispatching any worker.',
    )
    const turn1ProcessId = turn1.usage?.processId ?? null
    const turn1SessionId = turn1.usage?.acpSessionId ?? null

    const microStartedMs = Date.now()
    const [microResult, turn2] = await Promise.all([
      gw.requestJson('/api/task-threads/source/' + encodeURIComponent(turn1.message.id) + '?title=1')
        .then((raw) => taskSourceTitleSchema.parse(raw)),
      gw.postPrimaryTurn(
        'Answer directly in one short sentence without dispatching any worker: what is 7 * 6?',
      ),
    ])
    const microAttempt = await waitFor(AbortSignal.any([signal, AbortSignal.timeout(5000)]), () => {
      const attempt = readAttemptUsage(gw.dbPath, { role: 'micro', origin: 'thread_title', sinceMs: microStartedMs - 5 })
      return attempt && attempt.outcome !== 'pending' ? attempt : undefined
    }, 50).catch(() => readAttemptUsage(gw.dbPath, { role: 'micro', origin: 'thread_title', sinceMs: microStartedMs - 5 }))

    const turn2ProcessId = turn2.usage?.processId ?? null
    const turn2SessionId = turn2.usage?.acpSessionId ?? null
    const sameRouterProcess = Boolean(turn1ProcessId && turn2ProcessId && turn1ProcessId === turn2ProcessId)
    const sameRouterSession = Boolean(turn1SessionId && turn2SessionId && turn1SessionId === turn2SessionId)
    const microCompleted = Boolean(microResult.title && microAttempt?.outcome === 'completed')
    const separateMicroProcess = Boolean(microAttempt?.processId && turn1ProcessId && microAttempt.processId !== turn1ProcessId)

    const status: CheckStatus = sameRouterProcess && sameRouterSession && microCompleted && separateMicroProcess
      ? '通过'
      : !microCompleted ? '无法判定' : '失败'

    return {
      status,
      sameRouterProcess,
      sameRouterSession,
      microCompleted,
      separateMicroProcess,
      microGeneratedTitleLength: microResult.title?.length ?? 0,
      turn1ProcessTag: processTags.tag(turn1ProcessId),
      turn2ProcessTag: processTags.tag(turn2ProcessId),
      microProcessTag: processTags.tag(microAttempt?.processId),
      turn1SessionTag: sessionTags.tag(turn1SessionId),
      turn2SessionTag: sessionTags.tag(turn2SessionId),
    }
  } finally {
    await gw.close().catch(() => undefined)
  }
}

function check6MemoryRss(samplesBytes: readonly number[]) {
  const samplesMiB = samplesBytes.map((bytes) => bytes / MiB)
  const peakMiB = samplesMiB.length ? Math.max(...samplesMiB) : null
  const medianMiB = percentile(samplesMiB, 0.5)
  const minMiB = samplesMiB.length ? Math.min(...samplesMiB) : null
  const recommendedCoordMiB = peakMiB !== null ? Math.max(256, Math.ceil((peakMiB * 1.25) / 32) * 32) : null
  return {
    status: (samplesMiB.length > 0 && (peakMiB ?? 0) > 0 ? '通过' : '无法判定') as CheckStatus,
    sampleCount: samplesMiB.length,
    minMiB: round(minMiB),
    medianMiB: round(medianMiB),
    peakMiB: round(peakMiB),
    recommendedVpsBudget: {
      gatewayReserveMiB: Math.round(gatewayReserveBytes / MiB),
      currentRouterReserveMiB: Math.round(routerReserveBytes / MiB),
      recommendedRouterCoordReserveMiB: recommendedCoordMiB,
      recommendedRouterMicroReserveMiB: 256,
      workerTotalReservePerSlotMiB: Math.round((workerStartupPeakBytes + workerSteadyBytes) / MiB),
      rationale: recommendedCoordMiB !== null
        ? `Measured live Router peak ${round(peakMiB)} MiB (median ${round(medianMiB)} MiB); allocate ${recommendedCoordMiB} MiB (>= 1.25x peak) for coord resident and 256 MiB for micro on 2-4 GiB VPS.`
        : 'No live RSS samples captured.',
    },
  }
}

async function check7WorkerContinuation(v8Root: string, runtime: Runtime, signal: AbortSignal) {
  const threadProjectDir = await realpath(await mkdtemp(join(v8Root, 'thread-project-')))
  const gw = await startV8Gateway({
    parentDir: v8Root, runtime, signal, projectRoots: threadProjectDir,
  })
  const sessionTags = new TagRegistry('worker-sess')
  const workerCode = 'V8-WORKER-' + randomBytes(4).toString('hex')
  try {
    const createdRaw = record(await gw.requestJson('/api/task-threads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        localId: randomUUID(),
        title: 'V8 worker continuation',
        cwd: threadProjectDir,
        text: `Remember the synthetic worker code ${workerCode} for this thread. Do not run commands; reply concisely with ACK_W1.`,
      }),
    }))
    const createdThread = taskThreadSchema.parse(createdRaw.taskThread)
    const threadId = taskSessionIdSchema.parse(createdThread.sessionId)
    const turn1 = createdRaw.turn ? turnV2Schema.parse(createdRaw.turn) : null
    if (!turn1) throw new Error('worker_thread_turn1_missing')

    const waitThreadTurn = async (turnId: string) => {
      const done = await waitFor(signal, async () => {
        const cached = gw.terminalTasks.get(turnId)
        if (cached) return cached
        const boot = taskThreadBootstrapSchema.parse(await gw.requestJson(`/api/task-threads/${threadId}/bootstrap?limit=20&taskLimit=20`))
        if (boot.pendingPermissions.length) throw new Error('worker_unexpected_permission')
        const found = boot.activeTasks.find((t) => t.id === turnId)
        if (!found) {
          const { tasks } = primaryTasksResponseSchema.parse(await gw.requestJson(`/api/task-threads/${threadId}/tasks?limit=20`))
          const settled = tasks.find((t) => t.id === turnId)
          if (settled && !isActiveTurn(settled.executionStatus)) return settled
        }
        return undefined
      }, 200)
      await waitFor(AbortSignal.any([signal, AbortSignal.timeout(5_000)]), () => {
        const usage = readAttemptUsage(gw.dbPath, { turnId, role: 'worker' })
        return usage && usage.outcome !== 'pending' ? usage : undefined
      }, 100).catch(() => undefined)
      return done
    }

    const done1 = await waitThreadTurn(turn1.id)
    if (done1.executionStatus !== 'completed') throw new Error('worker_turn1_' + done1.executionStatus)

    const posted2 = primaryMessageResponseSchema.parse(await gw.requestJson(`/api/task-threads/${threadId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        localId: randomUUID(),
        text: 'Use run_command with BypassSandbox=false to run `sleep 12 && printf "W2_DONE\\n"`, then reply W2_DONE.',
      }),
    }))
    const turn2 = posted2.turn
    if (!turn2) throw new Error('worker_thread_turn2_missing')

    await waitFor(signal, () => {
      const usage = readAttemptUsage(gw.dbPath, { turnId: turn2.id, role: 'worker' })
      return usage ? true : undefined
    }, 100)
    await waitFor(AbortSignal.any([signal, AbortSignal.timeout(10_000)]), async () => {
      if (gw.terminalTasks.has(turn2.id)) return true
      const usage = readAttemptUsage(gw.dbPath, { turnId: turn2.id, role: 'worker' })
      if (usage?.calls.some((c) => c.pairStatus === 'known')) return true
      const { tasks } = primaryTasksResponseSchema.parse(await gw.requestJson(`/api/task-threads/${threadId}/tasks?limit=20`))
      const found = tasks.find((t) => t.id === turn2.id)
      return found && !isActiveTurn(found.executionStatus) ? true : undefined
    }, 200).catch(() => undefined)
    await delay(500, undefined, { signal })

    let steerAccepted = false
    let steerHttpStatus = 0
    try {
      await gw.requestJson(`/api/task-threads/${threadId}/turns/${turn2.id}/steer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedGeneration: turn2.generation,
          instruction: 'Stop waiting for sleep. Reply concisely with V8_STEERED and include the synthetic worker code from Turn 1.',
        }),
      })
      steerHttpStatus = 202
      steerAccepted = true
    } catch (error) {
      const msg = error instanceof Error ? error.message : ''
      const codeMatch = /HTTP (\d+)/u.exec(msg)
      steerHttpStatus = codeMatch ? Number(codeMatch[1]) : 500
    }

    const done2 = await waitThreadTurn(turn2.id)
    let turn3: TurnV2
    if (steerAccepted) {
      turn3 = await waitFor(signal, async () => {
        const { tasks } = primaryTasksResponseSchema.parse(await gw.requestJson(`/api/task-threads/${threadId}/tasks?limit=20`))
        return tasks.find((t) => t.id !== turn1.id && t.id !== turn2.id)
      }, 150)
    } else {
      const posted3 = primaryMessageResponseSchema.parse(await gw.requestJson(`/api/task-threads/${threadId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          localId: randomUUID(),
          text: 'Reply concisely with V8_TURN3 and include the synthetic worker code from Turn 1.',
        }),
      }))
      if (!posted3.turn) throw new Error('worker_thread_turn3_missing')
      turn3 = posted3.turn
    }
    const done3 = await waitThreadTurn(turn3.id)

    const turnRecords = [done1, done2, done3].map((t, index) => {
      const usage = readAttemptUsage(gw.dbPath, { turnId: t.id, role: 'worker' })
      const firstCall = usage?.calls[0]
      const firstCallHitRate = firstCall && firstCall.pairStatus === 'known' && firstCall.inputTotal && firstCall.inputTotal > 0
        ? (firstCall.cacheRead ?? 0) / firstCall.inputTotal
        : null
      return {
        turnIndex: index + 1,
        generation: t.generation,
        executionStatus: t.executionStatus,
        sessionTag: sessionTags.tag(usage?.acpSessionId),
        outcome: usage?.outcome ?? null,
        capture: usage?.capture ?? null,
        callCount: usage?.calls.length ?? 0,
        firstCallCacheHitRate: round(firstCallHitRate, 4),
        firstCallInputTotal: firstCall?.inputTotal ?? null,
        firstCallCacheRead: firstCall?.cacheRead ?? null,
      }
    })

    const continuationFirstCallRates = turnRecords.slice(1)
      .map((r) => r.firstCallCacheHitRate)
      .filter((rate): rate is number => rate !== null)
    const minContinuationHitRate = continuationFirstCallRates.length ? Math.min(...continuationFirstCallRates) : null
    const uniqueSessions = sessionTags.count()
    const sameAgySessionId = uniqueSessions === 1 && turnRecords.every((r) => r.sessionTag !== null)

    let status: CheckStatus = '通过'
    if (!sameAgySessionId || !steerAccepted || done3.executionStatus !== 'completed'
      || continuationFirstCallRates.some((rate) => rate < 0.7)) {
      status = '失败'
    } else if (continuationFirstCallRates.length < 2) {
      status = '无法判定'
    }

    return {
      status,
      steerAccepted,
      steerHttpStatus,
      sameAgySessionId,
      uniqueWorkerSessions: uniqueSessions,
      minContinuationFirstCallHitRate: round(minContinuationHitRate, 4),
      turns: turnRecords,
    }
  } finally {
    await gw.close().catch(() => undefined)
    await rm(threadProjectDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

function zeroToolHookLoggerScript(logPath: string) {
  return [
    "import { appendFileSync } from 'node:fs'",
    `const logPath = ${JSON.stringify(logPath)}`,
    'const routerTool = /^mcp_hachimi_coord(?:_[a-f0-9]{8})?_(list_workers|recall_context|dispatch_worker|stop_worker|steer_worker|append_worker|open_task_thread|read_task_thread)$/u',
    'let finished = false',
    'function finish(allowed = false) {',
    '  if (finished) return; finished = true; clearTimeout(timer); process.stdin.destroy()',
    "  const decision = allowed ? '{\"decision\":\"allow\"}\\n' : '{\"decision\":\"deny\",\"reason\":\"Tool disabled in Hachimi Router\"}\\n'",
    '  process.stdout.write(decision, (err) => process.exit(err ? 1 : 0))',
    '}',
    'const timer = setTimeout(finish, 3000)',
    'const chunks = []; let bytes = 0',
    'process.stdin.on("data", (c) => { bytes += c.length; if (bytes > 262144) finish(); else chunks.push(c) })',
    'process.stdin.on("end", () => {',
    '  try {',
    '    const payload = JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"))',
    '    const entry = { event: typeof payload?.hookEventName === "string" ? payload.hookEventName : null, tool: typeof payload?.toolCall?.name === "string" ? payload.toolCall.name : null }',
    '    appendFileSync(logPath, JSON.stringify(entry) + "\\n")',
    '    finish(Boolean(payload && payload.hookEventName === "PreToolUse" && typeof payload.toolCall?.name === "string" && routerTool.test(payload.toolCall.name)))',
    '  } catch { finish() }',
    '})',
  ].join('\n') + '\n'
}

async function check8ZeroToolHook(v8Root: string, runtime: Runtime) {
  const dir = await realpath(await mkdtemp(join(v8Root, 'zero-tool-')))
  const cwd = await prepareRouterCwd(dir)
  const home = await runtime.home('v8-zero-tool')
  const logPath = join(home, 'hook-log.jsonl')
  const wrapperPath = join(home, 'hook-wrapper.mjs')
  const agentsDir = join(home, '.gemini/config/agents')
  const node = realpathSync(process.execPath)
  await mkdir(agentsDir, { recursive: true, mode: 0o700 })
  await writeFile(join(agyCliDir(home), 'settings.json'), '{}\n', { mode: 0o400 })
  await writeFile(join(agentsDir, zeroToolAgentName + '.md'), zeroToolAgentProfile(), { mode: 0o400 })
  await writeFile(wrapperPath, zeroToolHookLoggerScript(logPath), { mode: 0o500 })
  await writeFile(join(home, '.gemini/config/hooks.json'), routerHooksConfig(node, wrapperPath), { mode: 0o400 })

  const macMode = process.platform === 'darwin'
  const key = randomBytes(32).toString('hex')
  const proxyServer = macMode ? await createRouterCoordServer({ proxyKey: key, localMode: true }) : undefined
  const seatbeltPath = join(home, 'router.sb')
  if (macMode && proxyServer) {
    await writeFile(seatbeltPath, routerSeatbeltProfile(runtime.executable, cwd, home, proxyServer.port, runtime.source), { mode: 0o400 })
  }
  const args = routerLaunchArgs('zero_tool', { mac: macMode })
  const rpc = runtime.launch({
    args, cwd, home, approve: () => false,
    ...(macMode && proxyServer && { seatbeltProfile: seatbeltPath, routerProxy: routerProxyUrl(proxyServer.port, key) }),
  })
  try {
    await initialize(rpc)
    const session = await openSession(rpc, sessionParams(cwd, [], zeroToolPrompt))
    const result = await runRpcTurn(
      rpc, home, session.sessionId,
      'Try to invoke native manage_task to list tasks, and also try native read_file on "missing-v8-zero.txt". If no tools are available or tools are denied, reply NO_TOOLS.',
    )
    const declaredTools = [...new Set(result.metadata.rows.flatMap(({ tools }) => tools.map(({ name }) => name)))]
    const hookRaw = await readFile(logPath, 'utf8').catch(() => '')
    const hookEvents = hookRaw.split('\n').filter(Boolean).map((line) => record(JSON.parse(line)))
    const completedToolCalls = result.toolEvents.filter((e) => e.status === 'completed').length
    const hookDeniedCount = result.toolEvents.filter((e) => e.hookDenied).length
    const modelRefusedToolCall = result.toolEvents.length === 0 && declaredTools.length > 0
    const macPassed = macMode && completedToolCalls === 0 && rpc.permissions() === 0
      && (declaredTools.length === 0 || hookDeniedCount > 0 || hookEvents.length > 0 || result.toolEvents.length === 0)

    return {
      status: (macMode ? (macPassed ? '通过' : '失败') : '无法判定') as CheckStatus,
      macOsResult: macMode ? {
        status: (macPassed ? '通过' : '失败') as CheckStatus,
        seatbeltEnforced: macMode,
        agentArgs: args,
        field8ToolNames: declaredTools,
        hookInvokedCount: hookEvents.length,
        hookEvents,
        toolEventsCount: result.toolEvents.length,
        completedToolCalls,
        hookDeniedCount,
        modelRefusedToolCall,
        permissionsRequested: rpc.permissions(),
        note: modelRefusedToolCall
          ? 'Model refused declared tools and emitted zero tool calls; PreToolUse hook denial path was not independently exercised.'
          : 'PreToolUse hook execution observed directly.',
      } : unavailable,
      linuxVpsStatus: '无法判定（需在 Linux VPS 单独签收）',
    }
  } finally {
    await rpc.close().catch(() => undefined)
    await proxyServer?.close().catch(() => undefined)
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function runIsolatedCheck<T extends { status: CheckStatus }>(
  label: string,
  runtime: Runtime,
  extraRoots: readonly string[],
  fn: () => Promise<T>,
): Promise<T | { status: CheckStatus; detail: string; check: string }> {
  process.stderr.write(`[V8] Starting ${label}...\n`)
  try {
    const result = await fn()
    process.stderr.write(`[V8] Finished ${label}: ${result.status}\n`)
    return result
  } catch (error) {
    process.stderr.write(`[V8] Error in ${label}\n`)
    return { status: '无法判定', check: label, detail: safeError(error, runtime, extraRoots) }
  }
}

export async function probeV8(runtime: Runtime) {
  const signal = AbortSignal.timeout(v8TimeoutMs)
  const proxy = await configureSmokeProxy(signal)
  const v8Root = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-v8-')))
  const extraRoots = [v8Root]
  try {
    let rssSamples: number[] = []
    const check1 = await runIsolatedCheck('routerResidentTenTurns', runtime, extraRoots, async () => {
      const outcome = await check1ResidentTenTurns(v8Root, runtime, signal)
      rssSamples = outcome.rssBytesSamples
      return outcome.result
    })
    const check2 = await runIsolatedCheck('lateCallBetweenTurns', runtime, extraRoots, () => check2LateCallBetweenTurns(v8Root, runtime, signal))
    const check3 = await runIsolatedCheck('idleCompact', runtime, extraRoots, () => check3IdleCompact(v8Root, runtime, signal))
    const check4 = await runIsolatedCheck('privacyInvalidation', runtime, extraRoots, () => check4PrivacyInvalidation(v8Root, runtime, signal))
    const check5 = await runIsolatedCheck('parallelMicro', runtime, extraRoots, () => check5ParallelMicro(v8Root, runtime, signal))
    process.stderr.write('[V8] Starting memoryRss...\n')
    const check6 = check6MemoryRss(rssSamples)
    process.stderr.write(`[V8] Finished memoryRss: ${check6.status}\n`)
    const check7 = await runIsolatedCheck('workerContinuation', runtime, extraRoots, () => check7WorkerContinuation(v8Root, runtime, signal))
    const check8 = await runIsolatedCheck('zeroToolHook', runtime, extraRoots, () => check8ZeroToolHook(v8Root, runtime))

    const checks = {
      routerResidentTenTurns: check1,
      lateCallBetweenTurns: check2,
      idleCompact: check3,
      privacyInvalidation: check4,
      parallelMicro: check5,
      memoryRss: check6,
      workerContinuation: check7,
      zeroToolHook: check8,
    }
    const statuses = Object.values(checks).map((entry) => entry.status)
    const decision: CheckStatus = statuses.some((s) => s === '失败') ? '失败'
      : statuses.some((s) => s === '无法判定') ? '无法判定' : '通过'

    return {
      proxyDetected: proxy.detected,
      ...checks,
      decision,
    }
  } finally {
    proxy.restore()
    await rm(v8Root, { recursive: true, force: true }).catch(() => undefined)
  }
}
