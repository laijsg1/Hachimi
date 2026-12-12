import { randomUUID } from 'node:crypto'
import fc from 'fast-check'
import { expect, it, vi } from 'vitest'
import { ModelTierChannel } from '../src/acp/model-tier-channel.ts'
import { forgetMemoryItem } from '../src/db/memory-forget.ts'
import { createVaultStore } from '../src/security/vault-store.ts'
import { writeToolMemory } from '../src/services/memory-tool.ts'
import { commitMemoryEdits } from '../src/db/memory-write.ts'
import { initializeMemory, memoryRevision } from '../src/db/memory-items.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import type { BrokerRpc } from '../src/services/broker-http.ts'
import * as broker from '../src/services/broker-http.ts'
import { createRouterCoordServer } from '../src/services/router-coord-server.ts'
import { readRouterCheck } from '../src/db/router-checks.ts'
import type { RouterTool } from '../src/services/router-tools.ts'
import type { RouterIntentVerifier } from '../src/services/router-intent-guard.ts'
import { admitWorkerFixture } from './support/worker-admission.ts'
import { claimTask, findTask } from '../src/db/primary-tasks.ts'
import { readRouterBinding, readRouterSession, routerStorageResult } from '../src/db/router-sessions.ts'
import { stalledTasks } from '../src/db/steering.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryRouter } from '../src/services/primary-router.ts'
import { createSteerCoordinator } from '../src/services/steer-coordinator.ts'
import { scheduledRouter } from './support/scheduled-router.ts'

async function fixture(idleMs = 60_000, tokens = 40_000, compactTimeoutMs = 30_000,
  options: NonNullable<Parameters<typeof scheduledRouter>[1]> & { verifier?: RouterIntentVerifier; deadlineMs?: number; preparationMs?: number } = {}) {
  const scheduler = fc.sample(fc.scheduler(), { numRuns: 1, seed: 104 })[0]!
  const h = await scheduledRouter(scheduler, { idleMs, cancelMs: 25, tokens, compactTimeoutMs, ...options })
  const events = createGatewayEvents()
  const permissions = createPermissionCoordinator(h.db, h.epoch, events, createGatewayGates(), new AbortController().signal, 60_000, () => {})
  const steering = createSteerCoordinator({ db: h.db, sessionId: h.sessionId, epoch: h.epoch, permissions,
    publish() {}, settled() {} })
  const channel = new ModelTierChannel(h.router)
  const pauses = new Map<'prepared' | 'confirmed', () => Promise<void>>()
  const dispatch: typeof h.dispatch = async (task, snapshot, signal, targets, recall, run, hold, cancel) => {
    const result = await h.dispatch(task, snapshot, signal, targets, recall, async (input) => {
      await pauses.get('prepared')?.()
      return run(input)
    }, hold, cancel)
    await pauses.get('confirmed')?.()
    return result
  }
  let tool: RouterTool | undefined
  const primary = createPrimaryRouter(h.db, (input) => {
    tool = input.tool
    return channel.execute({ ...input, mode: 'coord', blocks: [...input.context!.blocks] })
  }, {
    writeMemory: (task, callId, input) => writeToolMemory({ db: h.db, events, vault: createVaultStore(h.dir, h.dir + '/keys'),
      onMemoryChanged: h.cache.contextChanged }, task, 'router', callId, input),
    events, steering, coord: h.coord, publish() {}, settled() {}, timeline() {},
    preparationMs: options.preparationMs ?? 35_000, deadlineMs: options.deadlineMs,
    workerEnabled: false, continueSession: dispatch, verifier: options.verifier,
    discardResident: homeScope => h.router.invalidate(homeScope),
  })
  function start(text: string = randomUUID()) {
    const task = h.admit(Date.now(), text)
    const controller = new AbortController()
    steering.track(task, controller)
    const done = primary.execute(task, controller.signal).finally(() => steering.release(task))
    return { task, done, stop: () => steering.stop(task.id, task.generation) }
  }
  async function turn() {
    const { task, done } = start()
    await scheduler.waitFor(done)
    expect(findTask(h.db, task.id)?.executionStatus).toBe('completed')
    return readRouterBinding(h.db, h.sessionId)!
  }
  function pause(phase: 'prepared' | 'confirmed') {
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    pauses.set(phase, () => { entered.resolve(); return resume.promise })
    return { entered: entered.promise, release() { pauses.delete(phase); resume.resolve() } }
  }
  return { ...h, scheduler, turn, start, pause, call: (request: unknown) => tool!(request), close: async () => { permissions.close(); await h.close() } }
}

