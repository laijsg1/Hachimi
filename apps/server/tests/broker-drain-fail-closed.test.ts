import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { McpServer } from '@agentclientprotocol/sdk'
import { projectTurnV1 } from '@hachimi/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { AgyAcpExecutor } from '../src/acp/agy-acp-executor.ts'
import type { connectAcpClient } from '../src/acp/acp-client.ts'
import * as launcher from '../src/acp/process-launcher.ts'
import { processPromptUsage } from '../src/acp/prompt-usage.ts'
import { openDatabase } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask } from '../src/db/primary-tasks.ts'
import { beginCancellation, settleCancellation } from '../src/db/steering.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import type { ModelUsageSink, UsageAttempt, UsageCapture } from '../src/model-usage-types.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { AdaptiveModelRouter } from '../src/services/adaptive-model-router.ts'
import { createAttachmentStore } from '../src/services/attachments.ts'
import { mountDesktop } from '../src/services/broker-desktop.ts'
import { createBrokerGrants } from '../src/services/broker-grants.ts'
import { BrokerError } from '../src/services/broker-http.ts'
import { createDesktopControlClient } from '../src/services/desktop-control-client.ts'
import { createDesktopLease, desktopTarget } from '../src/services/desktop-lease.ts'
import { createDesktopMcpBridge, desktopMcpTarget } from '../src/services/desktop-mcp-bridge.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { gatewaySessionCache } from '../src/services/gateway-session-cache.ts'
import { createMcpBroker } from '../src/services/mcp-broker.ts'
import { createMemoryBudget } from '../src/services/memory-budget.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryOrchestrator } from '../src/services/primary-orchestrator.ts'
import { createPrimaryWorker } from '../src/services/primary-worker.ts'
import { createTurnProgress } from '../src/services/turn-progress.ts'
import { mountWorkerTools } from '../src/services/worker-tools.ts'
import type { WorkbenchTools } from '../src/services/workbench-tools.ts'

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function makeTask(db: ReturnType<typeof openDatabase>, epoch: string, now = Date.now()) {
  const sessionId = initializePrimary(db, now)
  admitPrimaryMessage(db, sessionId, { localId: randomUUID(), text: 'Check public docs' }, {
    now, runEpoch: epoch, deterministic: true, desktop: false, maxPromptBytes: 1_000_000,
  })
  const task = claimTask(db, sessionId, 'worker', epoch, now + 1)!
  return { sessionId, task }
}

async function callBrokerTool(url: string, authHeader: string, toolName: string) {
  const post = (body: object) => fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: authHeader },
    body: JSON.stringify(body),
  })
  await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } })
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' })
  return post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: toolName, arguments: {} } })
}

function httpAuthHeader(server: McpServer | undefined) {
  if (!server || !('type' in server) || server.type !== 'http') return ''
  return server.headers.find((h) => h.name === 'Authorization')?.value ?? ''
}

function makeHungWorkbenchTools(started: PromiseWithResolvers<void>, release: PromiseWithResolvers<void>): WorkbenchTools {
  return new Map([['hung_tool', {
    definition: {
      name: 'hung_tool',
      description: 'Test tool that ignores abort until released',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
    },
    access: 'read',
    prepare: () => ({
      input: {},
      async run() {
        started.resolve()
        await release.promise
        return { ok: true }
      },
    }),
  }]])
}

it('bounds grant.drain() with drainTimeoutMs, shares one memoized promise, and latches timeout false', async () => {
  expect(() => createBrokerGrants(() => true, 60_000, 0)).toThrow('broker_drain_timeout_invalid')
  expect(() => createBrokerGrants(() => true, 60_000, -5)).toThrow('broker_drain_timeout_invalid')
  expect(() => createBrokerGrants(() => true, 60_000, 1.5)).toThrow('broker_drain_timeout_invalid')

  using db = openDatabase(':memory:')
  const epoch = randomUUID()
  const { task } = makeTask(db, epoch)
  const progress = createTurnProgress(projectTurnV1(task), createGatewayEvents())
  cleanups.push(() => progress.stop())

  const grants = createBrokerGrants(() => true, 60_000, 40)
  const issued = grants.issue({
    turnId: task.id, runEpoch: task.runEpoch, executionGeneration: task.generation, memory: true,
  }, task, progress, new AbortController().signal)

  expect(await issued.drain()).toBe(true)

  const hung = Promise.withResolvers<void>()
  const tracked = grants.track(issued.grant, hung.promise)
  issued.revoke()

  const first = issued.drain()
  const second = issued.drain()
  expect(first).toBe(second)
  await expect(Promise.all([first, second])).resolves.toEqual([false, false])

  // Even after the hung dispatch eventually finishes, timeout remains latched false.
  hung.resolve()
  await tracked
  await expect(issued.drain()).resolves.toBe(false)
})

