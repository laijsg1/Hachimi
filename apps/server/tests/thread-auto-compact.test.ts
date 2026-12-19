import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { constants } from 'node:fs'
import * as fs from 'node:fs/promises'
import { expect, it, vi } from 'vitest'
import type { TurnV2 } from '@hachimi/protocol'
import type { AgentExecutor } from '../src/acp/agent-executor.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import { createMcpBroker } from '../src/services/mcp-broker.ts'
import { workerMcpSignature } from '../src/services/worker-tools.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { claimNextSupervisorJob, commitSupervisorAutoReply } from '../src/db/subsession-supervisor.ts'
import { autoCompactCandidates } from '../src/db/session-bindings.ts'
import { claimTask, completeTask, findTask, readTurnInput } from '../src/db/primary-tasks.ts'
import { saveState } from '../src/db/runtime-state.ts'
import { initializeMemory, workerMemoryPrivacyRevision } from '../src/db/memory-items.ts'
import { readThreadCompactHistory, readValidTaskThreadCompaction, saveTaskThreadCompaction } from '../src/db/task-threads.ts'
import { admitTaskThreadCompact, admitTaskThreadMessage, createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { AdaptiveModelRouter } from '../src/services/adaptive-model-router.ts'
import { createAttachmentStore, maxPromptBytes } from '../src/services/attachments.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { gatewayOptions } from '../src/services/gateway-options.ts'
import { gatewaySessionCache } from '../src/services/gateway-session-cache.ts'
import { createMemoryBudget } from '../src/services/memory-budget.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryScheduler } from '../src/services/primary-scheduler.ts'
import { computeAutoCompactScanIntervalMs, createThreadAutoCompact } from '../src/services/thread-auto-compact.ts'
import { prepareWorkerAttempt } from '../src/services/worker-attempt-environment.ts'
import { prepareWorkerContinuation } from '../src/services/worker-continuation.ts'
import { createWorkerModelRouting } from '../src/services/worker-model-routing.ts'

vi.mock(import('node:fs/promises'), async original => {
  const fs = await original()
  return { ...fs, copyFile: vi.fn(fs.copyFile) }
})

it.each(['completed', 'auto-reply', 'cancel-after-compact', 'queued', 'manual', 'failed', 'preempted', 'fence-lost'] as const)('keeps the correct idle snapshot and watermarks when maintenance is %s', async outcome => {
  const workspace = await mkdtemp(join(tmpdir(), 'hachimi-compact-'))
  using db = openDatabase(':memory:')
  const ac = new AbortController()
  const events = createGatewayEvents()
  const epoch = randomUUID()
  const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), ac.signal, 60_000, () => {})
  const proceed = Promise.withResolvers<void>()
  let scheduler: ReturnType<typeof createPrimaryScheduler> | undefined
  const sameThread = outcome === 'queued' || outcome === 'manual'
  const success = outcome === 'completed' || outcome === 'auto-reply' || outcome === 'cancel-after-compact'
  let maintenance: ReturnType<typeof createThreadAutoCompact> | undefined
  const broker = outcome === 'auto-reply' ? await createMcpBroker({ db, runEpoch: epoch, events, permissions,
    vault: createVaultStore(workspace, join(workspace, 'keys')) }) : undefined
  try {
    const cache = await gatewaySessionCache(db, workspace, {
      ...gatewayOptions({ HACHIMI_DATABASE: join(workspace, 'db'), HACHIMI_AUTH_TOKEN: randomUUID() }),
      launch: { executable: 'agy', args: [], cwd: workspace, fakeAgy: { scenarioPath: 's', dumpPath: 'd', gateDir: workspace } },
    })
    const sessionId = initializePrimary(db, Date.now())
    const fact = randomUUID()
    initializeMemory(db, { user: fact }, Date.now())
    const admitted = transaction(db, () => createTaskThreadInTransaction(db, sessionId, { localId: randomUUID(), text: randomUUID() },
      { now: Date.now(), runEpoch: epoch, maxPromptBytes }, { key: randomUUID() }))
    if (admitted.result !== 'created') throw Error(admitted.result)
    let task = claimTask(db, sessionId, 'worker', epoch, Date.now())!
    if (outcome === 'auto-reply') {
      completeTask(db, task, 'completed', Date.now(), null, { text: 'ready', attachments: [] })
      expect(claimNextSupervisorJob(db, sessionId, Date.now())?.sourceTurnId).toBe(task.id)
      const job = commitSupervisorAutoReply(db, { sourceTurnId: task.id, primarySessionId: sessionId, threadSessionId: task.sessionId,
        replyText: 'continue', reason: 'grounded', expectedPrivacyRevision: workerMemoryPrivacyRevision(db), now: Date.now() })
      expect(job).toHaveProperty('turn')
      task = claimTask(db, sessionId, 'worker', epoch, Date.now())!
    }
    const providerId = randomUUID()
    const file = '.fake-agy/sessions/' + providerId + '.json'
    const setup = { sessionId: providerId, processId: randomUUID(), processGeneration: 1, path: 'new' as const,
      model: 'hydrogen', thought: 'medium', providerVersion: '1.0' }
    const { copyFile: originalCopy } = await vi.importActual<typeof fs>('node:fs/promises')
    // Node's optional FICLONE flag falls back to a byte copy on filesystems without reflinks.
    const copies = vi.mocked(fs.copyFile).mockReset()
    if (outcome === 'failed') copies.mockImplementation((source, destination, flags) => {
      expect(flags).toBe(constants.COPYFILE_FICLONE)
      return originalCopy(source, destination)
    })
    let maintenanceReport: string | undefined
    const started = Promise.withResolvers<void>(), wake = Promise.withResolvers<void>()
    const executor: AgentExecutor = { sessionCacheBackend: 'local', async close() {}, async execute(turn) {
      const c = turn.continuation!
      maintenanceReport = join(workspace, 'reports', c.activation.reportScope)
      await mkdir(maintenanceReport, { recursive: true })
      await writeFile(join(maintenanceReport, 'partial.txt'), 'partial')
      expect(turn.mcpServers).toEqual([])
      const home = await cache.local.activate(c.activation, true)
      try {
        expect(await readFile(join(home.home, file), 'utf8')).toBe('original')
        expect(await c.blocks('delta')).toMatchObject([{ type: 'text', text: expect.stringContaining('/compact') }])
        const resumed = { ...setup, path: 'resume' as const }
        c.beforePrompt(resumed)
        await writeFile(join(home.home, file), 'compacted')
        expect(await readFile(join(cache.root, 'store', c.activation.homeScope, providerId + '.json'), 'utf8')).toBe('original')
        started.resolve()
        if (sameThread || outcome === 'preempted') {
          await new Promise(resolve => turn.signal.addEventListener('abort', resolve, { once: true }))
          await home.finish()
          return 'cancelled'
        }
        await proceed.promise
        if (outcome === 'failed') {
          await home.finish()
          return 'failed'
        }
        c.onQuiescent({ setup: resumed, sent: true, drained: true, cached: await home.finish(providerId), contextTokens: 1200 })
        if (outcome === 'fence-lost') db.prepare('UPDATE session_bindings SET version=version+1 WHERE home_scope=?').run(c.activation.homeScope)
        return 'completed'
      } catch (error) { started.reject(error); await home.finish(); throw error }
    } }
    const ctx = { db, workspace, events, executor, broker, permissions, sessionCache: cache, desktopAutomationEnabled: false,
      fake: true, attachments: createAttachmentStore(db, workspace), modelRouter: new AdaptiveModelRouter(db) }
    async function prepare(task: TurnV2) {
      const environment = await prepareWorkerAttempt(ctx, task, ac.signal, 1)
      if ('error' in environment) throw Error(environment.error)
      const routingContext = { complexityScore: 0.2, multimodal: false, desktop: false }
      return prepareWorkerContinuation({ db, cache, task, attempt: 1, environment,
        routing: createWorkerModelRouting(db, ctx.modelRouter, task, environment.input.routing, routingContext, 1),
        mcpSignature: broker && workerMcpSignature(broker, { memory: broker.memoryEnabled(task), handback: broker.handbackEnabled(task),
          recall: false, connectors: [], workbench: [] }),
        routingContext, mcpServers: [], signal: ac.signal, workspace, revoke() {}, delta: async () => [], seed: async () => [], deltaText: 'seed' })
    }
    const { continuation } = await prepare(task)
    const activation = continuation.activation
    const home = await cache.local.activate(activation, true)
    await mkdir(join(home.home, '.fake-agy/sessions'), { recursive: true, mode: 0o700 })
    await writeFile(join(home.home, file), 'original', { mode: 0o600 })
    continuation.beforePrompt(setup)
    const lastCall = Date.now() - 31 * 60_000
    continuation.onQuiescent({ setup, sent: true, drained: true, cached: await home.finish(providerId), modelCallMs: lastCall, contextTokens: 65000 })
    completeTask(db, task, 'completed', Date.now(), null, { text: randomUUID(), attachments: [] })
    if (outcome === 'completed') {
      const request = admitTaskThreadCompact(db, sessionId, task.sessionId, { localId: randomUUID() }, { now: Date.now(), runEpoch: epoch })
      if (request.result !== 'created') throw Error(request.result)
      const manual = claimTask(db, sessionId, 'worker', epoch, Date.now())!
      completeTask(db, manual, 'completed', Date.now(), null, undefined, false, 'compacted')
      db.prepare('UPDATE turn_inputs SET allow_desktop=1-allow_desktop WHERE turn_id=?').run(manual.id)
      db.prepare(`INSERT INTO session_deliveries(id, home_scope, turn_id, generation, attempt_no, run_epoch, fence, origin_message_id, members_json, target_json, state)
        SELECT ?, home_scope, ?, 1, 1, run_epoch, fence+1, ?, members_json, target_json, 'committed' FROM session_deliveries WHERE turn_id=?`)
        .run(randomUUID(), manual.id, manual.userMessageId, task.id)
    }
    db.prepare('UPDATE task_threads SET last_active_at_ms=? WHERE session_id=?').run(lastCall, task.sessionId)
    const candidates = (age: number) => autoCompactCandidates(db, lastCall + age, cache.maintenanceLimits)
    expect(candidates(30 * 60_000 - 1)).toEqual([])
    expect(candidates(30 * 60_000)).toEqual([task.sessionId])
    expect(candidates(55 * 60_000)).toEqual([])
    const summary = randomUUID()
    expect(saveTaskThreadCompaction(db, task.sessionId, summary, 1, workerMemoryPrivacyRevision(db), Date.now())).toBe(true)
    const sidebar = () => db.prepare('SELECT latest_preview,last_active_at_ms FROM task_threads WHERE session_id=?').get(task.sessionId)
    const label = () => db.prepare('SELECT status_label FROM task_threads WHERE session_id=?').get(task.sessionId)?.status_label
    const outbox = () => db.prepare('SELECT id FROM delivery_outbox ORDER BY id').all()
    const priorOutbox = outbox()
    const before = sidebar()
    let admittedSidebar = before
    const published: string[] = []
    events.subscribe(frame => { if (frame.type === 'message.created') published.push(frame.message.id) }, 'active', () => true, 2, 3)
    const budget = createMemoryBudget({ maxPhysicalWorkerSlots: sameThread ? 2 : 1,
      probe: () => ({ hostMemAvailable: 2 ** 33, cgroupAvailable: Infinity }) })
    const launches: string[] = []
    let queuedId: string | undefined
    const nudges: string[] = []
    maintenance = createThreadAutoCompact({ ...ctx, cache, sessionId, shutdown: ac.signal, budget,
      nudgeMemory(id) { nudges.push(id) },
      wake() { scheduler!.wake(); wake.resolve() },
      threadHooks: { workerEnabled: true, desktopEnabled: false, created() {}, directory: cwd => ({ cwd, branchLabel: null }),
        publish(id) {
          if (label() !== '正在自动压缩上下文…') return
          expect(sidebar()).toEqual(before)
          expect(maintenance!.activeSessionIds()).toContain(id)

        } },
    })
    scheduler = createPrimaryScheduler({ db, sessionId, epoch, shutdown: ac.signal, budget, maintenance,
      async execute(claimed) { launches.push(claimed.id) } })
    maintenance.scan()
    expect(maintenance.activeSessionIds()).toEqual([task.sessionId])
    await Promise.race([started.promise, wake.promise.then(() => { throw Error('maintenance exited before activation') })])
    expect(nudges).toEqual([task.sessionId])
    expect(label()).toBe('正在自动压缩上下文…')
    expect(copies).toHaveBeenCalledWith(expect.any(String), expect.any(String), constants.COPYFILE_FICLONE)
    expect(launches).toEqual([])
    if (sameThread) {
      const options = { now: Date.now(), runEpoch: epoch, maxPromptBytes }
      const result = outcome === 'manual' ? admitTaskThreadCompact(db, sessionId, task.sessionId, { localId: randomUUID() }, options)
        : admitTaskThreadMessage(db, task.sessionId, { localId: randomUUID(), text: randomUUID(), interrupt: true }, options)
      if (result.result !== 'created') throw Error(result.result)
      expect(result.turn.executionStatus).toBe('queued')
      queuedId = result.turn.id
      admittedSidebar = sidebar()
      scheduler!.wake()
    }
    if (outcome === 'preempted') {
      const other = transaction(db, () => createTaskThreadInTransaction(db, sessionId, { localId: randomUUID(), text: randomUUID() },
        { now: Date.now(), runEpoch: epoch, maxPromptBytes }, { key: randomUUID() }))
      if (other.result !== 'created') throw Error(other.result)
      queuedId = other.turn.id
      scheduler.wake()
    }
    const releasedAt = performance.now()
    proceed.resolve()
    if (queuedId) {
      await expect.poll(() => launches, { timeout: 1000, interval: 5 }).toEqual([queuedId])
      expect(performance.now() - releasedAt).toBeLessThan(1000)
    }
    await wake.promise
    expect(maintenanceReport).toBeDefined()
    await expect(fs.stat(maintenanceReport!)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(label()).toBeNull()
    expect(sidebar()).toEqual(admittedSidebar)
    expect(outbox()).toEqual(priorOutbox)
    expect(readValidTaskThreadCompaction(db, task.sessionId)?.summary).toBe(summary)
    const row = db.prepare('SELECT * FROM session_bindings WHERE home_scope=?').get(activation.homeScope)!
    expect(row).toMatchObject({ memory_reseed_pending: Number(success), auto_compact_epoch: null, status: 'ready', auto_compact_failures: outcome === 'fence-lost' || outcome === 'failed' ? 1 : 0, last_model_call_ms: lastCall,
      estimated_context_tokens: success ? 1200 : 65000, auto_compacted_at_ms: success ? lastCall : null })
    expect(db.prepare('SELECT count(*) AS n FROM session_deliveries WHERE home_scope=?').get(activation.homeScope)).toEqual({ n: outcome === 'completed' ? 2 : 1 })
    const notices = db.prepare("SELECT * FROM messages WHERE session_id=? AND kind='system_notice' AND turn_id IS NULL").all(task.sessionId)
    expect(notices).toHaveLength(success ? 1 : 0)
    if (success) {
      expect(candidates(31 * 60_000)).toEqual([])
      expect(notices[0]).toMatchObject({ role: 'system', text: '已自动压缩上下文（当前约 1k tokens）' })
      expect(published).toEqual([notices[0]!.id])
      expect(readThreadCompactHistory(db, task.sessionId, 100).messages.map(m => m.text)).not.toContain(notices[0]!.text)
    }
    if (outcome === 'manual') {
      const claimed = findTask(db, queuedId!)!
      expect(readTurnInput(db, claimed.id).operationKind).toBe('compact')
      completeTask(db, claimed, 'completed', Date.now(), null, undefined, false, 'manual compact')
    }
    let follow: TurnV2
    if (outcome === 'queued') follow = findTask(db, queuedId!)!
    else {
      const posted = admitTaskThreadMessage(db, task.sessionId, { localId: randomUUID(), text: randomUUID() },
        { now: Date.now(), runEpoch: epoch, maxPromptBytes })
      if (posted.result !== 'created') throw Error(posted.result)
      follow = claimTask(db, sessionId, 'worker', epoch, Date.now())!
      expect(follow.id).toBe(posted.turn.id)
    }
    const resumed = await prepare(follow)
    expect(resumed.continuation.activation).toMatchObject({ sessionId: providerId, homeScope: activation.homeScope, expectedEpoch: row.last_run_epoch })
    const next = await cache.local.activate(resumed.continuation.activation, true)
    const blocks = await resumed.continuation.blocks('delta')
    expect(await readFile(join(next.home, file), 'utf8')).toBe(success ? 'compacted' : 'original')
    if (outcome === 'cancel-after-compact') {
      const proof = { ...setup, path: 'resume' as const }
      expect(JSON.stringify(blocks)).toContain(fact)
      resumed.continuation.beforePrompt(proof)
      resumed.continuation.onQuiescent({ setup: proof, cached: await next.finish(providerId), drained: true, sent: true, modelCallMs: Date.now(), contextTokens: 1000 })
      completeTask(db, follow, 'cancelled', Date.now(), null)
      const pending = () => db.prepare('SELECT memory_reseed_pending FROM session_bindings WHERE home_scope=?').get(activation.homeScope)?.memory_reseed_pending
      expect(pending()).toBe(1)
      async function followup() {
        admitTaskThreadMessage(db, task.sessionId, { localId: randomUUID(), text: randomUUID() }, { now: Date.now(), runEpoch: epoch, maxPromptBytes })
        const turn = claimTask(db, sessionId, 'worker', epoch, Date.now())!
        const { continuation } = await prepare(turn)
        expect(continuation.activation.homeScope).toBe(activation.homeScope)
        const blocks = await continuation.blocks('delta')
        continuation.beforePrompt(proof)
        continuation.onQuiescent({ setup: proof, cached: true, drained: true, sent: true, modelCallMs: Date.now(), contextTokens: 1000 })
        completeTask(db, turn, 'completed', Date.now(), null, { text: 'done', attachments: [] })
        return blocks.filter(block => block.type === 'text')
      }
      expect(JSON.stringify(await followup())).toContain(fact)
      expect(pending()).toBe(0)
      expect(await followup()).toEqual([])

      // Same identity with new content, then a renamed identity, on consecutive warm turns.
      const revised = randomUUID()
      db.prepare("UPDATE memory_items SET status='superseded',retired_revision=2 WHERE status='active'").run()
      const insert = db.prepare(`INSERT INTO memory_items(id,category,fact_key,content,status,created_revision,created_at_ms,updated_at_ms)
        VALUES (?,'user_profile',?,?,'active',?,1,1)`)
      insert.run('second', 'legacy_user_000000', revised, 2)
      saveState(db, 'memory_revision', '2')
      const changed = await followup()
      expect(changed).toMatchObject([{ text: expect.stringContaining('- [u1]\n+ [u2] ' + revised), _meta: { 'hachimi/context': 'memory-update' } }])
      expect(changed[0]?.text).not.toContain(fact)
      db.exec("UPDATE memory_items SET status='superseded',retired_revision=3 WHERE id='second'")
      const renamed = randomUUID()
      insert.run('third', 'renamed-key', renamed, 3)
      saveState(db, 'memory_revision', '3')
      expect(await followup()).toMatchObject([{ text: expect.stringContaining('- [u2]\n+ [u3] ' + renamed) }])
    } else {
      resumed.continuation.onQuiescent({ cached: await next.finish(undefined, true), drained: true, sent: false })
    }
  } finally {
    ac.abort()
    proceed.resolve()
    await maintenance?.close()
    await scheduler?.close()
    await broker?.close()
    permissions.close()
    await rm(workspace, { recursive: true, force: true })
  }
})