it.each(['ordinary', 'new memory', 'timeout'] as const)('settles a user cancellation with its original prompt and fence (%s)', async (mode) => {
  const h = await fixture()
  try {
    const first = await h.turn()
    const previous = readRouterSession(h.db, h.sessionId)
    expect(first.storageConfirmed).toBe(false)
    if (mode === 'new memory') initializeMemory(h.db, { memory: randomUUID() }, Date.now())
    const gate = h.blockPrompt(mode === 'timeout')
    const origin = randomUUID()
    const sibling = randomUUID()
    if (mode === 'ordinary') admitPrimaryMessage(h.db, h.sessionId, { localId: randomUUID(), text: sibling }, {
      now: Date.now(), runEpoch: h.epoch, deterministic: false, desktop: false, maxPromptBytes: 12_000_000,
    })
    const second = h.start(origin)
    await h.scheduler.waitFor(gate.started)
    expect(second.stop()?.executionStatus).toBe('cancelling')
    await h.scheduler.waitFor(second.done)
    gate.release()
    expect(findTask(h.db, second.task.id)?.executionStatus).toBe('cancelled')
    if (mode === 'timeout') expect(h.db.prepare('SELECT status,invalidation_reason FROM session_bindings WHERE home_scope=?').get(first.homeScope))
      .toEqual({ status: 'invalid', invalidation_reason: 'router_prompt_unconfirmed_drained' })
    expect(readRouterSession(h.db, h.sessionId)).toEqual(previous)
    expect(h.db.prepare('SELECT state FROM session_deliveries WHERE turn_id=?').get(second.task.id)?.state)
      .toBe(mode === 'timeout' ? 'unknown' : 'cancelled')
    if (mode === 'ordinary') {
      expect(readRouterBinding(h.db, h.sessionId)).toMatchObject({ homeScope: first.homeScope, cancelledNotice: true })
      expect(h.seals).toEqual([])
      const third = await h.turn()
      expect(third).toMatchObject({ homeScope: first.homeScope, processId: first.processId, cancelledNotice: false })
      const blocks = JSON.parse(h.prompts.at(-1)!) as { text: string; _meta?: Record<string, string> }[]
      expect(blocks.map((b) => b.text).join(' ')).toContain('上一轮已被用户停止')
      for (const message of [sibling, origin]) {
        expect(blocks.filter((b) => b.text.includes(message)).map((b) => b._meta?.['hachimi/context'])).toEqual(['background-origin'])
      }
      expect(blocks.filter((b) => b._meta?.['hachimi/context'] === 'background-identity' && b.text.includes('已被用户停止'))).toHaveLength(2)
    } else {
      expect(readRouterBinding(h.db, h.sessionId)).toBeUndefined()
      expect(h.seals).toEqual([undefined])
      await h.cache.prune()
      expect(h.db.prepare('SELECT purged_at_ms FROM session_bindings WHERE home_scope=?').get(first.homeScope)?.purged_at_ms)
        .toEqual(expect.any(Number))
      expect((await h.turn()).homeScope).not.toBe(first.homeScope)
    }
  } finally { await h.close() }
})