it('memoizes tools.revoke(), logs once on timeout, and isolates synchronous revoker throws', async () => {
  using db = openDatabase(':memory:')
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-drain-tools-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const epoch = randomUUID()
  const { task } = makeTask(db, epoch)
  const events = createGatewayEvents()
  const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), new AbortController().signal, 60_000, () => {})
  cleanups.push(() => permissions.close())
  const vault = createVaultStore(dir, join(dir, 'keys.json'))
  const broker = await createMcpBroker({ db, runEpoch: epoch, events, permissions, vault, drainTimeoutMs: 40 })
  cleanups.push(() => broker.close())

  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  broker.setWorkbenchTools(makeHungWorkbenchTools(started, release))

  const progress = createTurnProgress(projectTurnV1(task), events)
  cleanups.push(() => progress.stop())
  const tools = mountWorkerTools(broker, task, progress, new AbortController().signal, {
    connectors: [],
    workbench: broker.workbenchDefinitions(task),
    recall: false,
    onExternalCall: () => {},
  })

  const workbenchServer = tools.servers.find((s) => s.name === 'hachimi_workbench')
  const auth = httpAuthHeader(workbenchServer)
  const inFlight = callBrokerTool(broker.url, auth, 'hung_tool').catch(() => undefined)
  await started.promise

  const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  const [r1, r2] = await Promise.all([tools.revoke(), tools.revoke()])
  const r3 = await tools.revoke()
  expect([r1, r2, r3]).toEqual([false, false, false])
  expect(tools.drained()).toBe(false)
  const timeoutLogs = stderrSpy.mock.calls.filter(([chunk]) => String(chunk).includes('Broker 工具排空超时'))
  expect(timeoutLogs).toHaveLength(1)

  release.resolve()
  await inFlight

  // Verify synchronous throw in one revoker still runs all other revokers and resolves false.
  const otherRevoke = vi.fn(() => Promise.resolve(true))
  vi.spyOn(broker, 'mount').mockReturnValueOnce({
    servers: [],
    connectorTools: [],
    signature: '{}',
    capabilities: {},
    serverNames: {},
    governsTool: () => false,
    revoke() { throw new Error('sync_revoke_boom') },
  })
  vi.spyOn(broker, 'mountWorkbench').mockReturnValueOnce({
    server: { type: 'http', name: 'hachimi_workbench', url: broker.url, headers: [] },
    revoke: otherRevoke,
  })
  const toolsWithThrow = mountWorkerTools(broker, task, progress, new AbortController().signal, {
    connectors: [],
    workbench: broker.workbenchDefinitions(task),
    recall: false,
    onExternalCall: () => {},
  })
  await expect(toolsWithThrow.revoke()).resolves.toBe(false)
  expect(toolsWithThrow.drained()).toBe(false)
  expect(otherRevoke).toHaveBeenCalledTimes(1)
})

