import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { LocalBrowserManager, macOsBrowserCandidates } from '../src/desktop-daemon/local-browser.ts'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { desktopResumeResponseSchema, desktopWaitsResponseSchema, projectTurnV1 } from '@hachimi/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createIsolation } from '../../../tools/hachimi-ctl/src/isolated-process.ts'
import { startPlaywrightMcpFixture } from '../../../tools/hachimi-ctl/tests/support/playwright-mcp.ts'
import { chunk } from '../../../tools/hachimi-ctl/tests/support/workbench.ts'
import type { AgentExecutor } from '../src/acp/agent-executor.ts'
import { openDatabase, transaction } from '../src/db/database.ts'
import {
  cancelTakeoverWait, consumeTakeoverWaitAndEnqueue, expireStaleTakeoverWaits,
  rebaseTakeoverWaitsEpoch, insertTakeoverWaitInTransaction, listActiveTakeoverWaits, readTakeoverResumeContext,
} from '../src/db/desktop-takeover.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { readTaskContext } from '../src/db/primary-read.ts'
import { claimScheduledTask, claimTask, completeTask, findTask, insertTask, readTurnInput, storeTurnInput } from '../src/db/primary-tasks.ts'
import { findRouterBatch } from '../src/db/router-batches.ts'
import { recordOperation } from '../src/db/steering.ts'
import { isThreadFreshForSupervisor } from '../src/db/subsession-supervisor.ts'
import { ensureTaskChain, taskChainId } from '../src/db/task-chains.ts'
import { admitTaskThreadCompact, admitTaskThreadMessage, createTaskThreadInTransaction } from '../src/db/task-thread-admission.ts'
import { dispatchInTransaction } from '../src/db/worker-dispatches.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { createDesktopDaemonServer } from '../src/desktop-daemon/http-server.ts'
import { DesktopFileHandoff } from '../src/desktop-daemon/file-handoff.ts'
import { DesktopScopeController } from '../src/desktop-daemon/scope-controller.ts'
import { createRestHandler } from '../src/http/rest.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { AdaptiveModelRouter } from '../src/services/adaptive-model-router.ts'
import { createAttachmentStore } from '../src/services/attachments.ts'
import { createAuth } from '../src/services/auth.ts'
import { mountDesktop } from '../src/services/broker-desktop.ts'
import { builtinDesktopTools } from '../src/services/broker-desktop-manifest.ts'
import { BrokerError } from '../src/services/broker-http.ts'
import { createDesktopControlClient, type DesktopControlEvent, type DesktopControlStatus } from '../src/services/desktop-control-client.ts'
import { createDesktopLease, desktopTarget, type DesktopInputGate } from '../src/services/desktop-lease.ts'
import { createGateway } from '../src/services/gateway.ts'
import type { Gateway } from '../src/services/gateway.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { createMcpBroker } from '../src/services/mcp-broker.ts'
import { createMemoryBudget } from '../src/services/memory-budget.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryOrchestrator } from '../src/services/primary-orchestrator.ts'
import type { WorkerContext } from '../src/services/primary-worker.ts'
import { createTurnProgress } from '../src/services/turn-progress.ts'
import { prepareWorkerAttempt } from '../src/services/worker-attempt-environment.ts'
import { workerDelta, workerPrompt } from '../src/services/worker-prompt.ts'

const poll = { timeout: 5_000 }
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function seedPrimaryWorker(db: ReturnType<typeof openDatabase>, text = '登录网站并导出数据', desktop = true) {
  const sessionId = initializePrimary(db, 1)
  admitPrimaryMessage(db, sessionId, { localId: randomUUID(), text, desktop }, {
    now: 10, runEpoch: 'epoch-1', deterministic: true, desktop, desktopEnabled: true, maxPromptBytes: 100_000,
  })
  const task = claimTask(db, sessionId, 'worker', 'epoch-1', 20)!
  return { sessionId, task }
}

function seedThreadWorker(db: ReturnType<typeof openDatabase>, text = '子会话打开网页') {
  const primaryId = initializePrimary(db, 1)
  const created = transaction(db, () => createTaskThreadInTransaction(db, primaryId, {
    localId: randomUUID(), title: '子会话任务', text, desktop: true,
  }, { now: 10, runEpoch: 'epoch-1', desktop: true, desktopEnabled: true, maxPromptBytes: 100_000 }, {
    key: 'client:' + randomUUID(),
  }))
  if (created.result !== 'created') throw new Error('Expected created thread')
  const task = claimTask(db, primaryId, 'worker', 'epoch-1', 20)!
  return { primaryId, threadId: created.taskThread.sessionId, task }
}

async function httpRequest(handler: ReturnType<typeof createRestHandler>, method: 'GET' | 'POST', path: string, body?: object) {
  const req = new IncomingMessage(new Socket())
  req.url = '/api/desktop/' + path
  req.method = method
  req.headers = { authorization: 'Bearer owner', 'content-type': 'application/json' }
  if (body) req.push(Buffer.from(JSON.stringify(body)))
  req.push(null)
  const res = new ServerResponse(req)
  const finished = Promise.withResolvers<void>()
  const end = vi.spyOn(res, 'end').mockImplementation(() => { finished.resolve(); return res })
  handler(req, res)
  await finished.promise
  const raw: unknown = end.mock.calls[0]?.[0]
  return { status: res.statusCode, data: typeof raw === 'string' && raw ? JSON.parse(raw) as unknown : undefined }
}

