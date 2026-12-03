import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { readRouterBinding } from '../../../apps/server/src/db/router-sessions.ts'
import { gatewayReserveBytes, routerReserveBytes, workerSteadyBytes, workerStartupPeakBytes, sampleProcessRssBytes } from '../../../apps/server/src/services/memory-budget.ts'
import type { Experiment } from './session-cache-v8-evidence.ts'
import { withGateway, percentile, readAttemptUsage, waitFor } from './session-cache-v8-harness.ts'
import type { Gateway, ObservedRouterSession } from './session-cache-v8-harness.ts'
import { declarations } from './session-cache-v8-wire.ts'
import { hitRate, judgeCompact, judgeRouter, judgeRss, latency, rssWindowMs, type RouterSample } from './session-cache-v8-verdicts.ts'

export function binding(gw: Gateway, session: string) {
  using db = openDatabase(gw.dbPath)
  return readRouterBinding(db, session)
}
function measuredContext(turn: Awaited<ReturnType<Gateway['postPrimaryTurn']>>) {
  const last = turn.usage?.calls.at(-1)
  const physical = last?.rowid != null && last.inputTotal !== null && last.outputTokens !== null
    ? last.inputTotal + last.outputTokens : null
  return { wireUsed: turn.wire?.used ?? null, physical }
}
export function routerPath(events: ObservedRouterSession[], generation: number | undefined, negotiated: number[]) {
  const target = events.findIndex(e => e.processGeneration === generation)
  return events.filter((e, i) => {
    const next = events[i + 1]
    const retry = i < target && next && e.processGeneration < next.processGeneration && !negotiated.includes(e.processGeneration)
      && e.path === next.path && (e.path === 'new' || (e.path === 'resume' && e.sessionId === next.sessionId))
    return !retry
  }).map(e => e.path)
}
export async function check1(config: Experiment, gaps: number[]) {
  const token = 'V8-RESIDENT-' + randomBytes(6).toString('hex')
  const prompts = [
    'Remember this synthetic token ' + token + ' and reply ACK.',
    'What is 2 + 2?', 'Call list_workers once and summarize.',
    'What is the capital of France?', 'What is the HTTP status for Not Found?', 'What is the chemical symbol for water?',
    'Call list_workers once and summarize.', 'How many minutes are in an hour?', 'What color is a clear daytime sky?',
    'Repeat only the exact synthetic token from the first turn.',
  ].map(p => p + ' Reply directly without dispatching a worker.')
  async function arm(name: string, idleMs: number) {
    return withGateway({ ...config, evidenceDir: join(config.evidenceDir, name), idleMs }, async gw => {
      const turns: (RouterSample & { receivedAt: number; usage: ReturnType<typeof readAttemptUsage> | null; rawSessionEvents: ObservedRouterSession[]; setupMs: number | null; batchingWaitMs: number | null; processStartMs: number | null; resumeAndMcpMs: number | null; totalMs: number })[] = []
      config.measurements[name] = turns
      let recalled = false
      for (const [index,prompt] of prompts.entries()) {
        if (index) await delay(gaps[index - 1]!, undefined, { signal: config.signal })
        const t = await gw.postPrimaryTurn(prompt)
        const b = binding(gw, t.turn.sessionId)
        const u = t.usage
        // agy strips field-8 declarations from superseded generation rows.
        const lastRowId = u?.calls.at(-1)?.rowid
        const toolSets = t.wire && b && u && lastRowId != null ? declarations(t.wire.process.home,
          join(gw.dataDir, 'session-cache/router/store', b.homeScope), u.acpSessionId, [lastRowId]) : null
        const proc = t.wire?.process
        const initialized = proc?.initializedAt
        const listedAt = t.coordCalls.find(c => c.method === 'tools/list')?.at
        const fresh = proc && initialized != null && proc.startedAt >= t.receivedAt
        turns.push({
          acpMs: t.acpMs, visibleMs: t.visibleMs, receivedAt: t.receivedAt, model: t.offer?.model ?? null,
          thought: t.offer?.thoughtLevel ?? null, declarations: toolSets, pid: t.wire?.process.pid ?? null,
          path: routerPath(t.sessionEvents, u?.processGeneration, t.negotiatedGenerations), rawSessionEvents: t.sessionEvents,
          session: u?.acpSessionId ?? null, homeScope: b?.homeScope ?? null,
          batchingWaitMs: t.batchingWaitMs, processStartMs: fresh ? initialized - proc.startedAt : null,
          resumeAndMcpMs: fresh && t.negotiatedAt !== null ? Math.max(listedAt ?? 0, t.negotiatedAt) - initialized : null,
          usage: u ?? null, cacheRead: u?.pairCoverage === 1 ? u.cacheRead : null,
          inputTotal: u?.pairCoverage === 1 ? u.inputTotal : null, setupMs: t.sessionSetupMs, totalMs: t.totalMs,
          listCalls: t.coordCalls.filter(c => c.turnId === t.turn.id && c.name === 'list_workers' && c.ok).length,
          decision: t.decision, completed: t.turn.executionStatus === 'completed',
        })
        recalled = t.replyText.includes(token)
      }
      const warm = turns.slice(1)
      const setup = warm.flatMap(t => t.setupMs === null ? [] : [t.setupMs])
      const setupMs = { count: setup.length, p50: percentile(setup, 0.5), p95: percentile(setup, 0.95) }
      return { turns, recalled, setupMs, contextTokenCurve: turns.map(t => t.usage?.contextTokens ?? null), cacheHitRate: hitRate(warm), acpMs: latency(warm, 'acpMs'), visibleMs: latency(warm, 'visibleMs') }
    })
  }
  const candidate = await arm('resident', 600_000)
  // Production retirement seals this scope, removes its temporary HOME, and
  // reactivates the same path before the next mac.prepare(..., 'coord').
  const baseline = await arm('resume', 2_000)
  const paths = candidate.turns.flatMap(t => t.path)
  return { status: judgeRouter(candidate.turns, baseline.turns, candidate.recalled), gaps,
    sessionHotCount: paths.filter(p => p === 'hot').length, sessionNewCount: paths.filter(p => p === 'new').length,
    turn10RecalledToken: candidate.recalled, candidate, baseline,
    pairs: candidate.turns.map((t,i) => ({ index: i + 1, acpMs: [t.acpMs, baseline.turns[i]!.acpMs],
      visibleMs: [t.visibleMs, baseline.turns[i]!.visibleMs] })) }
}

