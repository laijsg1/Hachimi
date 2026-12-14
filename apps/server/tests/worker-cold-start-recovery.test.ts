import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { RequestError } from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgyAcpExecutor } from '../src/acp/agy-acp-executor.ts'
import * as launcher from '../src/acp/process-launcher.ts'
import { WorkerModelUnreportedError, setupWorkerSession, workerModelUnreportedError } from '../src/acp/worker-session-setup.ts'
import { openDatabase } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { readTaskContext } from '../src/db/primary-read.ts'
import { claimTask, readTurnInput } from '../src/db/primary-tasks.ts'
import { readRouterSession } from '../src/db/router-sessions.ts'
import { initializePrimary, saveSessionConfig } from '../src/db/workbench-state.ts'
import { AdaptiveModelRouter, seededRandom } from '../src/services/adaptive-model-router.ts'
import { createAttachmentStore } from '../src/services/attachments.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryWorker, friendlyFailureReason } from '../src/services/primary-worker.ts'
import { projectRouterInput } from '../src/services/router-projection.ts'
import { routerPrompt, routerSessionPrompt } from '../src/services/router-prompt.ts'
import { createWorkerModelRouting } from '../src/services/worker-model-routing.ts'
import { workerDelta, workerPrompt } from '../src/services/worker-prompt.ts'

const offeredModelsConfig = [
  {
    type: 'select',
    id: 'model',
    category: 'model',
    name: 'Model',
    currentValue: 'gemini-4-hydrogen',
    options: [
      { name: 'Hydrogen', value: 'gemini-4-hydrogen' },
      { name: 'Neon', value: 'gemini-4-neon' },
    ],
  },
  {
    type: 'select',
    id: 'effort',
    category: 'thought_level',
    name: 'Thought',
    currentValue: 'medium',
    options: [
      { name: 'Low', value: 'low' },
      { name: 'Medium', value: 'medium' },
    ],
  },
]

const orchestratorOnlyConfig = [
  {
    type: 'select',
    id: 'model',
    category: 'model',
    name: 'Model',
    currentValue: 'gemini-pro-orchestrator-argon',
    options: [{ name: 'Orchestrator', value: 'gemini-pro-orchestrator-argon' }],
  },
]

type MockWireOptions = {
  newSessionOffers: readonly ('empty' | 'models' | 'orchestrator_only')[]
  onPrompt?: (sessionId: string, reply: (result: object) => void, sendError: (code: number, message: string, data?: unknown) => void, update: (body: object) => void) => void | Promise<void>
  onNewSession?: (index: number, sessionId: string) => void
}