it('defers desktop lease release on drain timeout and blocks premature release when revokeScope fails', async () => {
  using db = openDatabase(':memory:')
  const epoch = randomUUID()
  const { task } = makeTask(db, epoch)
  const progress = createTurnProgress(projectTurnV1(task), createGatewayEvents())
  cleanups.push(() => progress.stop())
  const grants = createBrokerGrants(() => true, 60_000, 40)
  const control = createDesktopControlClient(desktopMcpTarget())
  vi.spyOn(control, 'activateScope').mockImplementation(async (p) => ({ ...p, incarnation: 1 }))
  const revokeScope = vi.spyOn(control, 'revokeScope').mockResolvedValue({ ok: true })
  const bridge = createDesktopMcpBridge(desktopMcpTarget())
  vi.spyOn(bridge, 'openSession').mockResolvedValue({
    close: async () => {},
    callTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    listTools: async () => ({ tools: [] }),
  })
  const lease = createDesktopLease(desktopTarget('127.0.0.1:5901'), { control, multiWorker: false })
  cleanups.push(() => lease.close())

  // Case 1: drain times out -> lease stays held until in-flight dispatch settles.
  const mounted1 = mountDesktop(db, grants, 'http://localhost/mcp', task, {
    tools: [{ name: 'browser_snapshot', description: 'snap', inputSchema: { type: 'object' } }],
    lease,
    bridge,
  }, progress, new AbortController().signal, 0)
  const grant1 = grants.authenticate(mounted1.server.headers[0]!.value)!
  if (!('acquire' in grant1.binding)) throw new Error('expected desktop binding')
  expect(grant1.binding.acquire()).toBe('acquired')
  await grant1.binding.session(grant1.signal)

  const hung = Promise.withResolvers<void>()
  const tracked = grants.track(grant1, hung.promise)
  await expect(mounted1.revoke()).resolves.toBe(false)
  // Another task cannot grab the lease while the hung dispatch is still running.
  expect(lease.acquireAgent('other-task', 'scope:other').status).toBe('busy')

  hung.resolve()
  await tracked
  await expect.poll(() => {
    const attempt = lease.acquireAgent('other-task', 'scope:other')
    if (attempt.status === 'acquired') {
      attempt.release()
      return 'acquired'
    }
    return attempt.status
  }).toBe('acquired')

  // Case 2: revokeScope rejects -> revoke() returns false and does not release lease prematurely.
  revokeScope.mockRejectedValueOnce(new Error('daemon_unreachable'))
  const mounted2 = mountDesktop(db, grants, 'http://localhost/mcp', task, {
    tools: [{ name: 'browser_snapshot', description: 'snap', inputSchema: { type: 'object' } }],
    lease,
    bridge,
  }, progress, new AbortController().signal, 0)
  const grant2 = grants.authenticate(mounted2.server.headers[0]!.value)!
  if (!('acquire' in grant2.binding)) throw new Error('expected desktop binding')
  expect(grant2.binding.acquire()).toBe('acquired')
  await grant2.binding.session(grant2.signal)
  await expect(mounted2.revoke()).resolves.toBe(false)
  expect(lease.acquireAgent('third-task', 'scope:third').status).toBe('busy')
})

it('finishes and acknowledges usage attempts even when beforeCollect returns false or throws', async () => {
  for (const mode of ['false', 'sync-throw', 'async-reject'] as const) {
    const finished: Array<{ attempt: UsageAttempt; capture: UsageCapture }> = []
    const acknowledged = vi.fn()
    const sink: ModelUsageSink = {
      begin: vi.fn(),
      finish: (attempt, capture) => { finished.push({ attempt, capture }) },
    }
    const usage = processPromptUsage({
      closed: Promise.resolve(),
      usageSource: {
        processId: 'proc-1',
        begin: () => ({
          collect: () => ({ capture: 'missing', rows: [] }),
          acknowledge: acknowledged,
        }),
      },
    }, 1, sink)
    const fakeClient = {
      promptPath: () => 'new' as const,
      prompt: async () => ({ stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 8 } }),
    } as unknown as ReturnType<typeof connectAcpClient>

    const { run, recording } = usage.prompt(fakeClient, 'sess-1', [{ type: 'text', text: 'hi' }], {
      context: { role: 'worker', origin: 'primary_worker', productSessionId: 's1', turnId: 't1', turnGeneration: 1, workerAttemptNo: 1 },
      version: '1.0.0',
      model: 'neon',
      signal: new AbortController().signal,
      beforeCollect() {
        if (mode === 'false') return false
        if (mode === 'sync-throw') throw new Error('before_collect_sync_boom')
        return Promise.reject(new Error('before_collect_async_boom'))
      },
    })
    await run
    await recording
    expect(finished).toHaveLength(1)
    expect(finished[0]?.capture.outcome).toBe('completed')
    expect(acknowledged).toHaveBeenCalledTimes(1)
  }
})

