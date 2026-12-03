import { scheduledRouter, usage } from './support/scheduled-router.ts'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { readRouterBinding } from '../src/db/router-sessions.ts'
import { expect, it } from 'vitest'
import { launchAcpProcess } from '../src/acp/process-launcher.ts'
import { RouterAcpExecutor } from '../src/acp/router-acp-executor.ts'
import { prepareRouterCwd } from '../src/acp/router-profile.ts'
import { routerArgs, zeroToolAgentArgs } from '../src/acp/scoped-router.ts'
import { openDatabase } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { readTaskContext } from '../src/db/primary-read.ts'
import { claimTask } from '../src/db/primary-tasks.ts'
import { finishRouterDecision, insertRouterDecision } from '../src/db/router-decisions.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createRouterContinuation } from '../src/services/router-continuation.ts'
import { gatewaySessionCache } from '../src/services/gateway-session-cache.ts'
import { fixtureGatewayRouter } from '../src/services/gateway-router.ts'
import { createMemoryBudget } from '../src/services/memory-budget.ts'
import { fileURLToPath } from 'node:url'

async function scenario(s: fc.Scheduler) {
  const h = await scheduledRouter(s)
  const { db, sessionId, seals, methods, dispatch, verifyStarted, step, router } = h
  async function turn(now: number) {
    const task = h.admit(now)
    insertRouterDecision(db, task, true, now + 2000)
    const status = await dispatch(task, readTaskContext(db, task), new AbortController().signal, [], false,
      async ({ blocks, signal, continuation, valid }) => {
        return router.execute({ mode: 'coord', usage, blocks, continuation, signal, text() {}, turnLease: { task, live: valid, tool: () => [] } })
      })
    expect(status).toBe('completed')
    finishRouterDecision(db, task, now + 2001, { status: 'completed', fallback: false, timedOut: false, text: 'ok' } as const)
  }
  try {
    await s.waitFor(turn(100))
    const first = readRouterBinding(db, sessionId)
    expect(first?.status, JSON.stringify(db.prepare('SELECT status, invalidation_reason, estimated_context_tokens,last_model_call_ms FROM session_bindings').all())).toBe('ready')
    await verifyStarted.promise
    // Arrival and verification may linearize in either order.
    await s.waitFor(step('arrival').then(() => turn(2100)))
    expect(seals).toEqual([first!.sessionId])
    expect(readRouterBinding(db, sessionId)?.homeScope).toBe(first!.homeScope)
    expect(methods.filter((m) => m === 'session/new')).toHaveLength(1)
    expect(methods.filter((m) => m === 'session/resume').length).toBeLessThanOrEqual(1)
  } finally {
    await h.close()
  }
}

it('replays R2-1 arrival before verifyCompact on fb17325', async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), scenario), { seed: -628801123, numRuns: 1, endOnFailure: true })
})

it('joins scheduled idle maintenance before claiming the next SQLite delivery', async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), scenario), { numRuns: 12, endOnFailure: true })
})

it('runs the resident through a real fake-agy process and coordination mount', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'router-schedule-process-')))
  try {
    const scenarioPath = join(dir, 'scenario.json')
    const gate = randomUUID()
    const wireLog = join(dir, 'wire')
    await writeFile(scenarioPath, JSON.stringify({ usage: true,
      steps: [{ type: 'update', update: { sessionUpdate: 'usage_update', used: 40_000, size: 100_000, usage: { inputTokens: 40_000, outputTokens: 1 } } }],
      variants: [{ startsWith: '/compact', steps: [{ type: 'gate', name: gate }] }],
    }))
    const launch = { cwd: dir, executable: process.execPath, args: [fileURLToPath(new URL('../../../tools/fake-agy/src/main.ts', import.meta.url)), 'acp', '--stdio'],
      fakeAgy: { scenarioPath, dumpPath: join(dir, 'dump'), gateDir: dir, wireLog } }
    using db = openDatabase(':memory:')
    const cache = await gatewaySessionCache(db, dir, { path: ':memory:', token: '', launch })
    const runtime = await fixtureGatewayRouter(dir, launch, createMemoryBudget(), () => {}, () => {},
      { begin() {}, finish() {} }, cache.router, cache.routerAvailable, { idleMs: 50 })
    try {
      const sessionId = initializePrimary(db, 1)
      const epoch = randomUUID()
      const dispatch = createRouterContinuation(db, { cache, platform: { ...runtime.platform, holdResident: runtime.holdResident, hasResident: runtime.hasResident } })
      async function turn(now: number) {
        admitPrimaryMessage(db, sessionId, { localId: randomUUID(), text: randomUUID() }, {
          now, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes: 12_000_000,
        })
        const task = claimTask(db, sessionId, 'router', epoch, now + 2000)!
        insertRouterDecision(db, task, true, now + 2000)
        const status = await dispatch(task, readTaskContext(db, task), new AbortController().signal, [], false,
          ({ blocks, signal, continuation, valid }) => runtime.model({ usage, userText: '', attachmentIds: [], context: { blocks },
            signal, continuation, turnLease: { task, live: valid, tool: () => [] }, text() {}, tool: () => [] }))
        expect(status).toBe('completed')
        finishRouterDecision(db, task, now + 2001, { status: 'completed', fallback: false, timedOut: false, text: 'ok' })
      }
      await turn(100)
      await expect.poll(() => readFile(join(dir, gate + '.reached'), 'utf8').catch(() => undefined)).toBe('')
      const next = turn(3000)
      await writeFile(join(dir, gate + '.release'), '')
      await next
      const wire = (await readFile(wireLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(JSON.parse(line).line).method)
      expect(wire.filter((method) => method === 'session/new')).toHaveLength(1)
      expect(wire.filter((method) => method === 'session/resume')).toHaveLength(1)
      expect(db.prepare('SELECT count(*) n FROM session_bindings').get()?.n).toBe(1)
    } finally { await runtime.close(); await runtime.coord.close() }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it('reuses the physical zero-tool fake-agy process across two real ACP rounds', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'router-stdio-process-')))
  const scenarioPath = join(dir, 'scenario')
  const wireLog = join(dir, 'wire')
  const cwd = await prepareRouterCwd(dir)
  const reply = randomUUID()
  await writeFile(scenarioPath, JSON.stringify({ steps: [{ type: 'update', update: {
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply },
  } }] }))
  const executor = new RouterAcpExecutor({
    cwd, port: 18077, available: () => true, cleanup: async () => {},
    launch: async () => launchAcpProcess({ cwd, home: dir, executable: process.execPath,
      args: [fileURLToPath(new URL('../../../tools/fake-agy/src/main.ts', import.meta.url)), ...routerArgs, ...zeroToolAgentArgs],
      fakeAgy: { scenarioPath, gateDir: dir, dumpPath: join(dir, 'dump'), wireLog } }, true),
  }, createMemoryBudget().reserveRouterResident)
  try {
    for (let i = 0; i < 2; i++) {
      const chunks: string[] = []
      expect(await executor.execute({ mode: 'zero_tool', usage: { role: 'micro', origin: 'router_intent' }, signal: new AbortController().signal,
        blocks: [{ type: 'text', text: randomUUID() }], text: (chunk) => chunks.push(chunk) })).toBe('completed')
      expect(chunks.join('')).toBe(reply)
    }
    const frames = (await readFile(wireLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    expect(new Set(frames.map(({ pid }) => pid)).size).toBe(1)
    expect(frames.filter(({ line }) => JSON.parse(line).method === 'session/new')).toHaveLength(2)
  } finally { await executor.close(); await rm(dir, { recursive: true, force: true }) }
})