it.each([true, false])('commits stop_worker directly and settles resident delivery on drain (%s)', async (drained) => {
  const verifier = vi.fn<RouterIntentVerifier>(({ activeWorkers }) => ({ intent: 'stop', targetTurnId: activeWorkers[0]?.turnId }))
  const h = await fixture(undefined, undefined, undefined, { transportDrained: drained, verifier })
  try {
    admitWorkerFixture(h.db, h.sessionId, { localId: randomUUID(), text: randomUUID() }, {
      now: Date.now(), runEpoch: h.epoch, deterministic: true, desktop: false, maxPromptBytes: 1_000_000,
    })
    const worker = claimTask(h.db, h.sessionId, 'worker', h.epoch, Date.now())!
    const gate = h.blockPrompt(true)
    const turn = h.start('Please stop that job')
    await h.scheduler.waitFor(gate.started)
    expect(await h.call({ name: 'stop_worker', callId: randomUUID(), input: {
      expectedTurnId: worker.id, expectedGeneration: worker.generation,
    } })).toEqual({ turnId: worker.id, generation: worker.generation, status: 'cancelling' })
    expect(verifier).not.toHaveBeenCalled()
    expect(findTask(h.db, worker.id)?.executionStatus).toBe('cancelling')
    if (!drained) turn.stop()
    else gate.release()
    await h.scheduler.waitFor(turn.done)
    gate.release()
    expect(verifier).not.toHaveBeenCalled()
    expect(readRouterCheck(h.db, turn.task)).toBeUndefined()
    expect(findTask(h.db, turn.task.id)?.executionStatus).toBe('completed')
    expect(h.db.prepare('SELECT state FROM session_deliveries WHERE turn_id=?').get(turn.task.id)?.state)
      .toBe(drained ? 'committed' : 'unknown')
  } finally { await h.close() }
})

it('keeps a resumed Router when its original prompt acknowledges cancellation after two seconds', async () => {
  const received = Promise.withResolvers<void>()
  const acknowledge = Promise.withResolvers<void>()
  const h = await fixture(undefined, undefined, undefined, { cancelMs: undefined, beforeCancelReply() {
    received.resolve()
    return acknowledge.promise
  } })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const previous = await h.turn()
    const gate = h.blockPrompt()
    const turn = h.start()
    await h.scheduler.waitFor(gate.started)
    turn.stop()
    await h.scheduler.waitFor(received.promise)
    await vi.advanceTimersByTimeAsync(2000)
    acknowledge.resolve()
    await h.scheduler.waitFor(turn.done)
    gate.release()
    expect(findTask(h.db, turn.task.id)?.executionStatus).toBe('cancelled')
    expect(readRouterBinding(h.db, h.sessionId)?.cancelledNotice).toBe(true)
    expect((await h.turn()).processId).toBe(previous.processId)
    expect(h.seals).toEqual([])
  } finally { acknowledge.resolve(); vi.useRealTimers(); await h.close() }
})

it.each([true, false])('negotiates up to four cold sessions before sending any origin (model recovers=%s)', async (recover) => {
  const attempts: number[] = []
  const delays = [5, 10, 20]
  const h = await fixture(undefined, undefined, undefined, { modelRetryDelaysMs: delays, modelReported() {
    attempts.push(performance.now())
    return recover && attempts.length === 4
  } })
  try {
    const turn = h.start()
    await h.scheduler.waitFor(turn.done)
    expect(attempts).toHaveLength(4)
    delays.forEach((delay, i) => expect(attempts[i + 1]! - attempts[i]!).toBeGreaterThanOrEqual(delay - 1))
    expect(h.methods.filter((m) => m === 'session/prompt')).toHaveLength(recover ? 1 : 0)
    expect(findTask(h.db, turn.task.id)?.executionStatus).toBe(recover ? 'completed' : 'failed')
  } finally { await h.close() }
})

it('keeps an exhausted resume from starting a new router delivery', async () => {
  let reported = true
  const h = await fixture(60_000, 100, undefined, { modelRetryDelaysMs: [], modelReported: () => reported })
  try {
    await h.turn()
    await h.scheduler.waitFor(h.router.retire())
    const offset = h.methods.length
    reported = false
    const turn = h.start()
    await h.scheduler.waitFor(turn.done)
    expect(h.methods.slice(offset)).toEqual(['initialize', 'session/resume'])
    expect(findTask(h.db, turn.task.id)?.executionStatus).toBe('failed')
  } finally { await h.close() }
})