export async function check3(config: Experiment) {
  return withGateway({ ...config, idleMs: 5_000 }, async gw => {
    const token = 'V8-COMPACT-' + randomBytes(6).toString('hex')
    const curve: ReturnType<typeof measuredContext>[] = []
    config.measurements.contextCurve = curve
    let t = await gw.postPrimaryTurn('Remember ' + token + '. Reply ACK directly.')
    // Production sends at most 8192 bytes of origin per message. Feed distinct
    // real material over successive hot turns until the provider crosses 30k.
    for (let i = 0; i < 24; i++) {
      const context = measuredContext(t)
      curve.push(context)
      if ((context.wireUsed ?? context.physical ?? 0) > 30_000) break
      t = await gw.postPrimaryTurn('Acknowledge this synthetic reference data with ACK, without using tools.\n' +
        randomBytes(5_760).toString('base64'))
    }
    const before = measuredContext(t)
    if ((before.wireUsed ?? before.physical ?? 0) <= 30_000) return { status: '无法判定' as const, curve }
    const prior = binding(gw, t.turn.sessionId)
    // The ready/storage-confirmed transition can be consumed immediately by
    // the waiting turn. Journal the actual production transaction in this DB.
    using db = openDatabase(gw.dbPath)
    db.exec(`CREATE TABLE v8_storage_receipts(scope TEXT, process_id TEXT, generation INTEGER, session TEXT, fence INTEGER);
      CREATE TRIGGER v8_storage_receipt AFTER UPDATE OF storage_confirmed ON session_bindings
      WHEN NEW.router_id IS NOT NULL AND OLD.storage_confirmed=0 AND NEW.storage_confirmed=1
      BEGIN INSERT INTO v8_storage_receipts VALUES(NEW.home_scope,NEW.last_process_id,NEW.last_process_generation,
        NEW.agy_session_id,NEW.version); END;`)
    const compact = await waitFor(AbortSignal.any([config.signal, AbortSignal.timeout(65_000)]), () =>
      gw.trace.prompts.find(p => p.compact && p.sessionId === prior?.sessionId && p.endedAt === null), 10)
    const atInjection = binding(gw, t.turn.sessionId)
    const next = await gw.postPrimaryTurn('Repeat the exact V8-COMPACT receipt from earlier. Reply directly.')
    const after = binding(gw, next.turn.sessionId)
    const attempt = readAttemptUsage(gw.dbPath, { origin: 'router_compact', role: 'router' })
    const tokensBeforeCompact = before.wireUsed
    const tokensAfterCompact = compact.used
    const compactMs = compact.endedAt === null ? null : compact.endedAt - compact.startedAt
    const injectedDuringCompact = compact.endedAt !== null && compact.startedAt <= next.receivedAt && next.receivedAt < compact.endedAt
      && atInjection?.homeScope === prior?.homeScope && atInjection?.storageConfirmed === false
    const sessionNewCount = next.sessionEvents.filter(e => e.path === 'new').length
    const resumed = next.sessionEvents.some(e => e.path === 'resume' && e.sessionId === prior?.sessionId &&
      e.processGeneration > (prior?.processGeneration ?? Infinity))
    const receipt = db.prepare('SELECT * FROM v8_storage_receipts WHERE scope=? AND process_id=? AND generation=? AND session=?')
      .get(prior?.homeScope ?? '', prior?.processId ?? '', prior?.processGeneration ?? -1, prior?.sessionId ?? '')
    const oldGenerationStored = !!receipt && compact.process.exitedAt !== null &&
      compact.process.exitedAt <= (next.wire?.startedAt ?? -Infinity)
    const sameBinding = Boolean(prior && after?.homeScope === prior.homeScope && after.sessionId === prior.sessionId && after.status === 'ready')
    const recalled = next.replyText.includes(token)
    const lifecycle = compact.stop === 'end_turn' && attempt?.outcome === 'completed' && sameBinding &&
      oldGenerationStored && resumed && sessionNewCount === 0 && recalled
    const compactStatus = judgeCompact(tokensBeforeCompact, tokensAfterCompact, compactMs, compact.stop === 'end_turn' && attempt?.outcome === 'completed')
    const concurrentStatus = !injectedDuringCompact ? '无法判定' : lifecycle ? '通过' : '失败'
    const statuses = [compactStatus, concurrentStatus]
    return { status: statuses.includes('失败') ? '失败' as const : statuses.includes('无法判定') ? '无法判定' as const : '通过' as const,
      compactStatus, concurrentArrival: { status: concurrentStatus, receipt: receipt ?? null }, threshold: 30_000, curve, metric: 'usage_update.used',
      tokensBeforeCompact, tokensAfterCompact, compactMs, compactStartedAt: compact.startedAt, compactEndedAt: compact.endedAt,
      injectedAt: next.receivedAt, injectedDuringCompact, oldGenerationStored, sameBinding, sessionNewCount, resumed, recalled,
      oldGeneration: prior?.processGeneration, newGeneration: after?.processGeneration, compactAttempt: attempt }
  })
}