describe('desktop takeover wait tracking & auto-resume', () => {
  it('commits takeover wait atomically with completed turn, blocks stale/queued waits, and cancels cleanly', () => {
    using db = openDatabase(':memory:')
    const { sessionId, task } = seedPrimaryWorker(db)
    const chainId = taskChainId(db, task.id)!
    const scopeId = 'chain:' + chainId

    // Active newer turn on the same chain blocks wait insertion.
    const newer = insertTask(db, {
      sessionId, userMessageId: task.userMessageId, parentTurnId: task.id, generation: 2,
      source: 'worker', title: task.title, inputWatermarkSeq: task.inputWatermarkSeq,
      memoryRevision: task.memoryRevision, runEpoch: 'epoch-1', now: 30,
    })
    storeTurnInput(db, newer, { ...readTurnInput(db, task.id) })
    ensureTaskChain(db, newer, task.id)

    const blocked = completeTask(db, task, 'completed', 40, null, { text: '请接管', attachments: [] }, false, undefined, {
      scopeId, reason: 'login_required', summary: '需要手动登录', daemonInstanceId: 'd-1', browserEpoch: 1, scopeIncarnation: 2,
    })
    expect(blocked?.takeoverWaitCreated).toBe(false)
    expect(listActiveTakeoverWaits(db, 40)).toEqual([])

    // Clean chain commits wait atomically.
    const { task: task2 } = (() => {
      const db2 = openDatabase(':memory:')
      cleanups.push(() => db2.close())
      const seeded = seedPrimaryWorker(db2)
      const c2 = taskChainId(db2, seeded.task.id)!
      const settled = completeTask(db2, seeded.task, 'completed', 100, null, { text: '遇到人机验证，请接管', attachments: [] }, false, undefined, {
        scopeId: 'chain:' + c2, reason: 'human_verification', summary: '需要人工通过验证', daemonInstanceId: 'd-2', browserEpoch: 3, scopeIncarnation: 4,
      })
      expect(settled?.takeoverWaitCreated).toBe(true)
      expect(settled?.task.executionStatus).toBe('completed')
      const waits = listActiveTakeoverWaits(db2, 100)
      expect(waits).toHaveLength(1)
      expect(waits[0]).toMatchObject({
        scopeId: 'chain:' + c2,
        sessionId: seeded.sessionId,
        title: seeded.task.title,
        reason: 'human_verification',
        summary: '需要人工通过验证',
        createdAtMs: 100,
        expiresAtMs: 100 + 30 * 60_000,
      })
      expect(cancelTakeoverWait(db2, waits[0]!.id, 120)).toBe(true)
      expect(cancelTakeoverWait(db2, waits[0]!.id, 121)).toBe(false)
      expect(listActiveTakeoverWaits(db2, 125)).toEqual([])
      return seeded
    })()
    expect(task2.id).toBeTruthy()
  })

  it('skips takeover wait creation when unknownOperations > 0', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'hachimi-takeover-unknown-'))
    const db = openDatabase(':memory:')
    cleanups.push(() => db.close(), () => rm(workspace, { recursive: true, force: true }))
    const sessionId = initializePrimary(db, 1)
    const events = createGatewayEvents()
    const controller = new AbortController()
    const permissions = createPermissionCoordinator(db, 'epoch', events, createGatewayGates(), controller.signal, 60_000, () => {})
    const broker = await createMcpBroker({ db, runEpoch: 'epoch', events, permissions, vault: createVaultStore(workspace) })
    const lease = createDesktopLease(desktopTarget('127.0.0.1:5901'))
    const mcp = await startPlaywrightMcpFixture()
    cleanups.push(async () => {
      controller.abort()
      permissions.close()
      lease.close()
      await mcp.close()
      await broker.close()
    })

    const orchestrator = createPrimaryOrchestrator({
      db, sessionId, epoch: 'epoch', events, permissions, shutdown: controller.signal,
      desktop: lease, desktopBridge: { openSession: (signal, scope) => Promise.resolve({
        listTools: async () => ({ tools: [{ name: 'browser_snapshot', inputSchema: { type: 'object', properties: {} } }] }),
        callTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
        close: async () => {},
      }) },
      desktopAutomationEnabled: true, workspace, attachments: createAttachmentStore(db, workspace),
      executor: {
        async execute(turn) {
          const desktopServer = turn.mcpServers?.find((s) => s.name === 'hachimi_desktop')
          if (desktopServer && 'url' in desktopServer) {
            const call = async (method: string, params?: unknown, id?: number) => fetch(desktopServer.url, {
              method: 'POST',
              headers: { authorization: desktopServer.headers[0]!.value, 'content-type': 'application/json' },
              body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
            })
            await call('initialize', { protocolVersion: '2025-03-26' }, 1)
            await call('notifications/initialized')
            await call('tools/call', { name: 'browser_request_human_takeover', arguments: { reason: 'login_required', summary: '需要登录' } }, 2)
          }
          // Record an unresolved external write operation on this turn.
          const current = findTask(db, String(db.prepare("SELECT id FROM turns WHERE session_id = ? AND source = 'worker' AND execution_status = 'running'").get(sessionId)?.id))!
          recordOperation(db, current, 'ext-op-1', 'write_op', 'dispatched_unknown', Date.now())
          await turn.onUpdate({ type: 'agent_message_chunk', text: '需要人工登录', sessionId })
          return 'completed'
        },
        async close() {},
      },
      budget: createMemoryBudget({ probe: () => ({ hostMemAvailable: Infinity, cgroupAvailable: Infinity }) }),
      workerEnabled: true, fake: false, wakeOutbox() {}, broker,
    })
    cleanups.push(() => orchestrator.close())

    const posted = orchestrator.post({ localId: 'u-1', text: '去登录', desktop: true }, false)
    await expect.poll(() => {
      const row = db.prepare("SELECT execution_status FROM turns WHERE user_message_id = ? AND source = 'worker'").get(posted.message.id)
      return row?.execution_status
    }, poll).toBe('completed')

    expect(listActiveTakeoverWaits(db, Date.now())).toEqual([])
  })

  it('expires on daemonInstanceId restart, freezes on SSE disconnect, and recovers or expires on reconnect', () => {
    using db = openDatabase(':memory:')
    const { task } = seedPrimaryWorker(db)
    const chainId = taskChainId(db, task.id)!
    const scopeId = 'chain:' + chainId

    completeTask(db, task, 'completed', 100, null, { text: '请登录', attachments: [] }, false, undefined, {
      scopeId, reason: 'login_required', summary: '登录', daemonInstanceId: 'daemon-A', browserEpoch: 1, scopeIncarnation: 2,
    })

    // SSE disconnected: must freeze wait regardless of stale views/epoch/ttl.
    expect(expireStaleTakeoverWaits(db, {
      now: 100 + 40 * 60_000,
      daemonConnected: false,
      daemonInstanceId: 'daemon-B',
      browserEpoch: 99,
      views: [],
    })).toBe(0)
    expect(listActiveTakeoverWaits(db, 150)).toHaveLength(1)

    // Reconnect with matching daemonInstanceId, browserEpoch, incarnation, windowAlive -> wait stays alive.
    expect(expireStaleTakeoverWaits(db, {
      now: 200,
      daemonConnected: true,
      daemonInstanceId: 'daemon-A',
      browserEpoch: 1,
      views: [{ scopeId, incarnation: 2, windowAlive: true }],
    })).toBe(0)
    expect(listActiveTakeoverWaits(db, 200)).toHaveLength(1)

    const transition = { now: 250, daemonInstanceId: 'daemon-A', previousEpoch: 1, browserEpoch: 3 }
    const waitEpoch = () => db.prepare("SELECT browser_epoch FROM desktop_takeover_waits WHERE status='waiting'").get()?.browser_epoch
    rebaseTakeoverWaitsEpoch(db, { ...transition, views: [{ scopeId, incarnation: 3, windowAlive: true }] })
    expect(waitEpoch()).toBe(1)
    rebaseTakeoverWaitsEpoch(db, { ...transition, views: [{ scopeId, incarnation: 2, windowAlive: true }] })
    expect(waitEpoch()).toBe(3)
    rebaseTakeoverWaitsEpoch(db, { ...transition, browserEpoch: 4, views: [{ scopeId, incarnation: 2, windowAlive: true }] })
    expect(waitEpoch()).toBe(4)

    // Active takeover preserves wait and extends TTL if approaching expiry.
    expect(expireStaleTakeoverWaits(db, {
      now: 100 + 28 * 60_000,
      daemonConnected: true,
      daemonInstanceId: 'daemon-A',
      browserEpoch: 4,
      views: [{ scopeId, incarnation: 2, windowAlive: true }],
      activeTakeoverScopeId: scopeId,
    })).toBe(0)
    expect(listActiveTakeoverWaits(db, 100 + 35 * 60_000)).toHaveLength(1)

    rebaseTakeoverWaitsEpoch(db, { ...transition, browserEpoch: 2, views: [{ scopeId, incarnation: 2, windowAlive: true }] })
    expect(waitEpoch()).toBe(4)

    // Reconnect with new daemonInstanceId (daemon restarted) -> expires immediately!
    expect(expireStaleTakeoverWaits(db, {
      now: 100 + 35 * 60_000,
      daemonConnected: true,
      daemonInstanceId: 'daemon-B',
      browserEpoch: 4,
      views: [{ scopeId, incarnation: 2, windowAlive: true }],
      activeTakeoverScopeId: scopeId,
    })).toBe(1)
    expect(listActiveTakeoverWaits(db, 100 + 35 * 60_000)).toEqual([])
  })

  it.runIf(process.platform === 'darwin' && macOsBrowserCandidates.some(path => existsSync(path)))(
    'resumes a retained login window in one click in headless built-in browser mode and rejects browser-mode endpoint', async () => {
      const db = openDatabase(':memory:')
      cleanups.push(() => db.close())
      const root = await mkdtemp(join(tmpdir(), 'hachimi-headless-resume-'))
      cleanups.push(() => rm(root, { recursive: true, force: true }))
      const manager = new LocalBrowserManager({ profileDir: join(root, 'profile') })
      const controller = new DesktopScopeController({ localBrowser: manager, lazyStart: true,
        files: new DesktopFileHandoff({ stateDir: root, humanDownloadsDir: join(root, 'downloads') }) })
      cleanups.push(() => controller.close())
      await controller.start()
      const server = createDesktopDaemonServer({ controller })
      const socket = join(root, 'desktop.sock')
      await server.listenUnix(socket)
      cleanups.push(() => server.close())
      const control = createDesktopControlClient('unix://' + socket)
      const lease = createDesktopLease(desktopTarget('127.0.0.1:5901'), {
        control, transport: 'screencast', onExpireWaits: params => expireStaleTakeoverWaits(db, params),
        onRebaseWaits: params => rebaseTakeoverWaitsEpoch(db, params),
      })
      const lifetime = new AbortController()
      cleanups.push(() => { lifetime.abort(); lease.close() })
      await lease.startDaemonSync(lifetime.signal)
      const { task } = seedThreadWorker(db)
      const scopeId = 'chain:' + taskChainId(db, task.id)
      const scope = await controller.activateScope({ scopeId, ownerId: task.id, label: 'Login', grantGen: 1 })
      await controller.ensureWorkerWindow(scope)
      await controller.revokeScope({ scopeId, grantGen: 1, closeWindows: false })
      const incarnation = scope.incarnation
      const completed = completeTask(db, task, 'completed', Date.now(), null, undefined, false, undefined, {
        scopeId, reason: 'login_required', summary: null, daemonInstanceId: controller.daemonInstanceId,
        browserEpoch: controller.getBrowserEpoch(), scopeIncarnation: incarnation,
      })
      expect(completed?.takeoverWaitCreated).toBe(true)
      const [wait] = listActiveTakeoverWaits(db)
      const handler = createRestHandler({ auth: createAuth('owner'), desktop: lease, desktopTakeover: {
        resumeWait(params: Omit<Parameters<typeof consumeTakeoverWaitAndEnqueue>[1], 'runEpoch' | 'now'>) {
          const resumed = consumeTakeoverWaitAndEnqueue(db, { ...params, runEpoch: 'epoch-2', now: Date.now() })
          return resumed.ok ? { ok: true, turnId: resumed.task.id } : resumed
        },
      } } as unknown as Gateway)
      expect((await httpRequest(handler, 'POST', 'browser-mode', { mode: 'headless' })).status).toBe(404)
      expect(listActiveTakeoverWaits(db).map(item => item.id)).toEqual([wait!.id])
      expect(scope.incarnation).toBe(incarnation)
      const resumed = await httpRequest(handler, 'POST', 'resume', { deviceId: 'mac', waitId: wait!.id, scopeId })
      expect(resumed).toMatchObject({ status: 200 })
      expect(controller.getBrowserMode()).toBe('headless')
      expect(listActiveTakeoverWaits(db)).toEqual([])
    }, 45_000)

  it('supports resume for both chain and task_thread, preserving inputs, confirmed operations, and delta/cold prompts', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'hachimi-takeover-prompt-'))
    const db = openDatabase(':memory:')
    cleanups.push(() => db.close(), () => rm(workspace, { recursive: true, force: true }))
    const attachments = createAttachmentStore(db, workspace)

    // 1. Primary chain resume
    const { task: pTask } = seedPrimaryWorker(db, '在网站导出报表', true)
    recordOperation(db, pTask, 'call-op-1', 'navigate https://example.com', 'dispatched_unknown', 15)
    recordOperation(db, pTask, 'call-op-1', 'navigate https://example.com', 'succeeded', 16)
    const pChain = taskChainId(db, pTask.id)!
    const pScope = 'chain:' + pChain
    completeTask(db, pTask, 'completed', 50, null, { text: '请先扫码登录', attachments: [] }, false, undefined, {
      scopeId: pScope, reason: 'login_required', summary: '需要扫码登录', daemonInstanceId: 'd1', browserEpoch: 1, scopeIncarnation: 1,
    })
    const pWait = listActiveTakeoverWaits(db, 50)[0]!
    const pRes = consumeTakeoverWaitAndEnqueue(db, {
      waitId: pWait.id, scopeId: pScope, daemonInstanceId: 'd1', browserEpoch: 1, scopeIncarnation: 1, windowAlive: true, runEpoch: 'epoch-2', now: 60,
    })
    expect(pRes.ok).toBe(true)
    if (!pRes.ok) throw new Error('expected ok')
    expect(pRes.task.parentTurnId).toBe(pTask.id)
    expect(pRes.task.generation).toBe(2)
    expect(taskChainId(db, pRes.task.id)).toBe(pChain)
    expect(readTurnInput(db, pRes.task.id)).toMatchObject({ instruction: '在网站导出报表', allowDesktop: true, desktop: true })
    expect(readTakeoverResumeContext(db, pRes.task.id)).toEqual({
      pausedTurnId: pTask.id, reason: 'login_required', summary: '需要扫码登录',
    })

    const pContext = readTaskContext(db, pRes.task)
    expect(pContext.confirmedOperations).toEqual([{ id: 'call-op-1', target: 'navigate https://example.com' }])
    const coldBlocks = await workerPrompt(db, workspace, attachments, pRes.task, readTurnInput(db, pRes.task.id), pRes.task.id,
      false, true, false, undefined, pContext)
    const coldText = coldBlocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n')
    expect(coldText).toContain('用户已完成云电脑人工操作并请求继续当前任务。请先调用 browser_snapshot 查看当前浏览器页面实际状态')
    expect(coldText).toContain('navigate https://example.com')

    const hotBlocks = await workerDelta(db, attachments, pRes.task, pContext, readTurnInput(db, pRes.task.id), workspace, pRes.task.id, pRes.task.inputWatermarkSeq, undefined, false, true)
    const hotText = hotBlocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n')
    expect(hotText).toContain('用户已完成云电脑人工操作并请求继续当前任务')
    expect(hotText).toContain('navigate https://example.com')
    expect(hotText).not.toContain('在网站导出报表')

    // 2. Task thread resume + supersede checks
    const { primaryId, threadId, task: tTask } = seedThreadWorker(db, '子会话完成表单')
    const tScope = 'thread:' + threadId
    completeTask(db, tTask, 'completed', 100, null, { text: '需要完成二次验证', attachments: [] }, false, undefined, {
      scopeId: tScope, reason: 'mfa_or_hardware_key', summary: '插入硬件密钥', daemonInstanceId: 'd1', browserEpoch: 1, scopeIncarnation: 2,
    })
    const tWait = listActiveTakeoverWaits(db, 100)[0]!
    const tRes = consumeTakeoverWaitAndEnqueue(db, {
      waitId: tWait.id, scopeId: tScope, daemonInstanceId: 'd1', browserEpoch: 1, scopeIncarnation: 2, windowAlive: true, runEpoch: 'epoch-2', now: 110,
    })
    expect(tRes.ok).toBe(true)
    if (!tRes.ok) throw new Error('expected ok')
    expect(tRes.task.sessionId).toBe(threadId)
    expect(taskChainId(db, tRes.task.id)).toBe(taskChainId(db, tTask.id))

    // Verify new thread message / compact / dispatch supersedes active wait
    // First claim & complete pRes.task (which was queued earlier on primaryId) so claimScheduledTask below claims tRes.task
    const pClaimed = claimScheduledTask(db, primaryId, 'worker', 'epoch-2', 112)!.task
    completeTask(db, pClaimed, 'completed', 113, null, { text: '已恢复并完成', attachments: [] })
    const claimedTRes = claimScheduledTask(db, primaryId, 'worker', 'epoch-2', 115)!.task
    expect(claimedTRes.id).toBe(tRes.task.id)
    completeTask(db, claimedTRes, 'completed', 120, null, { text: '再次等待', attachments: [] }, false, undefined, {
      scopeId: tScope, reason: 'manual_interaction', summary: null, daemonInstanceId: 'd1', browserEpoch: 1, scopeIncarnation: 2,
    })
    expect(listActiveTakeoverWaits(db, 120)).toHaveLength(1)
    admitTaskThreadMessage(db, threadId, { localId: 'follow', text: '我改主意了' }, {
      now: 130, runEpoch: 'epoch-2', maxPromptBytes: 100_000, desktopEnabled: true,
    })
    expect(listActiveTakeoverWaits(db, 130)).toEqual([])

    const claimedFollow = claimScheduledTask(db, primaryId, 'worker', 'epoch-2', 135)!
    completeTask(db, claimedFollow.task, 'completed', 140, null, { text: '又需要接管', attachments: [] }, false, undefined, {
      scopeId: tScope, reason: 'manual_interaction', summary: null, daemonInstanceId: 'd1', browserEpoch: 1, scopeIncarnation: 2,
    })
    expect(listActiveTakeoverWaits(db, 140)).toHaveLength(1)
    admitTaskThreadCompact(db, primaryId, threadId, { localId: 'cmp-1' }, { now: 150, runEpoch: 'epoch-2' })
    expect(listActiveTakeoverWaits(db, 150)).toEqual([])

    // Verify dispatchInTransaction supersedes active wait on existing primary chain
    const { task: dTask } = (() => {
      admitPrimaryMessage(db, primaryId, { localId: 'r-1', text: '继续上次的' }, {
        now: 160, runEpoch: 'epoch-2', deterministic: false, desktop: true, desktopEnabled: true, maxPromptBytes: 100_000,
      })
      const router = claimTask(db, primaryId, 'router', 'epoch-2', 165)!
      const pNext = insertTask(db, {
        sessionId: primaryId, userMessageId: pClaimed.userMessageId, parentTurnId: pClaimed.id, generation: 3,
        source: 'worker', title: pClaimed.title, inputWatermarkSeq: pClaimed.inputWatermarkSeq,
        memoryRevision: pClaimed.memoryRevision, runEpoch: 'epoch-2', now: 165,
      })
      storeTurnInput(db, pNext, readTurnInput(db, pClaimed.id))
      ensureTaskChain(db, pNext, pClaimed.id)
      db.prepare("UPDATE turns SET execution_status = 'running' WHERE id = ?").run(pNext.id)
      completeTask(db, findTask(db, pNext.id)!, 'completed', 166, null, { text: '需要接管', attachments: [] }, false, undefined, {
        scopeId: pScope, reason: 'login_required', summary: null, daemonInstanceId: 'd1', browserEpoch: 1, scopeIncarnation: 1,
      })
      expect(listActiveTakeoverWaits(db, 166)).toHaveLength(1)
      const dispatched = dispatchInTransaction(db, router, 'c-1', {
        dispatchKey: 'k-1', title: '继续链', instruction: '继续', chainId: pChain,
      }, 170)
      expect(dispatched).toBeDefined()
      expect(listActiveTakeoverWaits(db, 170)).toEqual([])
      return { task: dispatched! }
    })()
    expect(dTask.id).toBeTruthy()
  })

  it('awaits unfence before resume, preserves wait on unfence failure, ignores stale release, and serializes concurrent resume vs takeover', async () => {
    using db = openDatabase(':memory:')
    const { sessionId, task } = seedPrimaryWorker(db)
    const scopeId = 'chain:' + taskChainId(db, task.id)!
    const auth = createAuth('owner')
    const events = createGatewayEvents()
    const control = createDesktopControlClient('http://127.0.0.1:9223/mcp')
    const status: DesktopControlStatus = {
      daemonInstanceId: 'daemon-live',
      controllerEpoch: 1,
      controlSeq: 0,
      browserEpoch: 2,
      cdpConnected: true,
      cdpState: 'connected',
      daemonFence: 'open',
      daemonFenceOwner: 0,
      takeoverGen: 0,
      focusedScopeId: 'main',
      views: [
        { scopeId: 'main', label: '主浏览器', kind: 'main', ownerId: 'main', incarnation: 0, tabCount: 1, activeUrl: '', activeTitle: '', needsAttention: false, windowAlive: true, lastActiveAtMs: 1 },
        { scopeId, label: task.title, kind: 'worker', ownerId: scopeId, incarnation: 3, tabCount: 1, activeUrl: 'https://a.test', activeTitle: 'A', needsAttention: false, windowAlive: true, lastActiveAtMs: 2 },
      ],
    }
    vi.spyOn(control, 'reconcile').mockResolvedValue(status)
    vi.spyOn(control, 'getStatus').mockResolvedValue(status)
    vi.spyOn(control, 'getViews').mockResolvedValue(status)
    vi.spyOn(control, 'fence').mockImplementation(async (p) => {
      status.daemonFence = 'fenced'
      status.daemonFenceOwner = p.leaseId
      return { ok: true, browserEpoch: p.browserEpoch, controlSeq: p.controlSeq, focusedScopeId: p.targetScopeId, activeXid: 12, takeoverGen: 1 }
    })
    vi.spyOn(control, 'focus').mockImplementation(async (p) => ({
      ok: true, browserEpoch: p.browserEpoch, controlSeq: p.controlSeq, focusedScopeId: p.targetScopeId, activeXid: 12,
    }))
    const order: string[] = []
    const unfenceSpy = vi.spyOn(control, 'unfence')
    vi.spyOn(control, 'subscribeEvents').mockReturnValue(() => {})

    const lease = createDesktopLease(desktopTarget('127.0.0.1:5901'), {
      control,
      controllerEpoch: 1,
      onStateChanged: (revision) => events.ephemeral({ type: 'desktop.updated', revision }),
      onExpireWaits: (params) => expireStaleTakeoverWaits(db, params),
    })
    cleanups.push(() => lease.close())
    await lease.startDaemonSync(new AbortController().signal)

    const now = Date.now()
    completeTask(db, task, 'completed', now, null, { text: '请登录', attachments: [] }, false, undefined, {
      scopeId, reason: 'login_required', summary: '需要手动登录', daemonInstanceId: 'daemon-live', browserEpoch: 2, scopeIncarnation: 3,
    })
    const wait = listActiveTakeoverWaits(db, now)[0]!

    const resumedTurns: string[] = []
    const desktopTakeover = {
      listWaits: (now = Date.now()) => listActiveTakeoverWaits(db, now),
      findWait: (id: string) => db.prepare('SELECT id, scope_id AS scopeId FROM desktop_takeover_waits WHERE id = ?').get(id) as { id: string; scopeId: string } | undefined,
      reconcileWaits: (params: Parameters<typeof expireStaleTakeoverWaits>[1]) => expireStaleTakeoverWaits(db, params),
      cancelWait: (id: string, now = Date.now()) => cancelTakeoverWait(db, id, now),
      resumeWait: (params: Omit<Parameters<typeof consumeTakeoverWaitAndEnqueue>[1], 'runEpoch' | 'now'>) => {
        order.push('resume')
        const res = consumeTakeoverWaitAndEnqueue(db, { ...params, runEpoch: 'epoch-2', now: Date.now() })
        if (!res.ok) return res
        resumedTurns.push(res.task.id)
        lease.notifyWaitsChanged()
        return { ok: true as const, turnId: res.task.id }
      },
    }
    const handler = createRestHandler({ auth, desktop: lease, desktopTakeover } as unknown as Gateway)

    const waitsRes = await httpRequest(handler, 'GET', 'waits')
    expect(waitsRes.status).toBe(200)
    expect(desktopWaitsResponseSchema.parse(waitsRes.data).waits).toHaveLength(1)

    // Take over window
    const ticketRes = await httpRequest(handler, 'POST', 'ticket', { deviceId: 'mac', mode: 'takeover', protocol: 2, scopeId })
    expect(ticketRes.status).toBe(200)
    const { leaseId } = ticketRes.data as { leaseId: number }
    const grant = lease.consume((ticketRes.data as { ticket: string }).ticket)!
    if (grant.mode !== 'takeover') throw new Error('expected takeover')
    const gate: DesktopInputGate = {
      latestCutover: () => 0, isOpen: () => true, open: vi.fn(), close: vi.fn(), releaseHeldInputs: vi.fn(),
      awaitCutoverMarker: vi.fn(async () => true), drainServerFence: vi.fn(async () => 'ok' as const),
    }
    const disconnect = vi.fn()
    grant.attach(disconnect, { gate })
    await Promise.resolve()

    // Stale leaseId with resumeWaitId must NOT resume!
    const staleRelease = await httpRequest(handler, 'POST', 'release', { deviceId: 'mac', leaseId: leaseId + 99, resumeWaitId: wait.id })
    expect(staleRelease.status).toBe(409)
    expect(resumedTurns).toEqual([])
    expect(listActiveTakeoverWaits(db, Date.now())).toHaveLength(1)

    // Unfence failure preserves wait (503)
    unfenceSpy.mockRejectedValueOnce(new Error('daemon timeout'))
    const failedRelease = await httpRequest(handler, 'POST', 'release', { deviceId: 'mac', leaseId, resumeWaitId: wait.id })
    expect(failedRelease.status).toBe(503)
    expect(gate.close).toHaveBeenCalled()
    expect(disconnect).toHaveBeenCalled()
    expect(resumedTurns).toEqual([])
    expect(listActiveTakeoverWaits(db, Date.now())).toHaveLength(1)

    // Retry release with unfence succeeding (even with non-fatal restoreMain hiccup) -> awaits unfence THEN resumes!
    unfenceSpy.mockImplementationOnce(async (p) => {
      order.push('unfence')
      status.daemonFence = 'open'
      status.daemonFenceOwner = 0
      return { ok: true, lifted: true, browserEpoch: p.browserEpoch, controlSeq: p.controlSeq }
    })
    const okRelease = await httpRequest(handler, 'POST', 'release', { deviceId: 'mac', leaseId, resumeWaitId: wait.id })
    expect(okRelease.status).toBe(200)
    expect(desktopResumeResponseSchema.parse(okRelease.data)).toEqual({ ok: true, resumed: true, turnId: resumedTurns[0] })
    expect(order).toEqual(['unfence', 'resume'])
    expect(listActiveTakeoverWaits(db, Date.now())).toEqual([])

    // Concurrent resume vs takeover serialization
    const nextTask = findTask(db, resumedTurns[0]!)!
    db.prepare("UPDATE turns SET execution_status = 'completed', ended_at_ms = ? WHERE id = ?").run(Date.now(), nextTask.id)
    completeTask(db, nextTask, 'completed', Date.now(), null)
    const nextWaitTask = insertTask(db, {
      sessionId, userMessageId: nextTask.userMessageId, parentTurnId: nextTask.id, generation: 3,
      source: 'worker', title: nextTask.title, inputWatermarkSeq: nextTask.inputWatermarkSeq,
      memoryRevision: nextTask.memoryRevision, runEpoch: 'epoch-2', now: Date.now(),
    })
    storeTurnInput(db, nextWaitTask, readTurnInput(db, nextTask.id))
    ensureTaskChain(db, nextWaitTask, nextTask.id)
    db.prepare("UPDATE turns SET execution_status = 'running' WHERE id = ?").run(nextWaitTask.id)
    completeTask(db, nextWaitTask, 'completed', Date.now(), null, { text: '再次接管', attachments: [] }, false, undefined, {
      scopeId, reason: 'human_verification', summary: null, daemonInstanceId: 'daemon-live', browserEpoch: 2, scopeIncarnation: 3,
    })
    const wait2 = listActiveTakeoverWaits(db, Date.now())[0]!

    const gateFence = Promise.withResolvers<void>()
    vi.spyOn(control, 'fence').mockImplementationOnce(async (p) => {
      await gateFence.promise
      status.daemonFence = 'fenced'
      status.daemonFenceOwner = p.leaseId
      return { ok: true, browserEpoch: p.browserEpoch, controlSeq: p.controlSeq, focusedScopeId: p.targetScopeId, activeXid: 12, takeoverGen: 2 }
    })
    const takeoverPromise = httpRequest(handler, 'POST', 'ticket', { deviceId: 'mac', mode: 'takeover', protocol: 2, scopeId })
    const resumePromise = httpRequest(handler, 'POST', 'resume', { deviceId: 'mac', waitId: wait2.id, scopeId })
    gateFence.resolve()
    const [takeoverOut, resumeOut] = await Promise.all([takeoverPromise, resumePromise])
    expect(takeoverOut.status).toBe(200)
    expect(resumeOut.status).toBe(409)
    expect(listActiveTakeoverWaits(db, Date.now())).toHaveLength(1)
  })

  it.each(['hot', 'cold'] as const)('completes end-to-end takeover & %s auto-resume with fake-agy and real desktop daemon', async (mode) => {
    const isolation = await createIsolation()
    const controller = new DesktopScopeController({
      cdpEndpoint: 'http://127.0.0.1:9222',
      files: new DesktopFileHandoff({ stateDir: join(isolation.root, 'daemon') }),
    })
    const ctrlState = controller as unknown as {
      cdpState: string
      daemonFence: string
      browserEpoch: number
      targets: Map<string, { targetId: string; scopeId: string; page: { isClosed: () => boolean; url: () => string; title: () => Promise<string> }; createdAtMs: number }>
    }
    ctrlState.cdpState = 'connected'
    ctrlState.daemonFence = 'open'
    ctrlState.browserEpoch = 1
    // Simulate a live worker window in daemon when scope is activated for this E2E test.
    const origActivate = controller.activateScope.bind(controller)
    vi.spyOn(controller, 'activateScope').mockImplementation(async (req) => {
      const scope = await origActivate(req)
      ctrlState.cdpState = 'connected'
      if (!scope.targetIds.size) {
        const targetId = 'fake-target-' + scope.scopeId
        scope.targetIds.add(targetId)
        scope.activeTargetId = targetId
        scope.xids.add(42)
        ctrlState.targets.set(targetId, {
          targetId,
          scopeId: scope.scopeId,
          page: { isClosed: () => false, url: () => 'https://example.test/login', title: async () => '登录' },
          createdAtMs: Date.now(),
        })
      }
      return scope
    })
    vi.spyOn(controller, 'controlFence').mockImplementation(async (req) => ({
      ok: true, browserEpoch: req.browserEpoch, takeoverGen: 1, focusedScopeId: req.targetScopeId, activeXid: 42, controlSeq: req.controlSeq,
    }))
    vi.spyOn(controller, 'controlFocus').mockImplementation(async (req) => ({
      ok: true, browserEpoch: req.browserEpoch, focusedScopeId: req.targetScopeId, activeXid: 42, controlSeq: req.controlSeq,
    }))

    const daemon = createDesktopDaemonServer({ controller })
    const upstream = await startPlaywrightMcpFixture({ format: 'json', control: daemon.server })
    const scenarioPath = join(isolation.root, 'scenario.json')
    const dumpPath = join(isolation.root, 'dump.json')
    const wireLog = join(isolation.root, 'wire.jsonl')
    const args = ['acp', '--sandbox']
    await writeFile(scenarioPath, JSON.stringify({
      version: '1.5.21',
      usage: true,
      steps: [chunk('默认回复')],
      variants: [
        {
          channel: 'worker',
          startsWith: '<takeover_resume>',
          steps: [
            { type: 'mcp_call', server: 'hachimi_desktop', name: 'browser_snapshot', arguments: {}, expect: 'button 提交 [ref=e3]' },
            chunk('人工接管后已完成操作'),
          ],
        },
        {
          channel: 'worker',
          startsWith: '请登录网站',
          steps: [
            { type: 'mcp_call', server: 'hachimi_desktop', name: 'browser_navigate', arguments: { url: 'https://example.test/login' }, expect: '已打开测试网页' },
            {
              type: 'mcp_call', server: 'hachimi_desktop', name: 'browser_request_human_takeover',
              arguments: { reason: 'login_required', summary: '需要手动登录 example.test' },
              expectPrefix: '{"ok":true',
            },
            chunk('请接管云电脑完成登录后继续'),
          ],
        },
      ],
    }))
    const fakeAgy = { scenarioPath, dumpPath, gateDir: isolation.gateDir, wireLog }

    const gateway = await createGateway({
      path: isolation.database,
      token: 'test-token',
      launch: { executable: isolation.executable, args, cwd: isolation.workspace, environment: isolation.environment, fakeAgy, defaultModel: 'gemini-3.8-flash' },
      desktop: desktopTarget('127.0.0.1:5901'),
      desktopVerified: true,
      desktopMcpUrl: upstream.url,
      isolated: true,
      localMode: mode === 'hot',
      localWorker: mode === 'hot',
      localAgyHome: isolation.environment.HOME,
      agyAuth: { direct: true },
    })
    cleanups.push(async () => {
      await gateway.close()
      await upstream.close()
      await daemon.close()
      await controller.close()
      await isolation.cleanup()
    })

    // Wait for initial reconcile so daemonInstanceId is populated
    await expect.poll(async () => (await gateway.desktop!.getLiveAuthority()).connected, poll).toBe(true)

    if (mode === 'hot') {
      const created = gateway.taskThreads.create({ localId: 'e2e-thread-hot', title: '热恢复子任务', text: '请登录网站', desktop: false })
      expect(created.turn).toBeDefined()
    } else {
      const posted = gateway.workbench.post({ localId: 'e2e-' + mode, text: '请登录网站', desktop: true })
      expect(posted.turn).toBeDefined()
    }
    await expect.poll(() => gateway.desktopTakeover!.listWaits().length, poll).toBe(1)
    const wait = gateway.desktopTakeover!.listWaits()[0]!
    expect(wait.reason).toBe('login_required')
    expect(wait.summary).toBe('需要手动登录 example.test')

    // User takes over via desktop lease and releases with resumeWaitId
    const authPrincipal = gateway.auth.authenticate('Bearer test-token')!
    const ticket = await gateway.desktop!.issueV2({
      deviceId: 'mac-e2e', principalId: authPrincipal.id, mode: 'takeover', scopeId: wait.scopeId,
    })
    if (!ticket || !('leaseId' in ticket) || !ticket.leaseId) throw new Error('expected v2 takeover leaseId')
    const leaseId = ticket.leaseId
    const grant = gateway.desktop!.consume(ticket.ticket)!
    if (grant.mode !== 'takeover') throw new Error('expected takeover grant')
    grant.attach(vi.fn(), {
      gate: {
        latestCutover: () => 0, isOpen: () => true, open: vi.fn(), close: vi.fn(), releaseHeldInputs: vi.fn(),
        awaitCutoverMarker: vi.fn(async () => true), drainServerFence: vi.fn(async () => 'ok' as const),
      },
    })
    await Promise.resolve()

    const handler = createRestHandler(gateway)
    const relRes = await (() => {
      const req = new IncomingMessage(new Socket())
      req.url = '/api/desktop/release'
      req.method = 'POST'
      req.headers = { authorization: 'Bearer test-token', 'content-type': 'application/json' }
      req.push(Buffer.from(JSON.stringify({ deviceId: 'mac-e2e', leaseId, resumeWaitId: wait.id })))
      req.push(null)
      const res = new ServerResponse(req)
      const finished = Promise.withResolvers<void>()
      const end = vi.spyOn(res, 'end').mockImplementation(() => { finished.resolve(); return res })
      handler(req, res)
      return finished.promise.then(() => ({
        status: res.statusCode,
        data: JSON.parse(String(end.mock.calls[0]?.[0])) as { ok: boolean; resumed: boolean; turnId: string },
      }))
    })()

    expect(relRes.status).toBe(200)
    expect(relRes.data.resumed).toBe(true)
    expect(gateway.desktopTakeover!.listWaits()).toEqual([])

    // Verify successor worker runs and completes with browser_snapshot
    if (mode === 'hot') {
      await expect.poll(
        () => gateway.taskThreads.messages(wait.sessionId, { afterSeq: 0, limit: 20 })
          .some((m) => m.text.includes('人工接管后已完成操作')),
        poll,
      ).toBe(true)
    } else {
      await expect.poll(
        () => gateway.workbench.bootstrap(20, 10).tailMessages.some((m) => m.text.includes('人工接管后已完成操作')),
        poll,
      ).toBe(true)
    }
    expect(upstream.calls().map((c) => c.name)).toContain('browser_snapshot')
    const dumps = await readFile(dumpPath + '.prompts', 'utf8')
    const promptLines = dumps.trim().split('\n').map((line) => JSON.parse(line) as { sessionId: string; textBlocks: number; cwd: string })
      .filter(line => basename(line.cwd) !== 'router-empty')
    expect(promptLines).toHaveLength(2)
    if (mode === 'hot') {
      expect(new Set(promptLines.map((line) => line.sessionId)).size).toBe(1)
      expect(promptLines.at(-1)!.textBlocks).toBeLessThan(promptLines[0]!.textBlocks)
    } else {
      expect(new Set(promptLines.map((line) => line.sessionId)).size).toBe(2)
    }
  }, 20_000)

  it('rejects cross-scope release-and-resume, separates leaseIds across controllerEpoch restarts, blocks fenced /resume, preserves multi-pause confirmedOperations, and updates archived_exchanges', async () => {
    using db = openDatabase(':memory:')
    const { sessionId, task: turn1 } = seedPrimaryWorker(db, '提交订单并二次验证')
    const chainId = taskChainId(db, turn1.id)!
    const scopeA = 'chain:' + chainId
    const scopeB = 'chain:other-scope'

    // Record confirmed op before pause 1, pause, resume, pause 2, resume 2, complete
    recordOperation(db, turn1, 'call-order-1', 'submit_order', 'dispatched_unknown', 25)
    recordOperation(db, turn1, 'call-order-1', 'submit_order', 'succeeded', 26)
    completeTask(db, turn1, 'completed', 30, null, { text: '请先登录', attachments: [] }, false, undefined, {
      scopeId: scopeA, reason: 'login_required', summary: '登录页', daemonInstanceId: 'd-1', browserEpoch: 1, scopeIncarnation: 2,
    })
    const wait1 = listActiveTakeoverWaits(db, 30)[0]!
    const res1 = consumeTakeoverWaitAndEnqueue(db, {
      waitId: wait1.id, scopeId: scopeA, daemonInstanceId: 'd-1', browserEpoch: 1, scopeIncarnation: 2, windowAlive: true, runEpoch: 'epoch-1', now: 40,
    })
    expect(res1.ok).toBe(true)
    if (!res1.ok) return
    const turn2 = claimTask(db, sessionId, 'worker', 'epoch-1', 45)!
    expect(turn2.id).toBe(res1.task.id)
    completeTask(db, turn2, 'completed', 50, null, { text: '请完成二次验证', attachments: [] }, false, undefined, {
      scopeId: scopeA, reason: 'mfa_or_hardware_key', summary: '二次验证', daemonInstanceId: 'd-1', browserEpoch: 1, scopeIncarnation: 2,
    })
    const wait2 = listActiveTakeoverWaits(db, 50)[0]!
    const res2 = consumeTakeoverWaitAndEnqueue(db, {
      waitId: wait2.id, scopeId: scopeA, daemonInstanceId: 'd-1', browserEpoch: 1, scopeIncarnation: 2, windowAlive: true, runEpoch: 'epoch-1', now: 60,
    })
    expect(res2.ok).toBe(true)
    if (!res2.ok) return
    const turn3 = claimTask(db, sessionId, 'worker', 'epoch-1', 65)!
    const ctx3 = readTaskContext(db, turn3)
    expect(ctx3.confirmedOperations).toEqual([{ id: 'call-order-1', target: 'submit_order' }])
    completeTask(db, turn3, 'completed', 70, null, { text: '订单已完成，流量剩余 800GB', attachments: [] })
    const archived = db.prepare('SELECT assistant_excerpt, worker_turn_id FROM archived_exchanges WHERE user_message_id = ?').get(turn1.userMessageId)
    expect(archived?.worker_turn_id).toBe(turn3.id)
    expect(String(archived?.assistant_excerpt)).toContain('订单已完成，流量剩余 800GB')

    // Cross-epoch leaseId separation
    const leaseEpoch1 = createDesktopLease(desktopTarget('127.0.0.1:5901'), { controllerEpoch: 1 })
    const leaseEpoch2 = createDesktopLease(desktopTarget('127.0.0.1:5901'), { controllerEpoch: 2 })
    cleanups.push(() => leaseEpoch1.close(), () => leaseEpoch2.close())
    const t1 = await leaseEpoch1.issueV2({ deviceId: 'dev', principalId: 'p1', mode: 'takeover' })
    const t2 = await leaseEpoch2.issueV2({ deviceId: 'dev', principalId: 'p1', mode: 'takeover' })
    expect(t1 && 'leaseId' in t1 ? t1.leaseId : 0).toBe(1)
    expect(t2 && 'leaseId' in t2 ? t2.leaseId : 0).toBe(1_000_001)

    // Cross-scope release-and-resume rejected without releasing lease A or consuming wait B; fenced /resume rejected with 503
    let fenceState: 'open' | 'fenced' = 'fenced'
    const fakeControl = {
      getStatus: vi.fn(async (): Promise<DesktopControlStatus> => ({
        daemonInstanceId: 'd-scope',
        browserEpoch: 1,
        controllerEpoch: 1,
        controlSeq: 1,
        cdpConnected: true,
        cdpState: 'connected',
        daemonFence: fenceState,
        daemonFenceOwner: fenceState === 'fenced' ? 1 : 0,
        takeoverGen: 1,
        focusedScopeId: scopeA,
        views: [
          { scopeId: scopeA, label: 'A', kind: 'worker', ownerId: scopeA, incarnation: 1, tabCount: 1, activeUrl: 'https://a.test', activeTitle: 'A', needsAttention: false, windowAlive: true, lastActiveAtMs: 1 },
          { scopeId: scopeB, label: 'B', kind: 'worker', ownerId: scopeB, incarnation: 1, tabCount: 1, activeUrl: 'https://b.test', activeTitle: 'B', needsAttention: false, windowAlive: true, lastActiveAtMs: 1 },
        ],
      })),
      getViews: vi.fn(),
      reconcile: vi.fn(async () => fakeControl.getStatus()),
      fence: vi.fn(async (req: { controlSeq: number; targetScopeId: string }) => {
        fenceState = 'fenced'
        return { ok: true as const, browserEpoch: 1, takeoverGen: 2, focusedScopeId: req.targetScopeId, activeXid: 1, controlSeq: req.controlSeq }
      }),
      focus: vi.fn(),
      unfence: vi.fn(async (req: { controlSeq: number }) => {
        fenceState = 'open'
        return { ok: true as const, lifted: true, browserEpoch: 1, controlSeq: req.controlSeq }
      }),
      activateScope: vi.fn(),
      revokeScope: vi.fn(),
      vaultInspect: vi.fn(),
      vaultFill: vi.fn(),
      subscribeEvents: vi.fn(() => () => {}),
    }
    const lease = createDesktopLease(desktopTarget('127.0.0.1:5901'), {
      control: fakeControl as unknown as ReturnType<typeof createDesktopControlClient>,
      controllerEpoch: 1,
    })
    cleanups.push(() => lease.close())
    await lease.startDaemonSync(new AbortController().signal)
    const auth = createAuth('owner')
    const waitBId = randomUUID()
    const resumeMock = vi.fn(() => ({ ok: true as const, turnId: 'should-not-run' }))
    const handler = createRestHandler({
      auth,
      desktop: lease,
      desktopTakeover: {
        listWaits: () => [],
        findWait: (id: string) => (id === waitBId ? { id: waitBId, scopeId: scopeB } : undefined),
        reconcileWaits: () => 0,
        cancelWait: () => false,
        resumeWait: resumeMock,
      },
    } as unknown as Gateway)

    const ownerPrincipal = auth.authenticate('Bearer owner')!
    const issued = await lease.issueV2({ deviceId: 'dev1', principalId: ownerPrincipal.id, mode: 'takeover', scopeId: scopeA })
    expect(issued && 'leaseId' in issued ? issued.leaseId : undefined).toBe(1)
    const mismatch = await httpRequest(handler, 'POST', 'release', { deviceId: 'dev1', leaseId: 1, resumeWaitId: waitBId })
    expect(mismatch.status).toBe(409)
    expect(mismatch.data).toEqual({ error: 'takeover_scope_mismatch' })
    expect(lease.manualControl()).toBe(true)
    expect(resumeMock).not.toHaveBeenCalled()

    // Release lease A normally, keep daemonFence='fenced' to simulate delayed unfence, verify /resume rejects with 503
    lease.release('dev1', ownerPrincipal.id, 1)
    fenceState = 'fenced'
    const fencedResume = await httpRequest(handler, 'POST', 'resume', { deviceId: 'dev1', waitId: waitBId, scopeId: scopeB })
    expect(fencedResume.status).toBe(503)
    expect(resumeMock).not.toHaveBeenCalled()
  })

  it('verifies page change before registering takeover and clears pending takeover on subsequent navigation', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'hachimi-takeover-broker-verify-'))
    const db = openDatabase(':memory:')
    cleanups.push(() => db.close(), () => rm(workspace, { recursive: true, force: true }))
    const { task } = seedPrimaryWorker(db, '打开榜单页面并确认状态', true)
    const scopeId = 'chain:' + taskChainId(db, task.id)!
    const events = createGatewayEvents()
    const abort = new AbortController()
    const permissions = createPermissionCoordinator(db, 'epoch-1', events, createGatewayGates(), abort.signal, 60_000, () => {})
    const broker = await createMcpBroker({ db, runEpoch: 'epoch-1', events, permissions, vault: createVaultStore(workspace) })

    const verifyTakeoverState = vi.fn()
    const control = {
      getStatus: vi.fn(async (): Promise<DesktopControlStatus> => ({
        daemonInstanceId: 'd-verify',
        browserEpoch: 1,
        controllerEpoch: 1,
        controlSeq: 0,
        cdpConnected: true,
        cdpState: 'connected',
        daemonFence: 'open',
        daemonFenceOwner: 0,
        takeoverGen: 0,
        focusedScopeId: scopeId,
        views: [{
          scopeId,
          label: task.title,
          kind: 'worker',
          ownerId: scopeId,
          incarnation: 2,
          tabCount: 1,
          activeUrl: 'https://board.test',
          activeTitle: 'Board',
          needsAttention: false,
          windowAlive: true,
          lastActiveAtMs: 1,
        }],
      })),
      activateScope: vi.fn(async (req: { scopeId: string; label: string; ownerId: string; grantGen: number }) => ({
        ...req,
        incarnation: 2,
      })),
      revokeScope: vi.fn(async () => ({ ok: true })),
      verifyTakeoverState,
      subscribeEvents: vi.fn(() => () => {}),
    }
    const lease = createDesktopLease(desktopTarget('127.0.0.1:5901'), {
      control: control as unknown as ReturnType<typeof createDesktopControlClient>,
      controllerEpoch: 1,
    })
    const progress = createTurnProgress(projectTurnV1(task), events)
    const onTakeoverRequested = vi.fn()
    const onTakeoverCleared = vi.fn()
    const bridge = {
      openSession: vi.fn(async () => ({
        listTools: async () => ({ tools: [] }),
        callTool: vi.fn(async (name: string) => ({
          content: [{ type: 'text' as const, text: `ok:${name}` }],
        })),
        close: async () => {},
      })),
    }
    const mounted = broker.mountDesktop(
      task,
      { bridge, lease, tools: builtinDesktopTools(), onTakeoverRequested, onTakeoverCleared },
      progress,
      abort.signal,
      0,
    )
    cleanups.push(async () => {
      await mounted.revoke()
      progress.stop()
      abort.abort()
      permissions.close()
      lease.close()
      await broker.close()
    })

    const callMcp = async (method: string, params?: unknown, id?: number) => {
      const res = await fetch(mounted.server.url, {
        method: 'POST',
        headers: { authorization: mounted.server.headers[0]!.value, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      })
      if (res.status === 202) return undefined
      return (await res.json()) as { result?: { content: Array<{ type: string; text: string }>; isError?: boolean } }
    }
    await callMcp('initialize', { protocolVersion: '2025-03-26' }, 1)
    await callMcp('notifications/initialized')

    const freshSnapshot = 'Page URL: https://board.test\nPage Title: Board\nSnapshot:\n```yaml\n- heading "Rank 1"\n```'
    verifyTakeoverState.mockResolvedValueOnce({
      alive: true,
      changed: true,
      url: 'https://board.test',
      title: 'Board',
      snapshot: freshSnapshot,
    })
    const changedRes = await callMcp('tools/call', {
      name: 'browser_request_human_takeover',
      arguments: { reason: 'human_verification', summary: '需要通过验证' },
    }, 2)
    expect(changedRes?.result?.isError).toBe(false)
    const changedPayload = JSON.parse(changedRes!.result!.content[0]!.text) as {
      ok: boolean
      accepted: boolean
      pageChanged?: boolean
      snapshot?: string
    }
    expect(changedPayload).toMatchObject({
      ok: false,
      accepted: false,
      pageChanged: true,
      snapshot: freshSnapshot,
    })
    expect(onTakeoverRequested).not.toHaveBeenCalled()

    onTakeoverCleared.mockClear()
    verifyTakeoverState.mockResolvedValueOnce({ alive: true, changed: false })
    const acceptedRes = await callMcp('tools/call', {
      name: 'browser_request_human_takeover',
      arguments: { reason: 'login_required', summary: '需要登录账号' },
    }, 3)
    expect(acceptedRes?.result?.isError).toBe(false)
    expect(JSON.parse(acceptedRes!.result!.content[0]!.text)).toMatchObject({ ok: true, accepted: true })
    expect(onTakeoverRequested).toHaveBeenCalledTimes(1)

    const navRes = await callMcp('tools/call', {
      name: 'browser_navigate',
      arguments: { url: 'https://board.test/next' },
    }, 4)
    expect(navRes?.result?.isError).toBeFalsy()
    expect(onTakeoverCleared).toHaveBeenCalledTimes(1)
  })

  it('prevents subsession supervisor from enqueuing or treating takeover-waiting thread as fresh until cancelled', () => {
    using db = openDatabase(':memory:')
    const { threadId, task } = seedThreadWorker(db, '子会话打开需要验证的页面')

    const settled = completeTask(db, task, 'completed', 100, null, { text: '请先在云电脑完成验证', attachments: [] }, false, undefined, {
      scopeId: 'thread:' + threadId,
      reason: 'human_verification',
      summary: '需要完成页面校验',
      daemonInstanceId: 'd-sup',
      browserEpoch: 1,
      scopeIncarnation: 1,
    })
    expect(settled?.takeoverWaitCreated).toBe(true)
    expect(db.prepare('SELECT 1 FROM task_thread_supervisor_jobs WHERE source_turn_id = ?').get(task.id)).toBeUndefined()
    expect(isThreadFreshForSupervisor(db, threadId, task.id)).toBe(false)

    const wait = listActiveTakeoverWaits(db, 100)[0]!
    expect(cancelTakeoverWait(db, wait.id, 110)).toBe(true)
    expect(isThreadFreshForSupervisor(db, threadId, task.id)).toBe(true)
  })

  it('resets router_batches.reply_id on takeover resume so archived_exchanges records the final delivered reply', () => {
    using db = openDatabase(':memory:')
    const sessionId = initializePrimary(db, 1)
    admitPrimaryMessage(db, sessionId, { localId: randomUUID(), text: '帮我查总榜单第一名' }, {
      now: 10, runEpoch: 'epoch-1', deterministic: false, desktop: false, desktopEnabled: true, maxPromptBytes: 100_000,
    })
    const router = claimTask(db, sessionId, 'router', 'epoch-1', 20)!
    expect(findRouterBatch(db, sessionId, router.userMessageId)?.leaderId).toBe(router.id)

    const dispatched = transaction(db, () => dispatchInTransaction(db, router, 'call-batch-1', {
      dispatchKey: 'batch-worker-1', title: '查总榜单', instruction: '打开页面并获取第一名', desktop: true,
    }, 25))!
    completeTask(db, router, 'completed', 26, null, undefined, true)

    const worker1 = claimTask(db, sessionId, 'worker', 'epoch-1', 30)!
    expect(worker1.id).toBe(dispatched.id)
    const scopeId = 'chain:' + taskChainId(db, worker1.id)!

    const paused = completeTask(db, worker1, 'completed', 40, null, { text: '请先完成验证', attachments: [] }, false, undefined, {
      scopeId,
      reason: 'human_verification',
      summary: '等待用户完成验证',
      daemonInstanceId: 'd-batch',
      browserEpoch: 1,
      scopeIncarnation: 1,
    })!
    expect(paused.takeoverWaitCreated).toBe(true)
    expect(db.prepare('SELECT reply_id FROM router_batches WHERE leader_id = ?').get(router.id)?.reply_id).toBe(paused.message!.id)

    const wait = listActiveTakeoverWaits(db, 40)[0]!
    const resumed = consumeTakeoverWaitAndEnqueue(db, {
      waitId: wait.id, scopeId, daemonInstanceId: 'd-batch', browserEpoch: 1, scopeIncarnation: 1, windowAlive: true, runEpoch: 'epoch-1', now: 50,
    })
    expect(resumed.ok).toBe(true)
    if (!resumed.ok) throw new Error('expected ok')
    expect(db.prepare('SELECT reply_id FROM router_batches WHERE leader_id = ?').get(router.id)?.reply_id).toBeNull()

    const worker2 = claimTask(db, sessionId, 'worker', 'epoch-1', 60)!
    expect(worker2.id).toBe(resumed.task.id)
    const final = completeTask(db, worker2, 'completed', 70, null, { text: '总榜单第一名是 Model Omega', attachments: [] })!

    expect(db.prepare('SELECT reply_id FROM router_batches WHERE leader_id = ?').get(router.id)?.reply_id).toBe(final.message!.id)
    const archived = db.prepare('SELECT assistant_excerpt FROM archived_exchanges WHERE user_message_id = ?').get(worker1.userMessageId)
    expect(String(archived?.assistant_excerpt)).toContain('总榜单第一名是 Model Omega')
  })

  it('requires browser tool manifest on takeover resume even when original turn had desktop=false and allowDesktop=true', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'hachimi-takeover-require-browser-'))
    const db = openDatabase(':memory:')
    cleanups.push(() => db.close(), () => rm(workspace, { recursive: true, force: true }))
    const { task } = seedPrimaryWorker(db, '在网页完成任务并汇总', false)
    expect(readTurnInput(db, task.id)).toMatchObject({ desktop: false, allowDesktop: true })

    const scopeId = 'chain:' + taskChainId(db, task.id)!
    completeTask(db, task, 'completed', 40, null, { text: '需要完成人工验证', attachments: [] }, false, undefined, {
      scopeId,
      reason: 'human_verification',
      summary: '等待通过验证',
      daemonInstanceId: 'd-req',
      browserEpoch: 1,
      scopeIncarnation: 1,
    })
    const wait = listActiveTakeoverWaits(db, 40)[0]!
    const resumed = consumeTakeoverWaitAndEnqueue(db, {
      waitId: wait.id, scopeId, daemonInstanceId: 'd-req', browserEpoch: 1, scopeIncarnation: 1, windowAlive: true, runEpoch: 'epoch-1', now: 50,
    })
    expect(resumed.ok).toBe(true)
    if (!resumed.ok) throw new Error('expected ok')

    const events = createGatewayEvents()
    const abort = new AbortController()
    const permissions = createPermissionCoordinator(db, 'epoch-1', events, createGatewayGates(), abort.signal, 60_000, () => {})
    const broker = await createMcpBroker({ db, runEpoch: 'epoch-1', events, permissions, vault: createVaultStore(workspace) })
    const lease = createDesktopLease(desktopTarget('127.0.0.1:5901'))
    cleanups.push(async () => {
      abort.abort()
      permissions.close()
      lease.close()
      await broker.close()
    })

    const ctx: WorkerContext = {
      db,
      executor: { execute: vi.fn(), close: vi.fn() } as unknown as AgentExecutor,
      broker,
      desktopAutomationEnabled: true,
      desktop: lease,
      desktopBridge: {
        openSession: vi.fn(async () => {
          throw new Error('desktop upstream unreachable')
        }),
      },
      events,
      permissions,
      workspace,
      attachments: createAttachmentStore(db, workspace),
      fake: false,
      modelRouter: new AdaptiveModelRouter(db),
    }

    let caught: unknown
    try {
      await prepareWorkerAttempt(ctx, resumed.task, abort.signal, 1)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(BrokerError)
    expect(caught).toMatchObject({ status: 502, code: 'desktop_mcp_upstream_unavailable' })
  })
})