it.each(['cancel-steer', 'normal-complete'] as const)(
  'settles a continuation worker fail-closed on broker drain timeout, cleans local HOME, and records usage (%s)',
  async (mode) => {
    using db = openDatabase(':memory:')
    const dir = await mkdtemp(join(tmpdir(), 'hachimi-worker-drain-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const now = Date.now()
    const epoch = randomUUID()
    const { sessionId, task } = makeTask(db, epoch, now)

    const events = createGatewayEvents()
    const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), new AbortController().signal, 60_000, () => {})
    cleanups.push(() => permissions.close())
    const vault = createVaultStore(dir, join(dir, 'keys.json'))
    const broker = await createMcpBroker({ db, runEpoch: epoch, events, permissions, vault, drainTimeoutMs: 40 })
    cleanups.push(() => broker.close())

    const toolStarted = Promise.withResolvers<void>()
    const toolRelease = Promise.withResolvers<void>()
    broker.setWorkbenchTools(makeHungWorkbenchTools(toolStarted, toolRelease))

    const finishedUsage: UsageAttempt[] = []
    const acknowledgedUsage = vi.fn()
    const usageSink: ModelUsageSink = {
      begin: vi.fn(),
      finish: (attempt) => { finishedUsage.push(attempt) },
    }

    let finishPrompt = () => {}
    const prompted = Promise.withResolvers<void>()
    const cancelling = Promise.withResolvers<void>()
    const stopCalls: boolean[] = []
    let toolCallPromise: Promise<unknown> | undefined

    vi.spyOn(launcher, 'launchManagedAcpProcess').mockImplementation(async () => {
      const closed = Promise.withResolvers<{ code: null; signal: null }>()
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const send = (frame: object) => stdout.write(Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n'))
      const id = randomUUID()
      let workbenchAuth = ''
      stdin.on('data', (line: Buffer) => {
        const frame = JSON.parse(line.toString()) as {
          id: number
          method: string
          params: { sessionId?: string; mcpServers?: Array<{ name: string; headers?: Array<{ name: string; value: string }> }> }
        }
        const reply = (result: object) => send({ id: frame.id, result })
        if (frame.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } })
        if (frame.method === 'session/new' || frame.method === 'session/resume') {
          const wb = frame.params.mcpServers?.find((s) => s.name === 'hachimi_workbench')
          workbenchAuth = wb?.headers?.find((h) => h.name === 'Authorization')?.value ?? ''
          reply({
            sessionId: frame.params.sessionId ?? id,
            modes: { currentModeId: 'accept-edits', availableModes: [{ id: 'accept-edits', name: 'edit' }] },
            configOptions: [{ type: 'select', id: 'model', name: 'Model', currentValue: 'neon', options: [{ name: 'Neon', value: 'neon' }] }],
          })
        }
        if (frame.method === 'session/prompt') {
          // Invoke the hung broker tool before prompt completes.
          toolCallPromise = callBrokerTool(broker.url, workbenchAuth, 'hung_tool').catch(() => undefined)
          finishPrompt = () => reply({ stopReason: mode === 'cancel-steer' ? 'cancelled' : 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } })
          prompted.resolve()
        }
        if (frame.method === 'session/cancel') {
          cancelling.resolve()
          finishPrompt()
        }
      })
      return {
        stdin,
        stdout,
        closed: closed.promise,
        usageSource: {
          processId: id,
          begin: () => ({ collect: () => ({ capture: 'missing', rows: [] }), acknowledge: acknowledgedUsage }),
        },
        stored: async () => false,
        drained: () => true,
        async stop(retain = false) {
          stopCalls.push(retain)
          stdout.end()
          closed.resolve({ code: null, signal: null })
          await closed.promise
        },
      }
    })

    const fakeAgy = { scenarioPath: join(dir, 'scenario'), dumpPath: join(dir, 'dump'), gateDir: dir }
    const launch = { executable: 'agy', args: [], cwd: dir, fakeAgy }
    const sessionCache = await gatewaySessionCache(db, dir, { path: ':memory:', token: 'test', launch })
    const executor = new AgyAcpExecutor({ ...launch, sessionCache: sessionCache.local, usageSink, cancelMs: 500 }, () => {}, () => {})
    cleanups.push(() => executor.close())

    const worker = createPrimaryWorker({
      db, executor, workspace: dir, permissions, events, broker, vault, fake: true,
      desktopAutomationEnabled: false, sessionCache, attachments: createAttachmentStore(db, dir),
      modelRouter: new AdaptiveModelRouter(db),
    })

    const controller = new AbortController()
    const state = { drained: true }
    const run = worker.execute(task, controller.signal, state)
    await prompted.promise
    await toolStarted.promise

    if (mode === 'cancel-steer') {
      const cancel = beginCancellation(db, sessionId, task.id, task.generation, now + 2, 'Pivot to another task')!
      controller.abort('user_cancel')
      await cancelling.promise
      const outcome = await run
      expect(outcome.status).toBe('interrupted_unknown')
      expect(outcome.reply).toBeUndefined()
      expect(outcome.retryArm).toBeUndefined()
      expect(outcome.retrySetup).toBeUndefined()
      expect(state.drained).toBe(false)

      const settled = settleCancellation(db, cancel.task, now + 3, epoch, state.drained && outcome.status !== 'interrupted_unknown')!
      expect(settled.task.executionStatus).toBe('interrupted_unknown')
      expect(settled.successor).toBeUndefined()
      expect(db.prepare('SELECT status FROM steer_queue').get()?.status).toBe('needs_review')
    } else {
      finishPrompt()
      const outcome = await run
      expect(outcome.status).toBe('interrupted_unknown')
      expect(outcome.reply).toBeUndefined()
      expect(outcome.handback).toBeUndefined()
      expect(outcome.takeoverWait).toBeUndefined()
      expect(outcome.retryArm).toBeUndefined()
      expect(outcome.retrySetup).toBeUndefined()
      expect(state.drained).toBe(false)
    }

    // process.stop() must have been called with retain = false.
    expect(stopCalls).toEqual([false])
    // Local HOME runtime directory and store must NOT be retained or leaked.
    expect(await sessionCache.local.listRunScopes()).toEqual([])
    expect(await sessionCache.local.listStoreScopes()).toEqual([])
    expect(db.prepare('SELECT status FROM session_bindings').get()?.status).not.toBe('ready')
    // Usage recording & acknowledgement must complete cleanly (no stuck pending attempt).
    expect(finishedUsage).toHaveLength(1)
    expect(acknowledgedUsage).toHaveBeenCalledTimes(1)

    toolRelease.resolve()
    await toolCallPromise
  },
)

