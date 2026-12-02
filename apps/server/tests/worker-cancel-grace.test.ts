import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { AgyAcpExecutor } from '../src/acp/agy-acp-executor.ts'
import * as launcher from '../src/acp/process-launcher.ts'
import { openDatabase } from '../src/db/database.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask } from '../src/db/primary-tasks.ts'
import { workerDeliveryUnknown } from '../src/db/session-bindings.ts'
import { beginCancellation, recordOperation, settleCancellation } from '../src/db/steering.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { AdaptiveModelRouter } from '../src/services/adaptive-model-router.ts'
import { createAttachmentStore } from '../src/services/attachments.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { gatewaySessionCache } from '../src/services/gateway-session-cache.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryWorker } from '../src/services/primary-worker.ts'

function workerWire(drained: boolean, rejectStop: boolean) {
  const methods: string[] = []
  const prompted = Promise.withResolvers<void>()
  const cancelling = Promise.withResolvers<void>()
  let finish = () => {}
  let disconnect = () => {}
  let invalidMode = () => {}
  const launch = vi.spyOn(launcher, 'launchManagedAcpProcess').mockImplementation(async () => {
    const closed = Promise.withResolvers<{ code: null; signal: null }>()
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const send = (frame: object) => stdout.write(Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n'))
    disconnect = () => { stdout.end(); closed.resolve({ code: null, signal: null }) }
    const id = randomUUID()
    let retained = false
    stdin.on('data', (line: Buffer) => {
      const frame = JSON.parse(line.toString()) as { id: number; method: string; params: { sessionId?: string } }
      methods.push(frame.method)
      const reply = (result: object) => send({ id: frame.id, result })
      if (frame.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } })
      if (frame.method === 'session/new' || frame.method === 'session/resume') reply({
        sessionId: frame.params.sessionId ?? id, modes: { currentModeId: 'accept-edits', availableModes: [{ id: 'accept-edits', name: 'edit' }] },
        configOptions: [{ type: 'select', id: 'model', name: 'Model', currentValue: 'neon', options: [{ name: 'Neon', value: 'neon' }] }],
      })
      if (frame.method === 'session/prompt') {
        const update = (body: object) => send({ method: 'session/update', params: { sessionId: frame.params.sessionId, update: body } })
        update({ sessionUpdate: 'usage_update', used: 100, size: 10000 })
        invalidMode = () => update({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' })
        finish = () => reply({ stopReason: 'cancelled' })
        if (methods.filter((m) => m === 'session/prompt').length === 1) prompted.resolve()
        else reply({ stopReason: 'end_turn' })
      }
      if (frame.method === 'session/cancel') cancelling.resolve()
    })
    return { stdin, stdout, closed: closed.promise, usageSource: { processId: id, begin: () => ({ collect: () => ({ capture: 'missing', rows: [] }) }) },
      stored: async () => retained, drained: () => drained,
      async stop(retain = false) {
        retained = retain
        disconnect()
        await closed.promise
        if (rejectStop) throw new Error('transport stop failed')
      },
    }
  })
  return { methods, prompted, cancelling, finish: () => finish(), disconnect: () => disconnect(), invalidMode: () => invalidMode(), close: () => launch.mockRestore() }
}

it.each(['grace', 'timeout', 'undrained', 'operation', 'invalid-mode', 'crash', 'stop-error', 'grace-undrained'] as const)(
  'settles the Worker and its steer from the ACP stop and operation receipts (%s)', async (mode) => {
    using db = openDatabase(':memory:')
    const dir = await mkdtemp(join(tmpdir(), 'worker-grace-'))
    const now = Date.now()
    const epoch = randomUUID()
    const sessionId = initializePrimary(db, now)
    const fakeAgy = { scenarioPath: join(dir, 'scenario'), dumpPath: join(dir, 'dump'), gateDir: dir }
    const launch = { executable: 'agy', args: [], cwd: dir, fakeAgy }
    const sessionCache = await gatewaySessionCache(db, dir, { path: ':memory:', token: 'test', launch })
    const wire = workerWire(!['undrained', 'grace-undrained', 'stop-error'].includes(mode), mode === 'stop-error')
    const executor = new AgyAcpExecutor({
      ...launch, sessionCache: sessionCache.local, remoteCache: mode !== 'timeout', cancelMs: mode === 'grace' ? undefined : 25,
    }, () => {}, () => {})
    const events = createGatewayEvents()
    const controller = new AbortController()
    const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), new AbortController().signal, 60_000, () => {})
    try {
      const worker = createPrimaryWorker({ db, executor, workspace: dir, permissions, events, fake: true, desktopAutomationEnabled: false,
        sessionCache, attachments: createAttachmentStore(db, dir), modelRouter: new AdaptiveModelRouter(db) })
      admitPrimaryMessage(db, sessionId, { localId: randomUUID(), text: 'Start a background task' }, {
        now, runEpoch: epoch, deterministic: true, desktop: false, maxPromptBytes: 1_000_000,
      })
      const task = claimTask(db, sessionId, 'worker', epoch, now + 1)!
      const state = { drained: true }
      const run = worker.execute(task, controller.signal, state)
      await Promise.race([wire.prompted.promise, run.then(() => { throw new Error('worker never prompted') })])
      if (mode === 'crash') {
        wire.disconnect()
        expect((await run).status).toBe('interrupted_unknown')
        return
      }
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      if (mode === 'operation') recordOperation(db, task, 'call', 'connector', 'dispatched_unknown', now + 2)
      const cancel = beginCancellation(db, sessionId, task.id, task.generation, now + 3, 'New direction')!
      if (mode === 'invalid-mode') {
        wire.invalidMode()
        await wire.cancelling.promise
      }
      controller.abort('user_cancel')
      await wire.cancelling.promise
      if (mode === 'grace' || mode === 'grace-undrained') {
        if (mode === 'grace') await vi.advanceTimersByTimeAsync(4500)
        wire.finish()
      } else await vi.advanceTimersByTimeAsync(25)
      const { status } = await run
      vi.useRealTimers()
      const uncertain = mode !== 'grace' && mode !== 'timeout'
      const settled = settleCancellation(db, cancel.task, now + 4, epoch, state.drained && status !== 'interrupted_unknown')!
      expect(settled.task.executionStatus).toBe(uncertain ? 'interrupted_unknown' : 'cancelled')
      expect(workerDeliveryUnknown(db, task)).toBe(uncertain)
      if (uncertain) {
        expect(settled.successor).toBeUndefined()
        expect(db.prepare('SELECT status FROM steer_queue').get()?.status).toBe('needs_review')
        return
      }
      expect(status).toBe('cancelled')
      expect(db.prepare('SELECT state FROM session_deliveries WHERE turn_id=?').get(task.id)?.state).toBe('committed')
      expect(db.prepare('SELECT status,invalidation_reason FROM session_bindings').get()).toEqual(mode === 'grace'
        ? { status: 'ready', invalidation_reason: null } : { status: 'invalid', invalidation_reason: 'worker_cancel_unsettled' })
      if (mode === 'timeout') {
        await sessionCache.prune()
        expect(db.prepare('SELECT purged_at_ms FROM session_bindings').get()?.purged_at_ms).toEqual(expect.any(Number))
        expect(await sessionCache.local.listStoreScopes()).toEqual([])
        expect(await sessionCache.local.listRunScopes()).toEqual([])
      }
      const next = claimTask(db, sessionId, 'worker', epoch, now + 5)!
      expect(next.id).toBe(settled.successor?.id)
      expect((await worker.execute(next, new AbortController().signal, { drained: true })).status).toBe('completed')
      expect(wire.methods.filter((m) => m === 'session/new' || m === 'session/resume')).toEqual([
        'session/new', mode === 'grace' ? 'session/resume' : 'session/new',
      ])
    } finally {
      vi.useRealTimers()
      permissions.close()
      await executor.close()
      wire.close()
      await rm(dir, { recursive: true, force: true })
    }
  },
)
