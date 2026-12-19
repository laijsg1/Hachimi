import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { primaryBootstrapSchema, type TurnV2 } from '@hachimi/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { AgyAcpExecutor } from '../../../apps/server/src/acp/agy-acp-executor.ts'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { memoryRevision, workerMemoryAt } from '../../../apps/server/src/db/memory-items.ts'
import { completeTask } from '../../../apps/server/src/db/primary-tasks.ts'
import { initializePrimary } from '../../../apps/server/src/db/workbench-state.ts'
import { createRestHandler } from '../../../apps/server/src/http/rest.ts'
import { AdaptiveModelRouter } from '../../../apps/server/src/services/adaptive-model-router.ts'
import { createAttachmentStore } from '../../../apps/server/src/services/attachments.ts'
import { createAuth } from '../../../apps/server/src/services/auth.ts'
import type { Gateway } from '../../../apps/server/src/services/gateway.ts'
import { createGatewayEvents } from '../../../apps/server/src/services/gateway-events.ts'
import { createGatewayGates } from '../../../apps/server/src/services/gateway-gates.ts'
import { gatewaySessionCache } from '../../../apps/server/src/services/gateway-session-cache.ts'
import { createMemoryBudget } from '../../../apps/server/src/services/memory-budget.ts'
import { createPermissionCoordinator } from '../../../apps/server/src/services/permission-coordinator.ts'
import { createPrimaryScheduler } from '../../../apps/server/src/services/primary-scheduler.ts'
import { createPrimaryWorker } from '../../../apps/server/src/services/primary-worker.ts'
import { createTaskThreadOrchestrator } from '../../../apps/server/src/services/task-thread-orchestrator.ts'
import { createThreadAutoCompact } from '../../../apps/server/src/services/thread-auto-compact.ts'
import { createWorkbench } from '../../../apps/server/src/services/workbench.ts'
import { createIsolation } from '../src/isolated-process.ts'
import { threadApi } from './support/task-threads.ts'
import { chunk, gate, workbenchFixture } from './support/workbench.ts'

const poll = { timeout: 12_000, interval: 25 }
const recall = { type: 'recall_user_message' }

type WireFrame = {
  direction: string
  pid: number
  method?: string
  params?: { cwd?: string; sessionId?: string; prompt?: Array<{ type: string; text?: string; _meta?: Record<string, unknown> }> }
}

async function readWire(path: string): Promise<WireFrame[]> {
  const raw = await readFile(path, 'utf8').catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return ''
    throw error
  })
  return raw.trim().split('\n').filter(Boolean).map((line) => {
    const rec = JSON.parse(line) as { direction: string; pid: number; line: string }
    return { ...rec, ...JSON.parse(rec.line) } as WireFrame
  })
}