it('cancels during cold model backoff before another session opens', async () => {
  const first = Promise.withResolvers<void>()
  const h = await fixture(undefined, undefined, undefined, { modelRetryDelaysMs: [60_000], modelReported() {
    first.resolve()
    return false
  } })
  try {
    const turn = h.start()
    await h.scheduler.waitFor(first.promise)
    await h.scheduler.waitFor(h.step('unreported session closed'))
    turn.stop()
    await h.scheduler.waitFor(turn.done)
    expect(findTask(h.db, turn.task.id)?.executionStatus).toBe('cancelled')
    expect(h.methods.filter((m) => m === 'session/new')).toHaveLength(1)
    expect(h.methods).not.toContain('session/prompt')
  } finally { await h.close() }
})

it.each([true, false])('checks Worker headroom at idle expiry before compacting (headroom=%s)', async (headroom) => {
  const h = await fixture(1000)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const first = await h.turn()
    const worker = h.budget.reserveWorker()!
    h.sample.hostMemAvailable = headroom ? Infinity : 0
    await vi.advanceTimersByTimeAsync(1000)
    await h.scheduler.waitFor(h.router.retire())
    expect(h.prompts.filter((p) => p.includes('/compact'))).toHaveLength(Number(headroom))
    expect(h.seals).toEqual([first.sessionId])
    expect(readRouterBinding(h.db, h.sessionId)?.storageConfirmed).toBe(true)
    worker()
  } finally { vi.useRealTimers(); await h.close() }
})

it.each(['privacy', 'identity', 'policy'] as const)('invalidates a compacting process with the actual %s reason', async (loss) => {
  const h = await fixture(10)
  try {
    initializeMemory(h.db, { memory: randomUUID() }, Date.now())
    const first = await h.turn()
    const gate = h.blockPrompt()
    await h.scheduler.waitFor(gate.started)
    if (loss === 'privacy') forgetMemoryItem(h.db, String(h.db.prepare("SELECT id FROM memory_items WHERE status='active'").get()!.id), Date.now())
    if (loss === 'identity') h.identity.account = randomUUID()
    if (loss === 'policy') h.platform.available = () => false
    const prune = h.cache.prune()
    gate.release()
    await h.scheduler.waitFor(prune)
    await h.scheduler.waitFor(h.router.retire())
    expect(h.db.prepare('SELECT invalidation_reason FROM session_bindings WHERE home_scope=?').get(first.homeScope)?.invalidation_reason)
      .toBe('router_' + loss + '_changed')
    expect(h.seals).toEqual([undefined])
  } finally { await h.close() }
})

it('compacts 40k on eviction, joins shutdown and cancelled waiters, and resumes only after the physical receipt', async () => {
  const h = await fixture()
  try {
    const first = await h.turn()
    const gate = h.blockPrompt()
    expect(h.budget.evictResident('coord')).toBe(true)
    await h.scheduler.waitFor(gate.started)
    const cancelled = new AbortController()
    const waiting = h.router.holdResident(h.sessionId, cancelled.signal)
    cancelled.abort('user_cancel')
    await expect(waiting).rejects.toBe('user_cancel')
    const interrupted = new AbortController()
    const run = h.router.execute({ mode: 'zero_tool', usage: { role: 'micro', origin: 'router_intent' },
      signal: interrupted.signal, text() {}, blocks: [{ type: 'text', text: randomUUID() }] })
    interrupted.abort('user_cancel')
    await expect(run).resolves.toBe('cancelled')
    const stop = h.router.retire()
    expect(h.seals).toEqual([])
    expect(h.prompts.at(-1)).toContain('/compact')
    gate.release()
    await h.scheduler.waitFor(stop)
    expect(readRouterBinding(h.db, h.sessionId)).toMatchObject({ homeScope: first.homeScope, storageConfirmed: true })
    expect((await h.turn()).sessionId).toBe(first.sessionId)
    expect(h.methods.filter((m) => m === 'session/resume')).toHaveLength(1)
  } finally { await h.close() }
})

it('cold-seeds after an unsealed process exits between turns', async () => {
  const h = await fixture()
  try {
    const first = await h.turn()
    h.crash()
    await h.scheduler.waitIdle()
    expect(h.db.prepare('SELECT status,invalidation_reason FROM session_bindings WHERE home_scope=?').get(first.homeScope))
      .toEqual({ status: 'invalid', invalidation_reason: 'router_storage_unconfirmed' })
    expect((await h.turn()).sessionId).not.toBe(first.sessionId)
    expect(h.methods).not.toContain('session/resume')
  } finally { await h.close() }
})