it.each(['normal-complete', 'broker-error'] as const)(
  'settles a non-continuation worker fail-closed to interrupted_unknown on broker drain timeout (%s)',
  async (mode) => {
    using db = openDatabase(':memory:')
    const dir = await mkdtemp(join(tmpdir(), 'hachimi-noncont-drain-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const now = Date.now()
    const epoch = randomUUID()
    const { task } = makeTask(db, epoch, now)
    const events = createGatewayEvents()
    const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), new AbortController().signal, 60_000, () => {})
    cleanups.push(() => permissions.close())
    const vault = createVaultStore(dir, join(dir, 'keys.json'))
    const broker = await createMcpBroker({ db, runEpoch: epoch, events, permissions, vault, drainTimeoutMs: 40 })
    cleanups.push(() => broker.close())

    const toolStarted = Promise.withResolvers<void>()
    const toolRelease = Promise.withResolvers<void>()
    broker.setWorkbenchTools(makeHungWorkbenchTools(toolStarted, toolRelease))

    let toolCallPromise: Promise<unknown> | undefined
    const worker = createPrimaryWorker({
      db,
      workspace: dir,
      permissions,
      events,
      broker,
      vault,
      fake: true,
      desktopAutomationEnabled: false,
      attachments: createAttachmentStore(db, dir),
      modelRouter: new AdaptiveModelRouter(db),
      executor: {
        async execute(turn) {
          const wb = turn.mcpServers?.find((s) => s.name === 'hachimi_workbench')
          const auth = httpAuthHeader(wb)
          toolCallPromise = callBrokerTool(broker.url, auth, 'hung_tool').catch(() => undefined)
          await toolStarted.promise
          if (mode === 'broker-error') throw new BrokerError(502, 'broker_upstream_unavailable')
          await turn.onUpdate({ sessionId: turn.sessionId, type: 'agent_message_chunk', text: 'Done!' })
          turn.onEndTurn?.()
          return 'completed'
        },
        async close() {},
      },
    })

    const state = { drained: true }
    const outcome = await worker.execute(task, new AbortController().signal, state)
    expect(state.drained).toBe(false)
    expect(outcome.status).toBe('interrupted_unknown')
    expect(outcome.reply).toBeUndefined()
    expect(outcome.handback).toBeUndefined()
    expect(outcome.takeoverWait).toBeUndefined()
    expect(outcome.retryArm).toBeUndefined()
    expect(outcome.retrySetup).toBeUndefined()

    toolRelease.resolve()
    await toolCallPromise
  },
)