it('computes adaptive auto-compact scan intervals and schedules the expected timer', async () => {
  expect(computeAutoCompactScanIntervalMs(30 * 60_000)).toBe(60_000)
  expect(computeAutoCompactScanIntervalMs(1_500)).toBe(500)
  expect(computeAutoCompactScanIntervalMs(1)).toBe(100)

  const spy = vi.spyOn(globalThis, 'setInterval')
  using db = openDatabase(':memory:')
  const workspace = await mkdtemp(join(tmpdir(), 'hachimi-compact-timer-'))
  const ac = new AbortController()
  const permissions = createPermissionCoordinator(db, randomUUID(), createGatewayEvents(), createGatewayGates(), ac.signal, 60_000, () => {})
  const maintenances: Array<ReturnType<typeof createThreadAutoCompact>> = []
  const makeContext = (autoCompactIdleMs: number) => ({
    db,
    cache: { maintenanceLimits: { idleMs: 60 * 60_000, autoCompactIdleMs, autoCompactThresholdTokens: 500, autoCompactTimeoutMs: 30_000 } },
    shutdown: ac.signal,
    wake() {},
    sessionId: 'primary',
  }) as unknown as Parameters<typeof createThreadAutoCompact>[0]
  try {
    const shortTimer = createThreadAutoCompact(makeContext(1_500))
    maintenances.push(shortTimer)
    expect(spy).toHaveBeenLastCalledWith(expect.any(Function), 500)

    const defaultTimer = createThreadAutoCompact(makeContext(30 * 60_000))
    maintenances.push(defaultTimer)
    expect(spy).toHaveBeenLastCalledWith(expect.any(Function), 60_000)

    const callsBeforeDisabled = spy.mock.calls.length
    const disabledTimer = createThreadAutoCompact(makeContext(0))
    maintenances.push(disabledTimer)
    expect(spy.mock.calls.length).toBe(callsBeforeDisabled)

    const realCache = await gatewaySessionCache(db, workspace, {
      ...gatewayOptions({ HACHIMI_DATABASE: join(workspace, 'db'), HACHIMI_AUTH_TOKEN: randomUUID() }),
      launch: { executable: 'agy', args: [], cwd: workspace, fakeAgy: { scenarioPath: 's', dumpPath: 'd', gateDir: workspace } },
    })
    const realDefaultTimer = createThreadAutoCompact({
      db,
      workspace,
      events: createGatewayEvents(),
      executor: { sessionCacheBackend: 'local', async close() {}, async execute() { return 'completed' } },
      permissions,
      sessionCache: realCache,
      desktopAutomationEnabled: false,
      fake: true,
      attachments: createAttachmentStore(db, workspace),
      modelRouter: new AdaptiveModelRouter(db),
      cache: realCache,
      budget: createMemoryBudget({ maxPhysicalWorkerSlots: 1, probe: () => ({ hostMemAvailable: 2 ** 33, cgroupAvailable: Infinity }) }),
      shutdown: ac.signal,
      wake() {},
      sessionId: 'primary',
    })
    maintenances.push(realDefaultTimer)
    expect(spy).toHaveBeenLastCalledWith(expect.any(Function), 60_000)
  } finally {
    ac.abort()
    await Promise.all(maintenances.map(m => m.close()))
    permissions.close()
    spy.mockRestore()
    await rm(workspace, { recursive: true, force: true })
  }
})