export async function check6(config: Experiment) {
  return withGateway(config, async gw => {
    const first = await gw.postPrimaryTurn('Reply directly with READY.')
    const proc = first.wire?.process
    const pid = proc?.pid
    const generation = first.usage?.processGeneration
    if (!pid || !generation || first.usage?.role !== 'router') return { status: '无法判定' as const, reason: 'coord_pid_unobserved' }
    const interval = 10_000
    const scheduledCount = rssWindowMs / interval + 1
    const started = performance.now()
    const samples: { scheduledAt: number; at: number; state: string; bytes: number | null }[] = []
    const messages: { at: number; status: string }[] = []
    config.measurements.samples = samples
    let message: Promise<void> = Promise.resolve()
    for (let i = 0; i < scheduledCount; i++) {
      const scheduledAt = started + i * interval
      await delay(Math.max(0, scheduledAt - performance.now()), undefined, { signal: config.signal })
      const at = performance.now()
      let state = 'sampling_failed'
      let bytes: number | null = null
      if (proc.exitedAt !== null) state = proc.exitCode === 0 ? 'normal_exit' : 'abnormal_exit'
      else if (at - scheduledAt < interval) {
        try {
          process.kill(pid, 0)
          const rss = sampleProcessRssBytes([pid])
          if (rss > 0) { bytes = rss; state = 'valid' }
        } catch (e) { if (e instanceof Error && 'code' in e && e.code === 'ESRCH') state = 'process_missing' }
      }
      samples.push({ scheduledAt, at, state, bytes })
      if (i > 0 && i % 12 === 0 && i < rssWindowMs / interval) {
        message = message.then(async () => {
          const t = await gw.postPrimaryTurn('Reply directly with the number ' + i)
          messages.push({ at: t.receivedAt, status: t.turn.executionStatus })
        }).catch(() => { messages.push({ at, status: 'failed' }) })
      }
    }
    await message
    const elapsed = performance.now() - started
    const valid = samples.flatMap(s => s.bytes === null ? [] : [s.bytes])
    const peakBytes = valid.length ? Math.max(...valid) : null
    return { status: messages.some(m => m.status !== 'completed') ? '失败' as const : judgeRss(valid.length, scheduledCount, elapsed),
      role: 'coord', pid, processGeneration: generation, elapsed, scheduledCount, samples, coverage: valid.length / scheduledCount,
      counts: Object.fromEntries(['valid','sampling_failed','process_missing','normal_exit','abnormal_exit']
        .map(state => [state, samples.filter(s => s.state === state).length])), peakBytes, medianBytes: percentile(valid, 0.5), messages,
      gatewayReserveMiB: gatewayReserveBytes / 2 ** 20, currentRouterReserveMiB: routerReserveBytes / 2 ** 20,
      workerReserveMiBPerSlot: (workerSteadyBytes + workerStartupPeakBytes) / 2 ** 20,
      recommendedCoordMiB: peakBytes && Math.max(256, 32 * Math.ceil(1.25 * peakBytes / 2 ** 20 / 32)) }
  })
}