it('discards the retained process if stop invalidates the completed router delivery before settlement', async () => {
  const h = await fixture()
  try {
    const barrier = h.pause('confirmed')
    const turn = h.start()
    await h.scheduler.waitFor(barrier.entered)
    const binding = readRouterBinding(h.db, h.sessionId)!
    expect(h.router.hasResident(binding.homeScope, binding.processId)).toBe(true)
    turn.stop()
    barrier.release()
    await h.scheduler.waitFor(turn.done)
    expect(readRouterBinding(h.db, h.sessionId)).toBeUndefined()
    expect(h.router.hasResident(binding.homeScope, binding.processId)).toBe(false)
  } finally { await h.close() }
})

it('fences process death in the confirmation to business-settlement gap', async () => {
  const h = await fixture()
  try {
    const barrier = h.pause('confirmed')
    const turn = h.start()
    await h.scheduler.waitFor(barrier.entered)
    const busy = readRouterBinding(h.db, h.sessionId)!
    expect(busy).toMatchObject({ status: 'busy', storageConfirmed: false })
    h.crash()
    await h.scheduler.waitIdle()
    expect(readRouterBinding(h.db, h.sessionId)?.status).toBe('draining')
    barrier.release()
    await h.scheduler.waitFor(turn.done)
    expect(h.db.prepare('SELECT status,invalidation_reason FROM session_bindings WHERE home_scope=?').get(busy.homeScope))
      .toEqual({ status: 'invalid', invalidation_reason: 'router_storage_unconfirmed' })
    expect(readRouterSession(h.db, h.sessionId).seq).toBe(0)
    expect((await h.turn()).homeScope).not.toBe(busy.homeScope)
    expect(h.methods).not.toContain('session/resume')
  } finally { await h.close() }
})

it('holds the idle timer while a prepared delivery waits to enter the executor', async () => {
  const h = await fixture(10)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await h.turn()
    const barrier = h.pause('prepared')
    const next = h.start()
    await h.scheduler.waitFor(barrier.entered)
    await vi.advanceTimersByTimeAsync(20)
    expect(h.prompts).toHaveLength(1)
    expect(h.seals).toEqual([])
    barrier.release()
    await h.scheduler.waitFor(next.done)
    expect(h.methods.filter((m) => m === 'session/prompt')).toHaveLength(2)
    expect(h.methods).not.toContain('session/resume')
  } finally { vi.useRealTimers(); await h.close() }
})

it('keeps each watcher subscribed until its own release', async () => {
  const h = await fixture()
  try {
    const scope = randomUUID()
    const a = vi.fn()
    const b = vi.fn()
    const removeA = h.cache.watchRouter(scope, a)
    const removeB = h.cache.watchRouter(scope, b)
    h.cache.ambientChanged()
    expect(a).toHaveBeenCalled()
    expect(b).toHaveBeenCalled()
    removeA()
    a.mockClear()
    b.mockClear()
    await h.cache.prune()
    expect(a).not.toHaveBeenCalled()
    expect(b).toHaveBeenCalledOnce()
    removeB()
    b.mockClear()
    await h.cache.prune()
    expect(b).not.toHaveBeenCalled()
  } finally { await h.close() }
})

it('grants the full foreground and business deadlines after 25 seconds of compact preparation', async () => {
  const h = await fixture(10)
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  const native = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const c = new AbortController()
    // eslint-disable-next-line hachimi/no-fixed-wait -- route native AbortSignal deadlines through Vitest's virtual clock.
    setTimeout(() => c.abort(new DOMException('Timeout', 'TimeoutError')), ms).unref()
    return c.signal
  })
  try {
    await h.turn()
    const compact = h.blockPrompt()
    await vi.advanceTimersByTimeAsync(10)
    await h.scheduler.waitFor(compact.started)
    const next = h.start()
    await vi.advanceTimersByTimeAsync(25_000)
    expect(readRouterBinding(h.db, h.sessionId)?.status).toBe('ready')
    compact.release()
    const response = h.blockPrompt()
    await h.scheduler.waitFor(response.started)
    await vi.advanceTimersByTimeAsync(32_000)
    expect(stalledTasks(h.db, h.sessionId, Date.now(), 0, 35_000)).toEqual([])
    response.release()
    await h.scheduler.waitFor(next.done)
    expect(findTask(h.db, next.task.id)?.executionStatus).toBe('completed')
  } finally { native.mockRestore(); vi.useRealTimers(); await h.close() }
})