function promptText(frame: WireFrame) {
  return (frame.params?.prompt ?? []).map((b) => b.text ?? '').join('\n')
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

describe('TLA+ worker concurrency e2e', () => {
  it('fences forgotten memory in cold-seed beforePrompt before session/prompt and retries cleanly', async () => {
    const fixture = await workbenchFixture()
    cleanups.push(() => fixture.close())
    const wireLog = join(fixture.isolation.root, 'privacy-cold.wire')
    const taskPrompt = 'privacy-cold-' + randomUUID()
    await fixture.start({
      usage: true,
      configGates: ['setup-privacy'],
      steps: [],
      variants: [
        { channel: 'worker', startsWith: taskPrompt, steps: [chunk('cold-seed-settled')] },
      ],
    }, { fakeWireLog: wireLog })

    const publicFact = 'pub-' + randomUUID()
    const secret = 'mem-' + randomUUID()
    const secretId = randomUUID()
    {
      using db = openDatabase(fixture.isolation.database)
      const rev = memoryRevision(db)
      const now = Date.now()
      const insert = db.prepare(`
        INSERT INTO memory_items(id,category,fact_key,content,status,created_revision,created_at_ms,updated_at_ms)
        VALUES(?,'preference',?,?,'active',?,?,?)
      `)
      insert.run(randomUUID(), 'pub-key-' + randomUUID(), publicFact, rev, now, now)
      insert.run(secretId, 'secret-key-' + randomUUID(), secret, rev, now, now)
      expect(workerMemoryAt(db, memoryRevision(db)).map((m) => m.content)).toEqual(expect.arrayContaining([publicFact, secret]))
    }

    const threads = threadApi(fixture)
    const created = await threads.create({ localId: randomUUID(), title: 'Privacy cold fence', text: taskPrompt })
    const threadId = created.taskThread.sessionId
    await expect.poll(() => fixture.reached('setup-privacy'), poll).toBe(true)

    const framesAtGate = await readWire(wireLog)
    const setupFrame = framesAtGate.findLast((f) => f.direction === 'in' && f.method === 'session/set_config_option')
    expect(setupFrame).toBeDefined()
    const gatedPid = setupFrame!.pid
    expect(framesAtGate.filter((f) => f.direction === 'in' && f.method === 'session/prompt' && f.pid === gatedPid)).toHaveLength(0)

    expect((await fixture.api('memory/items/' + secretId, 'DELETE')).status).toBe(200)
    await fixture.release('setup-privacy')

    await expect.poll(
      async () => (await threads.messages(threadId)).some((m) => m.role === 'assistant' && m.text.includes('cold-seed-settled')),
      poll,
    ).toBe(true)

    const allFrames = await readWire(wireLog)
    expect(allFrames.filter((f) => f.direction === 'in' && f.method === 'session/prompt' && f.pid === gatedPid)).toHaveLength(0)

    const workerPrompts = allFrames.filter((f) =>
      f.direction === 'in'
      && f.method === 'session/prompt'
      && (f.params?.prompt ?? []).some((b) => b._meta?.['hachimi/context'] === 'origin')
      && promptText(f).includes(taskPrompt))
    expect(workerPrompts).toHaveLength(1)
    expect(promptText(workerPrompts[0]!)).toContain(publicFact)
    for (const f of allFrames.filter((entry) => entry.direction === 'in' && entry.method === 'session/prompt')) {
      expect(promptText(f)).not.toContain(secret)
    }

    using db = openDatabase(fixture.isolation.database)
    const readyBindings = db.prepare("SELECT home_scope, agy_session_id FROM session_bindings WHERE status = 'ready'").all()
    expect(readyBindings).toHaveLength(1)
    expect(db.prepare('SELECT state, home_scope FROM session_deliveries WHERE turn_id = ?').all(created.turn!.id))
      .toEqual([{ state: 'committed', home_scope: readyBindings[0]!.home_scope }])
  }, 25_000)

  it('does not falsely suppress three-way subsession-supervisor after append interrupts', async () => {
    const fixture = await workbenchFixture()
    cleanups.push(() => fixture.close())
    const wireLog = join(fixture.isolation.root, 'append-supervisor.wire')
    const initPrompt = 'append-init-' + randomUUID()
    const append1 = 'append-one-' + randomUUID()
    const append2 = 'append-two-' + randomUUID()

    await fixture.start({
      usage: true,
      steps: [],
      variants: [
        { channel: 'worker', startsWith: initPrompt, ignoreCancel: true, steps: [gate('hold-append'), chunk('第一段已完成')] },
        { channel: 'worker', contains: append2, steps: [chunk('已合并两轮追加，请确认是否继续部署？')] },
        {
          channel: 'router',
          contains: '已合并两轮追加',
          steps: [
            {
              type: 'coord_call',
              name: 'settle_task_thread_checkin',
              callId: 'settle-append-q',
              input: {
                decision: 'ask_user',
                kind: 'question',
                summary: '已合并两轮追加，请决定是否继续部署？',
              },
            },
            chunk('已合并两轮追加，请决定是否继续部署？'),
          ],
        },
      ],
    }, { routerEnabled: true, fakeWireLog: wireLog })

    const threads = threadApi(fixture)
    const created = await threads.create({ localId: randomUUID(), title: 'Append supervisor', text: initPrompt })
    const threadId = created.taskThread.sessionId
    const turn1 = created.turn!
    await expect.poll(() => fixture.reached('hold-append'), poll).toBe(true)

    for (const text of [append1, append2]) {
      const res = await fixture.api('task-threads/' + threadId + '/messages', 'POST', { localId: randomUUID(), text, interrupt: true })
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({ message: { turnId: turn1.id } })
    }

    await fixture.release('hold-append')

    await expect.poll(
      async () => (await threads.messages(threadId, '?taskThreadsV5=1')).some((m) => m.role === 'assistant' && m.text.includes('已合并两轮追加')),
      poll,
    ).toBe(true)

    let successorTurnId = ''
    {
      using db = openDatabase(fixture.isolation.database)
      const row = db.prepare('SELECT successor_turn_id FROM steer_queue WHERE target_turn_id = ? LIMIT 1').get(turn1.id)
      successorTurnId = String(row!.successor_turn_id)
      await expect.poll(
        () => db.prepare('SELECT status FROM task_thread_supervisor_jobs WHERE source_turn_id = ?').get(successorTurnId)?.status,
        poll,
      ).toBe('notified_user')
    }

    const boot = primaryBootstrapSchema.parse(await (await fixture.api('primary/bootstrap?taskThreadsV5=1')).json())
    const checkin = boot.tailMessages.find((m) => m.threadCheckin?.threadSessionId === threadId)
    expect(checkin?.role).toBe('assistant')
    expect(checkin?.threadCheckin).toMatchObject({
      threadSessionId: threadId,
      category: 'question',
      summary: '已合并两轮追加，请决定是否继续部署？',
      resolvedAtMs: null,
    })

    const triageFrames = (await readWire(wireLog)).filter((f) =>
      f.direction === 'in'
      && f.method === 'session/prompt'
      && (f.params?.prompt ?? []).some((b) => b._meta?.['hachimi/context'] === 'subsession-event')
      && promptText(f).includes('已合并两轮追加'))
    expect(triageFrames).toHaveLength(1)
  }, 25_000)

  it('preempts fake-agy thread-auto-compact promptly on user follow-up and protects active auto-compact from prune()', async () => {
    const iso = await createIsolation()
    cleanups.push(() => iso.cleanup())
    const scenarioPath = join(iso.root, 'scenario.json')
    const dumpPath = join(iso.root, 'dump.json')
    const wireLog = join(iso.root, 'compact-e2e.wire')
    const initA = 'compact-a-init-' + randomUUID()
    const followA = 'compact-a-follow-' + randomUUID()
    const initB = 'compact-b-init-' + randomUUID()

    await writeFile(scenarioPath, JSON.stringify({
      usage: true,
      compactGate: 'compact-a',
      steps: [],
      variants: [
        { channel: 'worker', startsWith: initA, steps: [chunk('warm-a-done')] },
        { channel: 'worker', startsWith: followA, steps: [recall, chunk('preempted-resumed-a')] },
        { channel: 'worker', startsWith: initB, steps: [chunk('warm-b-done')] },
      ],
    }))

    const db = openDatabase(iso.database)
    const ac = new AbortController()
    const events = createGatewayEvents()
    const epoch = randomUUID()
    const token = 'compact-test-token'
    const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), ac.signal, 60_000, () => {})
    const launch = {
      executable: iso.executable,
      args: ['acp'],
      cwd: iso.workspace,
      environment: iso.environment,
      fakeAgy: { scenarioPath, dumpPath, gateDir: iso.gateDir, wireLog },
    }
    const cache = await gatewaySessionCache(db, iso.root, {
      path: iso.database,
      token,
      launch,
      workerSessionCache: { idleMs: 60 * 60_000, autoCompactIdleMs: 30 * 60_000, autoCompactThresholdTokens: 500, autoCompactTimeoutMs: 30_000 },
    })
    const scopedLaunch = await cache.scopedLaunch(9, [], [iso.database, iso.database + '-wal', iso.database + '-shm', cache.root])
    const executor = new AgyAcpExecutor({ ...launch, scopedLaunch, sessionCache: cache.local, cancelMs: 10_000 }, () => {}, () => {})
    const sessionId = initializePrimary(db, Date.now())
    const attachments = createAttachmentStore(db, iso.root)
    const budget = createMemoryBudget({ maxPhysicalWorkerSlots: 1, probe: () => ({ hostMemAvailable: 2 ** 33, cgroupAvailable: Infinity }) })
    await mkdir(join(iso.workspace, 'reports'), { recursive: true, mode: 0o750 })
    const threadHooks = { workerEnabled: true, desktopEnabled: false, created() {}, publish() {}, directory: (cwd: string) => ({ cwd, branchLabel: null }) }
    const worker = createPrimaryWorker({
      db, sessionCache: cache, executor, events, permissions, workspace: iso.workspace, attachments, fake: true,
      scopedReports: true, desktopAutomationEnabled: false, modelRouter: new AdaptiveModelRouter(db), threadHooks,
    })
    let scheduler!: ReturnType<typeof createPrimaryScheduler>
    const maintenance = createThreadAutoCompact({
      db, sessionCache: cache, executor, events, permissions, workspace: iso.workspace, attachments, fake: true,
      scopedReports: true, desktopAutomationEnabled: false, modelRouter: new AdaptiveModelRouter(db), threadHooks,
      cache, sessionId, shutdown: ac.signal, budget, wake: () => scheduler.wake(),
    })
    cache.registerMaintenance(() => maintenance.preemptAll())
    scheduler = createPrimaryScheduler({
      db, sessionId, epoch, shutdown: ac.signal, budget, maintenance,
      async execute(task: TurnV2) {
        const ctrl = new AbortController()
        const state: { drained: boolean; quiescence?: Promise<unknown> } = { drained: true }
        const res = await worker.execute(task, AbortSignal.any([ac.signal, ctrl.signal]), state)
        await state.quiescence?.catch(() => undefined)
        completeTask(db, task, res.status, Date.now(), res.failureReason ?? null, res.status === 'completed' ? res.reply : undefined, false, res.compactNotice)
        scheduler.wake()
      },
    })
    const taskThreads = createTaskThreadOrchestrator({
      db, sessionId, epoch, events, shutdown: ac.signal, attachmentsEnabled: true, workerEnabled: true, desktopEnabled: false,
      timeline() {}, admitted: () => scheduler.wake(), stop() { throw new Error('unexpected stop') },
    })
    const workbench = createWorkbench({
      db, sessionId, epoch, attachments, attachmentsEnabled: true, desktopEnabled: false, desktopAutomationEnabled: false,
      vaultStatus: () => 'ready', events, onMemoryChanged: cache.contextChanged,
      primary: { post() {}, stop() {}, config() {}, workerSlots: 1, routerEnabled: false } as unknown as Gateway['workbench'] & never,
    } as unknown as Parameters<typeof createWorkbench>[0])
    const gateway = { auth: createAuth(token, db), interactiveEnabled: true, localMode: false, taskThreads, workbench } as unknown as Gateway
    const server = createServer(createRestHandler(gateway))
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const port = (server.address() as { port: number }).port
    const api = (path: string, method: string, body?: unknown) => fetch(`http://127.0.0.1:${port}/api/` + path, {
      method,
      headers: { authorization: 'Bearer ' + token, ...(body !== undefined && { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })

    cleanups.push(async () => {
      ac.abort()
      await writeFile(join(iso.gateDir, 'compact-b.release'), '').catch(() => undefined)
      await maintenance.close()
      await scheduler.close()
      await executor.close()
      permissions.close()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      db.close()
    })

    // Sub-case A: Preemption on user follow-up
    const threadA = taskThreads.create({ localId: randomUUID(), title: 'Compact A', text: initA }).taskThread.sessionId
    await expect.poll(() => taskThreads.bootstrap(threadA, 20, 20).taskThread.status, poll).toBe('completed')
    const bindingA = db.prepare("SELECT chain_id, agy_session_id, home_scope FROM session_bindings WHERE chain_id IS NOT NULL AND status = 'ready'").get()!
    const chainA = String(bindingA.chain_id)
    const agyA = String(bindingA.agy_session_id)
    const reportsBefore = new Set(await readdir(join(iso.workspace, 'reports')))
    db.prepare('UPDATE session_bindings SET last_model_call_ms = ?, estimated_context_tokens = 1000 WHERE home_scope = ?')
      .run(Date.now() - 31 * 60_000, String(bindingA.home_scope))

    maintenance.scan()
    await expect.poll(() => stat(join(iso.gateDir, 'compact-a.reached')).then(() => true, () => false), poll).toBe(true)
    const compactReports = (await readdir(join(iso.workspace, 'reports'))).filter((d) => !reportsBefore.has(d))
    expect(compactReports).toHaveLength(1)

    const preemptStart = performance.now()
    const postFollow = await api(`task-threads/${threadA}/messages`, 'POST', { localId: randomUUID(), text: followA })
    expect(postFollow.status).toBe(200)
    await expect.poll(() => taskThreads.messages(threadA, { limit: 20 }).some((m) => m.text.includes(initA) && m.role === 'assistant'), poll).toBe(true)
    expect(performance.now() - preemptStart).toBeLessThan(5_000)
    await expect.poll(() => maintenance.activeSessionIds(), poll).toEqual([])
    expect(await readdir(join(iso.workspace, 'reports'))).not.toContain(compactReports[0])

    const framesA = await readWire(wireLog)
    expect(framesA.some((f) => f.direction === 'in' && f.method === 'session/cancel' && f.params?.sessionId === agyA)).toBe(true)
    expect(framesA.filter((f) => f.direction === 'in' && f.method === 'session/new' && String(f.params?.cwd).includes(chainA))).toHaveLength(1)
    expect(framesA.filter((f) => f.direction === 'in' && f.method === 'session/resume' && f.params?.sessionId === agyA).length).toBeGreaterThanOrEqual(2)

    // Sub-case B: prune() safety on memory forget while auto-compact is alive/draining
    const memId = randomUUID()
    db.prepare(`INSERT INTO memory_items(id,category,fact_key,content,status,created_revision,created_at_ms,updated_at_ms)
      VALUES(?,'preference',?,'compact-prune-fact','active',?,?,?)`).run(memId, 'k-' + randomUUID(), memoryRevision(db), Date.now(), Date.now())

    const threadB = taskThreads.create({ localId: randomUUID(), title: 'Compact B', text: initB }).taskThread.sessionId
    await expect.poll(() => taskThreads.bootstrap(threadB, 20, 20).taskThread.status, poll).toBe('completed')
    const bindingB = db.prepare(`SELECT b.chain_id, b.home_scope FROM session_bindings b
      JOIN task_chains c ON c.id = b.chain_id WHERE c.thread_session_id = ? AND b.status = 'ready'`).get(threadB)!
    const chainB = String(bindingB.chain_id)
    const homeB = String(bindingB.home_scope)

    await writeFile(scenarioPath, JSON.stringify({
      usage: true,
      compactGate: 'compact-b',
      ignoreCancel: true,
      steps: [],
    }))
    db.prepare('UPDATE session_bindings SET last_model_call_ms = ?, estimated_context_tokens = 1000 WHERE home_scope = ?')
      .run(Date.now() - 31 * 60_000, homeB)
    maintenance.scan()
    await expect.poll(() => stat(join(iso.gateDir, 'compact-b.reached')).then(() => true, () => false), poll).toBe(true)

    expect((await api('memory/items/' + memId, 'DELETE')).status).toBe(200)
    await cache.prune()

    const workdirB = join(iso.workspace, '.hachimi-worker', chainB)
    expect((await stat(workdirB)).isDirectory()).toBe(true)
    expect(db.prepare('SELECT auto_compact_epoch, purged_at_ms, workdir_purged_at_ms FROM session_bindings WHERE home_scope = ?').get(homeB))
      .toMatchObject({ auto_compact_epoch: expect.any(String), purged_at_ms: null, workdir_purged_at_ms: null })

    await writeFile(join(iso.gateDir, 'compact-b.release'), '')
    await expect.poll(() => maintenance.activeSessionIds(), poll).toEqual([])
    await expect.poll(
      () => db.prepare('SELECT purged_at_ms FROM session_bindings WHERE home_scope = ?').get(homeB)?.purged_at_ms,
      poll,
    ).toEqual(expect.any(Number))
    await expect(stat(workdirB)).rejects.toMatchObject({ code: 'ENOENT' })
  }, 30_000)
})