it('forces interrupted_unknown in PrimaryOrchestrator when drained=false even with zero operation receipts', async () => {
  using db = openDatabase(':memory:')
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-orch-drain-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const now = Date.now()
  const epoch = randomUUID()
  const sessionId = initializePrimary(db, now)
  const events = createGatewayEvents()
  const shutdown = new AbortController()
  const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), shutdown.signal, 60_000, () => {})
  cleanups.push(() => permissions.close())
  const vault = createVaultStore(dir, join(dir, 'keys.json'))
  const broker = await createMcpBroker({ db, runEpoch: epoch, events, permissions, vault, drainTimeoutMs: 40 })
  cleanups.push(() => broker.close())

  const toolStarted = Promise.withResolvers<void>()
  const toolRelease = Promise.withResolvers<void>()
  cleanups.push(() => toolRelease.resolve())
  broker.setWorkbenchTools(makeHungWorkbenchTools(toolStarted, toolRelease))

  let toolCallPromise: Promise<unknown> | undefined
  const orchestrator = createPrimaryOrchestrator({
    db,
    sessionId,
    epoch,
    events,
    permissions,
    shutdown: shutdown.signal,
    desktopAutomationEnabled: false,
    workspace: dir,
    attachments: createAttachmentStore(db, dir),
    budget: createMemoryBudget(),
    workerEnabled: true,
    fake: true,
    broker,
    vault,
    wakeOutbox: () => {},
    executor: {
      async execute(turn) {
        const wb = turn.mcpServers?.find((s) => s.name === 'hachimi_workbench')
        const auth = httpAuthHeader(wb)
        toolCallPromise = callBrokerTool(broker.url, auth, 'hung_tool').catch(() => undefined)
        await toolStarted.promise
        await turn.onUpdate({ sessionId: turn.sessionId, type: 'agent_message_chunk', text: 'Should be suppressed' })
        turn.onEndTurn?.()
        return 'completed'
      },
      async close() {},
    },
  })
  cleanups.push(async () => {
    toolRelease.resolve()
    await toolCallPromise
    shutdown.abort()
    await orchestrator.close()
  })

  orchestrator.post({ localId: randomUUID(), text: 'Fetch public page' }, false)
  await expect.poll(
    () => (db.prepare("SELECT execution_status FROM turns WHERE session_id = ? AND source = 'worker'").get(sessionId) as { execution_status?: string } | undefined)?.execution_status,
    { timeout: 5000 },
  ).toBe('interrupted_unknown')
  const assistantMessages = db.prepare("SELECT text FROM messages WHERE session_id = ? AND role = 'assistant'").all(sessionId) as Array<{ text: string }>
  expect(assistantMessages.some((m) => m.text.includes('Should be suppressed'))).toBe(false)
})