it('joins a low-token stop and waits for physical seal before resume', async () => {
  const h = await fixture(60_000, 29999)
  try {
    const first = await h.turn()
    const stop = h.router.retire('evicted')
    const next = h.start()
    await h.scheduler.waitFor(Promise.all([stop, next.done]))
    expect(readRouterBinding(h.db, h.sessionId)?.sessionId).toBe(first.sessionId)
    expect(h.methods.filter((m) => m === 'session/resume')).toHaveLength(1)
    expect(h.prompts).toHaveLength(2)
    expect(h.seals).toEqual([first.sessionId])
  } finally { await h.close() }
})

it('keeps quota exhaustion distinct from late calls through drain and reattachment', async () => {
  const h = await fixture()
  let send!: (token: string, rpc: BrokerRpc) => Promise<unknown>
  const listener = vi.spyOn(broker, 'listenBroker').mockImplementation(async (_port, authenticate, dispatch, _connect, track) => {
    send = async (token, rpc) => {
      const grant = authenticate(token)
      if (!grant) throw new Error('unexpected revoked connection')
      const done = track?.(grant, () => {})
      try { return await dispatch(grant, rpc) }
      finally { done?.() }
    }
    return { url: 'http://127.0.0.1:18077/mcp', close: async () => {} }
  })
  try {
    const coord = await createRouterCoordServer()
    const disconnected = vi.fn()
    const conn = coord.openConnection(h.sessionId, disconnected)
    const token = conn.server.headers[0]!.value
    let id = 0
    const rpc = (method: string, params?: unknown, notify = false) =>
      send(token, { jsonrpc: '2.0', id: notify ? undefined : ++id, method, params })
    await rpc('initialize', { protocolVersion: '2025-11-25' })
    await rpc('notifications/initialized', {}, true)
    await rpc('tools/list')
    const call = () => rpc('tools/call', { name: 'list_workers', arguments: {} })
    const task = h.admit(100)
    const attach = () => conn.attachTurn(task, new AbortController().signal, () => true, () => [])
    const first = attach()
    for (let n = 1; n <= 48; n++) expect(await call()).not.toHaveProperty('isError')
    for (let n = 49; n <= 50; n++) expect(await call()).toEqual({ isError: true, content: [{ type: 'text',
      text: JSON.stringify({ error: 'router_request_limit', message: '本轮协调调用次数已达上限' }) }] })
    expect(conn.lateCalls).toBe(0)
    expect(await first.drain()).toBe(true)
    expect(await call()).toHaveProperty('isError', true)
    expect(conn.lateCalls).toBe(1)
    const next = attach()
    expect(await call()).not.toHaveProperty('isError')
    expect(await next.drain()).toBe(true)
    expect(conn.live).toBe(true)
    expect(disconnected).not.toHaveBeenCalled()
    await coord.close()
  } finally { listener.mockRestore(); await h.close() }
})

it('revokes an unsealed hot process if it dies after claim but before the next prompt', async () => {
  const h = await fixture()
  try {
    const prior = await h.turn()
    const barrier = h.pause('prepared')
    const next = h.start()
    await h.scheduler.waitFor(barrier.entered)
    h.crash()
    await h.scheduler.waitIdle()
    expect(readRouterBinding(h.db, h.sessionId)?.status).toBe('draining')
    barrier.release()
    await h.scheduler.waitFor(next.done)
    expect(h.db.prepare('SELECT status,invalidation_reason FROM session_bindings WHERE home_scope=?').get(prior.homeScope))
      .toEqual({ status: 'invalid', invalidation_reason: 'router_storage_unconfirmed' })
  } finally { await h.close() }
})