function mockAcpProcesses(options: MockWireOptions) {
  let launches = 0
  let stops = 0
  let newSessionCount = 0
  const promptedSessions: string[] = []
  const openedSessions: string[] = []
  const spy = vi.spyOn(launcher, 'launchManagedAcpProcess').mockImplementation(async () => {
    const launchNo = ++launches
    const closed = Promise.withResolvers<{ code: null; signal: null }>()
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const send = (frame: object) => stdout.write(Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n'))
    const lines = createInterface({ input: stdin })
    const sessionModels = new Map<string, string>()
    const sessionThoughts = new Map<string, string>()
    lines.on('line', (line) => {
      if (!line.trim()) return
      const frame = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> }
      if (!frame.method || frame.id === undefined) return
      const reply = (result: object) => send({ id: frame.id, result })
      const replyError = (code: number, message: string, data?: unknown) => send({ id: frame.id, error: { code, message, ...(data !== undefined && { data }) } })
      if (frame.method === 'initialize') {
        reply({ protocolVersion: 1, agentInfo: { name: 'agy', version: '1.5.30' }, agentCapabilities: { sessionCapabilities: { resume: {} } } })
        return
      }
      if (frame.method === 'session/new') {
        const idx = newSessionCount++
        const offerKind = options.newSessionOffers[Math.min(idx, options.newSessionOffers.length - 1)] ?? 'models'
        const sessionId = `sess-${launchNo}-${idx + 1}`
        openedSessions.push(sessionId)
        options.onNewSession?.(idx, sessionId)
        if (offerKind === 'models') {
          sessionModels.set(sessionId, 'gemini-4-hydrogen')
          sessionThoughts.set(sessionId, 'medium')
        }
        const configOptions = offerKind === 'empty'
          ? []
          : offerKind === 'orchestrator_only'
            ? orchestratorOnlyConfig
            : offeredModelsConfig
        reply({
          sessionId,
          modes: { currentModeId: 'accept-edits', availableModes: [{ id: 'accept-edits', name: 'edit' }] },
          configOptions,
        })
        return
      }
      if (frame.method === 'session/set_config_option') {
        const sessionId = String(frame.params?.sessionId ?? '')
        const configId = String(frame.params?.configId ?? '')
        const value = String(frame.params?.value ?? '')
        if (configId === 'model') sessionModels.set(sessionId, value)
        if (configId === 'effort') sessionThoughts.set(sessionId, value)
        const currentModel = sessionModels.get(sessionId) ?? 'gemini-4-hydrogen'
        const currentThought = sessionThoughts.get(sessionId) ?? 'medium'
        reply({
          configOptions: [
            { ...offeredModelsConfig[0], currentValue: currentModel },
            { ...offeredModelsConfig[1], currentValue: currentThought },
          ],
        })
        return
      }
      if (frame.method === 'session/prompt') {
        const sessionId = String(frame.params?.sessionId ?? '')
        promptedSessions.push(sessionId)
        const update = (body: object) => send({ method: 'session/update', params: { sessionId, update: body } })
        if (options.onPrompt) {
          void options.onPrompt(sessionId, reply, replyError, update)
        } else {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Recovered reply.' } })
          reply({ stopReason: 'end_turn' })
        }
      }
    })
    let stopped = false
    return {
      stdin,
      stdout,
      closed: closed.promise,
      usageSource: { processId: `proc-${launchNo}`, begin: () => ({ collect: () => ({ capture: 'missing' as const, rows: [] }) }) },
      drained: () => true,
      stored: async () => false,
      async stop() {
        if (!stopped) {
          stopped = true
          stops++
          lines.close()
          stdout.end()
          closed.resolve({ code: null, signal: null })
        }
        await closed.promise
      },
    }
  })
  return {
    get launches() { return launches },
    get stops() { return stops },
    get newSessionCount() { return newSessionCount },
    openedSessions,
    promptedSessions,
    restore() { spy.mockRestore() },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Worker cold-start missing-model recovery', () => {
  it('(a) retries once on empty non-fake auto offer and succeeds cleanly with zero pre-retry side effects', async () => {
    using db = openDatabase(':memory:')
    const workspace = await mkdtemp(join(tmpdir(), 'worker-cold-retry-ok-'))
    const now = Date.now()
    const sessionId = initializePrimary(db, now)
    admitPrimaryMessage(db, sessionId, { localId: 'cold-ok', text: 'Summarize the findings' }, {
      now, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes: 100_000,
    })
    const task = claimTask(db, sessionId, 'worker', 'epoch', now + 1)!
    const events = createGatewayEvents()
    const controller = new AbortController()
    const permissions = createPermissionCoordinator(db, 'epoch', events, createGatewayGates(), controller.signal, 60_000, () => {})
    const wire = mockAcpProcesses({ newSessionOffers: ['empty', 'models'] })
    const seedMenus = vi.fn()
    const executor = new AgyAcpExecutor({
      executable: 'agy', args: ['acp'], cwd: workspace, modelRetryDelayMs: 1,
    }, () => {}, () => {})
    try {
      const worker = createPrimaryWorker({
        db, events, permissions, workspace, fake: false, desktopAutomationEnabled: false,
        attachments: createAttachmentStore(db, workspace),
        modelRouter: new AdaptiveModelRouter(db, seededRandom(7)),
        executor, seedMenus,
      })
      const result = await worker.execute(task, controller.signal, { drained: true })
      expect(result.status).toBe('completed')
      expect(result.reply?.text).toBe('Recovered reply.')
      expect(result.failureReason).toBeUndefined()
      expect(wire.newSessionCount).toBe(2)
      expect(wire.promptedSessions).toHaveLength(1)
      expect(wire.promptedSessions[0]).toBe(wire.openedSessions[1])
      // Empty offer on attempt 1 must not trigger seedMenus side effects before attempt 2.
      expect(seedMenus).toHaveBeenCalledTimes(1)
      expect(seedMenus.mock.calls[0]?.[1]).toMatchObject({ model: 'gemini-4-hydrogen' })
    } finally {
      wire.restore()
      await executor.close()
      permissions.close()
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it('(b) fails cleanly after 1 bounded retry when empty offer persists twice, never sending session/prompt', async () => {
    using db = openDatabase(':memory:')
    const workspace = await mkdtemp(join(tmpdir(), 'worker-cold-retry-fail-'))
    const now = Date.now()
    const sessionId = initializePrimary(db, now)
    admitPrimaryMessage(db, sessionId, { localId: 'cold-fail', text: 'Summarize the findings' }, {
      now, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes: 100_000,
    })
    const task = claimTask(db, sessionId, 'worker', 'epoch', now + 1)!
    const events = createGatewayEvents()
    const controller = new AbortController()
    const permissions = createPermissionCoordinator(db, 'epoch', events, createGatewayGates(), controller.signal, 60_000, () => {})
    const wire = mockAcpProcesses({ newSessionOffers: ['empty', 'empty', 'models'] })
    const executor = new AgyAcpExecutor({
      executable: 'agy', args: ['acp'], cwd: workspace, modelRetryDelayMs: 1,
    }, () => {}, () => {})
    try {
      const worker = createPrimaryWorker({
        db, events, permissions, workspace, fake: false, desktopAutomationEnabled: false,
        attachments: createAttachmentStore(db, workspace),
        modelRouter: new AdaptiveModelRouter(db, seededRandom(7)),
        executor,
      })
      const result = await worker.execute(task, controller.signal, { drained: true })
      expect(result.status).toBe('failed')
      expect(result.failureReason).toBe(friendlyFailureReason(workerModelUnreportedError))
      expect(wire.newSessionCount).toBe(2)
      expect(wire.promptedSessions).toEqual([])
    } finally {
      wire.restore()
      await executor.close()
      permissions.close()
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it('(c) aborts the bounded retry immediately on cancellation without opening a second session or sending session/prompt', async () => {
    using db = openDatabase(':memory:')
    const workspace = await mkdtemp(join(tmpdir(), 'worker-cold-retry-cancel-'))
    const now = Date.now()
    const sessionId = initializePrimary(db, now)
    admitPrimaryMessage(db, sessionId, { localId: 'cold-cancel', text: 'Cancel during backoff' }, {
      now, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes: 100_000,
    })
    const task = claimTask(db, sessionId, 'worker', 'epoch', now + 1)!
    const events = createGatewayEvents()
    const controller = new AbortController()
    const permissions = createPermissionCoordinator(db, 'epoch', events, createGatewayGates(), new AbortController().signal, 60_000, () => {})
    const firstOpened = Promise.withResolvers<void>()
    const wire = mockAcpProcesses({
      newSessionOffers: ['empty', 'models'],
      onNewSession(idx) {
        if (idx === 0) firstOpened.resolve()
      },
    })
    const executor = new AgyAcpExecutor({
      executable: 'agy', args: ['acp'], cwd: workspace, modelRetryDelayMs: 5_000,
    }, () => {}, () => {})
    try {
      const worker = createPrimaryWorker({
        db, events, permissions, workspace, fake: false, desktopAutomationEnabled: false,
        attachments: createAttachmentStore(db, workspace),
        modelRouter: new AdaptiveModelRouter(db, seededRandom(7)),
        executor,
      })
      const run = worker.execute(task, controller.signal, { drained: true })
      await firstOpened.promise
      controller.abort('user_cancel')
      const result = await run
      expect(result.status).toBe('cancelled')
      expect(wire.newSessionCount).toBe(1)
      expect(wire.promptedSessions).toEqual([])
    } finally {
      wire.restore()
      await executor.close()
      permissions.close()
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it('(d) cleans abandoned session mode bookkeeping WITHOUT killing a shared process holding another active turn', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'worker-cold-retry-shared-'))
    const turnAPrompted = Promise.withResolvers<void>()
    const releaseTurnA = Promise.withResolvers<void>()
    const wire = mockAcpProcesses({
      // Turn A opens session 1 ('models'), Turn B opens session 2 ('empty') then retries on session 3 ('models'),
      // Turn C opens session 4 ('empty') and session 5 ('empty') -> fails twice while Turn A is STILL active.
      newSessionOffers: ['models', 'empty', 'models', 'empty', 'empty'],
      async onPrompt(sessionId, reply, _replyError, update) {
        if (sessionId === wire.openedSessions[0]) {
          turnAPrompted.resolve()
          await releaseTurnA.promise
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Turn A finished.' } })
          reply({ stopReason: 'end_turn' })
          return
        }
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Reply for ${sessionId}` } })
        reply({ stopReason: 'end_turn' })
      },
    })
    const executor = new AgyAcpExecutor({
      executable: 'agy', args: ['acp'], cwd: workspace, modelRetryDelayMs: 1,
    }, () => {}, () => {})
    try {
      const baseTurn = {
        usage: { role: 'worker' as const, origin: 'primary_worker' as const },
        signal: new AbortController().signal,
        onUpdate() {},
        async onPermission() { return { outcome: 'cancelled' as const } },
      }
      const turnA = executor.execute({ ...baseTurn, sessionId: 'session-a', text: 'long turn A' })
      await turnAPrompted.promise
      expect(wire.launches).toBe(1)

      // Turn B shares the same worker process, hits empty offer once, cleans abandoned session, and succeeds on retry.
      const turnB = await executor.execute({ ...baseTurn, sessionId: 'session-b', text: 'turn B', isolated: true })
      expect(turnB).toBe('completed')
      expect(wire.launches).toBe(1)
      expect(wire.stops).toBe(0)

      // Turn C shares the same worker process, hits empty offer twice, fails cleanly without killing Turn A.
      const turnC = await executor.execute({ ...baseTurn, sessionId: 'session-c', text: 'turn C', isolated: true })
      expect(turnC).toBe('failed')
      expect(wire.launches).toBe(1)
      expect(wire.stops).toBe(0)

      // Check abandoned session modes were cleaned from the live shared worker.
      const sharedWorkers = [...(Reflect.get(executor, 'workers') as Set<{ sessionModes: Map<string, unknown> }>)]
      expect(sharedWorkers).toHaveLength(1)
      const activeModeIds = [...sharedWorkers[0]!.sessionModes.keys()]
      expect(activeModeIds).not.toContain(wire.openedSessions[1]) // Turn B abandoned attempt 1
      expect(activeModeIds).not.toContain(wire.openedSessions[3]) // Turn C abandoned attempt 1
      expect(activeModeIds).not.toContain(wire.openedSessions[4]) // Turn C abandoned attempt 2

      releaseTurnA.resolve()
      expect(await turnA).toBe('completed')
      expect(wire.stops).toBe(0)
      expect(wire.promptedSessions).toEqual([wire.openedSessions[0], wire.openedSessions[2]])
    } finally {
      releaseTurnA.resolve()
      wire.restore()
      await executor.close()
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it('(e) does NOT retry in pinned mode when session/new returns empty offer, and fails without sending session/prompt', async () => {
    using db = openDatabase(':memory:')
    const workspace = await mkdtemp(join(tmpdir(), 'worker-cold-retry-pinned-'))
    const now = Date.now()
    const sessionId = initializePrimary(db, now)
    saveSessionConfig(db, {
      routingMode: 'pinned',
      model: 'gemini-4-neon',
      thoughtLevel: 'medium',
      modelConfig: null,
      thoughtLevelConfig: null,
      providerVersion: '1.5.30',
    })
    admitPrimaryMessage(db, sessionId, { localId: 'cold-pinned', text: 'Run with pinned model' }, {
      now, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes: 100_000,
    })
    const task = claimTask(db, sessionId, 'worker', 'epoch', now + 1)!
    const events = createGatewayEvents()
    const controller = new AbortController()
    const permissions = createPermissionCoordinator(db, 'epoch', events, createGatewayGates(), controller.signal, 60_000, () => {})
    const wire = mockAcpProcesses({ newSessionOffers: ['empty', 'models'] })
    const executor = new AgyAcpExecutor({
      executable: 'agy', args: ['acp'], cwd: workspace, modelRetryDelayMs: 1,
    }, () => {}, () => {})
    try {
      const worker = createPrimaryWorker({
        db, events, permissions, workspace, fake: false, desktopAutomationEnabled: false,
        attachments: createAttachmentStore(db, workspace),
        modelRouter: new AdaptiveModelRouter(db, seededRandom(7)),
        executor,
      })
      const result = await worker.execute(task, controller.signal, { drained: true })
      expect(result.status).toBe('failed')
      expect(result.failureReason).toBe('锁定模型不可用于当前任务')
      expect(wire.newSessionCount).toBe(1)
      expect(wire.promptedSessions).toEqual([])
    } finally {
      wire.restore()
      await executor.close()
      permissions.close()
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it('caps unreported-model retries at 1 across the full logical execution (including 429 arm retry), preserves fake mode, and rejects orchestrator-only menus without retry', async () => {
    using db = openDatabase(':memory:')
    const workspace = await mkdtemp(join(tmpdir(), 'worker-cold-retry-logical-cap-'))
    const now = Date.now()
    const sessionId = initializePrimary(db, now)
    admitPrimaryMessage(db, sessionId, { localId: 'cap-1', text: 'Run task' }, {
      now, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes: 100_000,
    })
    const task = claimTask(db, sessionId, 'worker', 'epoch', now + 1)!
    const events = createGatewayEvents()
    const controller = new AbortController()
    const permissions = createPermissionCoordinator(db, 'epoch', events, createGatewayGates(), controller.signal, 60_000, () => {})
    // Attempt 1: empty -> retry #1 -> models -> prompt returns 429 -> Attempt 2 (retryArm): empty -> MUST NOT retry again!
    const wire = mockAcpProcesses({
      newSessionOffers: ['empty', 'models', 'empty', 'models'],
      onPrompt(_sessionId, _reply, replyError) {
        replyError(-32000, 'rate limit exceeded', { status: 429 })
      },
    })
    const executor = new AgyAcpExecutor({
      executable: 'agy', args: ['acp'], cwd: workspace, modelRetryDelayMs: 1,
    }, () => {}, () => {})
    try {
      const worker = createPrimaryWorker({
        db, events, permissions, workspace, fake: false, desktopAutomationEnabled: false,
        attachments: createAttachmentStore(db, workspace),
        modelRouter: new AdaptiveModelRouter(db, seededRandom(7)),
        executor,
      })
      const result = await worker.execute(task, controller.signal, { drained: true })
      expect(result.status).toBe('failed')
      expect(result.failureReason).toBe(friendlyFailureReason(workerModelUnreportedError))
      // 2 newSession calls in attempt 1 (1 initial + 1 retry) + 1 newSession call in attempt 2 (0 retries allowed) = 3.
      expect(wire.newSessionCount).toBe(3)
      expect(wire.promptedSessions).toHaveLength(1)

      // Direct routing checks: fake:true preserves legacy empty-offer return, fake:false throws WorkerModelUnreportedError,
      // and orchestrator-only menus fail without throwing WorkerModelUnreportedError.
      const router = new AdaptiveModelRouter(db, seededRandom(7))
      const fakeRouting = createWorkerModelRouting(db, router, task, {
        routingMode: 'auto', pinnedModel: null, pinnedThoughtLevel: null,
      }, { complexityScore: 0.5, multimodal: false, desktop: false }, 1, undefined, { fake: true })
      await expect(fakeRouting.routeModel({
        providerVersion: '1.0.0',
        initial: { model: null, thoughtLevel: null, modelConfig: null, thoughtLevelConfig: null },
        selectModel: async () => undefined,
        confirmArm: async () => false,
      })).resolves.toBeUndefined()

      const realRouting = createWorkerModelRouting(db, router, task, {
        routingMode: 'auto', pinnedModel: null, pinnedThoughtLevel: null,
      }, { complexityScore: 0.5, multimodal: false, desktop: false }, 1, undefined, { fake: false })
      await expect(realRouting.routeModel({
        providerVersion: '1.5.30',
        initial: { model: null, thoughtLevel: null, modelConfig: null, thoughtLevelConfig: null },
        selectModel: async () => undefined,
        confirmArm: async () => false,
      })).rejects.toBeInstanceOf(WorkerModelUnreportedError)

      await expect(realRouting.routeModel({
        providerVersion: '1.5.30',
        initial: {
          model: 'gemini-pro-orchestrator-argon',
          thoughtLevel: null,
          modelConfig: {
            configId: 'model',
            currentValue: 'gemini-pro-orchestrator-argon',
            options: [{ value: 'gemini-pro-orchestrator-argon', name: 'Orchestrator' }],
          },
          thoughtLevelConfig: null,
        },
        selectModel: async () => undefined,
        confirmArm: async () => false,
      })).rejects.toThrow('当前没有可用于此任务的模型配置')

      // setupWorkerSession cleans sessionModes on resume identity/provider mismatch without retrying.
      const sessionModes = new Map<string, { confirmed?: string; invalid: boolean }>()
      await expect(setupWorkerSession({
        version: '1.5.31',
        generation: 1,
        usage: { processId: 'proc-resume' },
        sessionModes,
        sessions: new Map(),
        client: {
          newSession: vi.fn(),
          resumeSession: vi.fn(),
        },
      } as never, {
        usage: { role: 'worker', origin: 'primary_worker' },
        sessionId: task.sessionId,
        text: 'resume',
        signal: controller.signal,
        continuation: {
          activation: {
            format: 1, role: 'worker', mode: 'scoped', homeScope: randomUUID(), chainId: randomUUID(),
            fence: 1, epoch: 'epoch', account: 'acct', credential: 'cred',
            sessionId: 'prior-sess', preserveSnapshot: true, cwd: workspace, reportScope: task.id, mcpServers: [],
          },
          expected: { model: 'gemini-4-hydrogen', thought: 'medium', providerVersion: '1.5.30', route: vi.fn() },
          blocks: async () => [],
          onPrepared() {},
          beforePrompt() {},
          onQuiescent() {},
        },
        onUpdate() {},
        async onPermission() { return { outcome: 'cancelled' as const } },
      }, { cwd: workspace, fake: false, onSession() {} })).rejects.toThrow('worker_resume_provider_changed')
      expect(sessionModes.size).toBe(0)
    } finally {
      wire.restore()
      await executor.close()
      permissions.close()
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it('never doubles the setup timeout budget across the retry and stops retrying if the shared setup deadline expires', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'worker-cold-retry-deadline-'))
    const setupDeadlines: number[] = []
    const realTimeout = AbortSignal.timeout.bind(AbortSignal)
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      setupDeadlines.push(ms)
      // Simulate the shared setup deadline expiring after 30ms (shorter than retry delay 500ms).
      if (ms === 25_000) return realTimeout(30)
      return realTimeout(ms)
    })
    const wire = mockAcpProcesses({ newSessionOffers: ['empty', 'models'] })
    const executor = new AgyAcpExecutor({
      executable: 'agy', args: ['acp'], cwd: workspace, modelRetryDelayMs: 500,
    }, () => {}, () => {})
    try {
      const status = await executor.execute({
        usage: { role: 'worker', origin: 'primary_worker' },
        sessionId: 'deadline-test',
        text: 'test',
        freshProcess: true,
        signal: new AbortController().signal,
        onUpdate() {},
        async onPermission() { return { outcome: 'cancelled' as const } },
      })
      expect(status).toBe('failed')
      // Shared setupBoundary expires during retry delay, so session/new is never attempted after deadline.
      expect(wire.newSessionCount).toBe(1)
      expect(wire.promptedSessions).toEqual([])
      // Only 2 calls to AbortSignal.timeout(25_000): 1 for shared setupBoundary + 1 inside acp-client for attempt 1 (never a second attempt).
      expect(setupDeadlines.filter((ms) => ms === 25_000)).toHaveLength(2)
    } finally {
      timeoutSpy.mockRestore()
      wire.restore()
      await executor.close()
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it('ensures RequestError 429 is unaffected and does not trigger pre-prompt retry', () => {
    expect(new RequestError(-32000, 'rate limit')).not.toBeInstanceOf(WorkerModelUnreportedError)
  })
})

describe('Complexity rubric sync and static Prompt-Cache-safe reply crispness', () => {
  it('includes synced complexity rubric and static reply crispness in Router seed only (not hot delta)', async () => {
    using db = openDatabase(':memory:')
    const now = Date.now()
    const sessionId = initializePrimary(db, now)
    admitPrimaryMessage(db, sessionId, { localId: 'crisp-router', text: '查一下状态' }, {
      now, runEpoch: 'epoch', deterministic: false, desktop: false, maxPromptBytes: 100_000,
    })
    const task = claimTask(db, sessionId, 'router', 'epoch', now + 1)!
    const snapshot = readTaskContext(db, task)
    const seed = await routerPrompt(snapshot, undefined, [], '查一下状态', true)
    const routerText = seed.filter((b) => b.type === 'text' && b._meta?.['hachimi/context'] === 'router')
      .map((b) => (b.type === 'text' ? b.text : '')).join('\n')

    expect(routerText).toContain('常规跨应用查询与可预期的单次多步流程')
    expect(routerText).toContain('0.40–0.55')
    expect(routerText).toContain('不确定条件下含冲突约束的多源跨应用核对/分诊与相互依赖的多步操作决策')
    expect(routerText).toContain('0.75–0.95')
    expect(routerText).toContain('收尾克制：')
    expect(routerText).toContain('勿在结尾附加多余的开放式追问')
    expect(routerText).toContain('外部写入审批')

    const proj = projectRouterInput(db, task, snapshot, readRouterSession(db, sessionId), now + 2)
    const hot = await routerSessionPrompt({
      snapshot,
      material: proj.material(false),
      sessionId,
      seed: false,
      controlTargets: [],
      recall: true,
    })
    const hotRouterText = hot.filter((b) => b.type === 'text' && b._meta?.['hachimi/context'] === 'router')
      .map((b) => (b.type === 'text' ? b.text : '')).join('\n')
    expect(hotRouterText).not.toContain('收尾克制：')
  })

  it('includes static reply crispness in Worker cold seed only (not hot workerDelta)', async () => {
    using db = openDatabase(':memory:')
    const workspace = await mkdtemp(join(tmpdir(), 'worker-crispness-'))
    try {
      const now = Date.now()
      const sessionId = initializePrimary(db, now)
      admitPrimaryMessage(db, sessionId, { localId: 'crisp-worker', text: '总结结果' }, {
        now, runEpoch: 'epoch', deterministic: true, desktop: false, maxPromptBytes: 100_000,
      })
      const task = claimTask(db, sessionId, 'worker', 'epoch', now + 1)!
      const input = readTurnInput(db, task.id)
      const attachments = createAttachmentStore(db, workspace)
      const cold = await workerPrompt(db, workspace, attachments, task, input, task.id)
      const reportsBlock = cold.find((b) => b.type === 'text' && b._meta?.['hachimi/context'] === 'reports')
      expect(reportsBlock?.type).toBe('text')
      const reportsText = reportsBlock?.type === 'text' ? reportsBlock.text : ''
      expect(reportsText).toContain('收尾克制：')
      expect(reportsText).toContain('勿在结尾附加多余的开放式追问')
      expect(reportsText).toContain('外部写入审批')

      const context = readTaskContext(db, task)
      const hot = await workerDelta(db, attachments, task, context, input, workspace, task.id, 1)
      expect(JSON.stringify(hot)).not.toContain('收尾克制：')
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  })
})