it('rejects an old storage receipt after the same physical process served a later delivery', async () => {
  const h = await fixture()
  try {
    const { task, done } = h.start()
    await h.scheduler.waitFor(done)
    const prior = readRouterBinding(h.db, h.sessionId)!
    const delivery = h.db.prepare('SELECT id,fence FROM session_deliveries WHERE turn_id=?').get(task.id)!
    await h.turn()
    const current = readRouterBinding(h.db, h.sessionId)!
    for (const saved of [true, false]) {
      routerStorageResult(h.db, { homeScope: prior.homeScope, fence: Number(delivery.fence), deliveryId: String(delivery.id), task },
        prior.processId!, prior.processGeneration!, saved)
      expect(readRouterBinding(h.db, h.sessionId)).toEqual(current)
    }
    expect(current.storageConfirmed).toBe(false)
  } finally { await h.close() }
})

it('discards a home with unknown compact outcome after the configured timeout', async () => {
  const h = await fixture(60_000, 40_000, 100)
  try {
    const prior = await h.turn()
    const compact = h.blockPrompt(true)
    const retire = h.router.retire('evicted')
    await h.scheduler.waitFor(compact.started)
    await h.scheduler.waitFor(retire)
    compact.release()
    expect(h.seals).toEqual([undefined])
    expect(h.db.prepare('SELECT status,invalidation_reason FROM session_bindings WHERE home_scope=?').get(prior.homeScope))
      .toEqual({ status: 'invalid', invalidation_reason: 'router_storage_unconfirmed' })
    expect((await h.turn()).homeScope).not.toBe(prior.homeScope)
    expect(h.methods).not.toContain('session/resume')
  } finally { await h.close() }
})

it.each(['self', 'external between self events', 'unseen external', 'self echo'] as const)('settles a Router memory round with %s', async mode => {
  const h = await fixture()
  try {
    const opts = () => ({ now: Date.now(), redact: (s: string) => s, snapshotRevision: memoryRevision(h.db) })
    const firstFact = (content: string) => commitMemoryEdits(h.db, [{ op: 'add', bucket: 'user', content }],
      { ...opts(), author: { kind: 'reviewer' } })
    firstFact(randomUUID())
    firstFact(randomUUID())
    const first = await h.turn()
    const gate = h.blockPrompt()
    const round = h.start()
    await h.scheduler.waitFor(gate.started)
    const call = (input: object, id = randomUUID()) => h.call({ name: 'memory', callId: id, input: { target: 'user', ...input } })
    if (mode === 'self echo') {
      expect(await call({ action: 'add', content: randomUUID() })).toMatchObject({ ok: true, handle: 'u3' })
      expect(await call({ action: 'remove', targetId: 'u1' })).toMatchObject({ ok: true })
    } else if (mode === 'unseen external') {
      firstFact(randomUUID())
      forgetMemoryItem(h.db, 'u3', Date.now())
      h.cache.contextChanged()
    } else {
      const add = { action: 'add', content: 'Bearer sensitive-fixture' }
      const id = randomUUID()
      expect(await call(add, id)).toMatchObject({ ok: true, handle: 'u3', budget: { limitBytes: 3584 } })
      expect(await call(add, id)).toMatchObject({ ok: true, handle: 'u3', duplicate: true })
      expect(await call({ action: 'replace', targets: ['u1', 'u3'], content: randomUUID() })).toMatchObject({ ok: true, handle: 'u4' })
      expect(await call({ action: 'remove', targetId: 'u1', privacy: true })).toMatchObject({ ok: true })
      expect(h.db.prepare("SELECT author_scope,author_turn_id,tool_call_id FROM memory_events WHERE op='forget'").get())
        .toMatchObject({ author_scope: first.homeScope, author_turn_id: round.task.id, tool_call_id: expect.any(String) })
      if (mode === 'external between self events') {
        forgetMemoryItem(h.db, 'u2', Date.now())
        firstFact(randomUUID())
        commitMemoryEdits(h.db, [{ op: 'forget', bucket: 'user', targets: ['u5'] }],
          { ...opts(), author: { kind: 'router', scope: first.homeScope, turnId: round.task.id, toolCallId: 'last' } })
        h.cache.contextChanged()
      }
    }
    gate.release()
    await h.scheduler.waitFor(round.done)
    const status = findTask(h.db, round.task.id)?.executionStatus
    const binding = h.db.prepare('SELECT status,invalidation_reason FROM session_bindings WHERE home_scope=?').get(first.homeScope)
    if (mode === 'external between self events') {
      expect(status).not.toBe('completed')
      expect(binding).toMatchObject({ status: 'invalid', invalidation_reason: 'router_privacy_changed' })
    } else {
      expect(status).toBe('completed')
      expect(h.db.prepare("SELECT text FROM messages WHERE turn_id=? AND role='assistant'").get(round.task.id)?.text).toBe('ok')
      if (mode === 'self echo') {
        const row = h.db.prepare('SELECT projection_json FROM router_sessions WHERE primary_session_id=?').get(round.task.sessionId)
        expect(JSON.parse(String(row?.projection_json)).memory).toEqual({ u2: 'u2', u3: 'u3' })
      }
      if (mode === 'self') {
        expect(binding).toEqual({ status: 'invalid', invalidation_reason: 'router_self_forget' })
        expect((await h.turn()).homeScope).not.toBe(first.homeScope)
      } else expect((await h.turn()).homeScope).toBe(first.homeScope)
    }
  } finally { await h.close() }
})

it('retries transient pre-prompt -32000 setup errors with continuation while enforcing NoResumeInvalid when unsealed', async () => {
  // 1. Cold session/new fails twice with -32000 before succeeding on the 3rd attempt (zero prompts sent before recovery)
  let newFailures = 2
  const cold = await fixture(undefined, undefined, undefined, {
    modelRetryDelaysMs: [5, 10],
    failSessionSetup: (method) => method === 'session/new' && newFailures-- > 0,
  })
  try {
    const turn = cold.start()
    await cold.scheduler.waitFor(turn.done)
    expect(findTask(cold.db, turn.task.id)?.executionStatus).toBe('completed')
    expect(cold.methods.filter((m) => m === 'session/new')).toHaveLength(3)
    expect(cold.methods.filter((m) => m === 'session/prompt')).toHaveLength(1)
  } finally { await cold.close() }

  // 2. Resumed session/resume failing with -32000 when seal returns false must fail router_storage_unconfirmed and NEVER re-resume
  let failResume = false
  let sealOk = true
  const resumed = await fixture(60_000, 100, 30_000, {
    modelRetryDelaysMs: [5, 10],
    failSessionSetup: (method) => method === 'session/resume' && failResume,
    sealResult: () => sealOk,
  })
  try {
    const first = await resumed.turn()
    await resumed.scheduler.waitFor(resumed.router.retire())
    expect(readRouterBinding(resumed.db, resumed.sessionId)?.storageConfirmed).toBe(true)
    failResume = true
    sealOk = false
    const second = resumed.start()
    await resumed.scheduler.waitFor(second.done)
    expect(resumed.methods.filter((m) => m === 'session/resume')).toHaveLength(1)
    expect(findTask(resumed.db, second.task.id)?.executionStatus).toBe('completed')
    expect(readRouterBinding(resumed.db, resumed.sessionId)?.homeScope).not.toBe(first.homeScope)
    expect(resumed.db.prepare('SELECT status FROM session_bindings WHERE home_scope=?').get(first.homeScope))
      .toEqual({ status: 'invalid' })
  } finally { await resumed.close() }
})

it('starts the execution deadline at beforePrompt so cold ACP setup does not consume prompt budget', async () => {
  const setupEntered = Promise.withResolvers<void>()
  const releaseSetup = Promise.withResolvers<void>()
  const h = await fixture(undefined, undefined, undefined, {
    preparationMs: 1_000,
    deadlineMs: 120,
    onSessionSetup: () => {
      setupEntered.resolve()
      return releaseSetup.promise
    },
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const turn = h.start()
    await h.scheduler.waitFor(setupEntered.promise)
    await vi.advanceTimersByTimeAsync(300)
    releaseSetup.resolve()
    await h.scheduler.waitFor(turn.done)
    expect(findTask(h.db, turn.task.id)?.executionStatus).toBe('completed')
    expect(h.methods.filter((m) => m === 'session/prompt')).toHaveLength(1)
  } finally {
    releaseSetup.resolve()
    vi.useRealTimers()
    await h.close()
  }
})
