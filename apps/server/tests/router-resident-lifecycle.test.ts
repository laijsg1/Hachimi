import { randomUUID } from 'node:crypto'
import fc from 'fast-check'
import { expect, it, vi } from 'vitest'
import { ModelTierChannel } from '../src/acp/model-tier-channel.ts'
import { initializeMemory } from '../src/db/memory-items.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import type { BrokerRpc } from '../src/services/broker-http.ts'
import * as broker from '../src/services/broker-http.ts'
import { createRouterCoordServer } from '../src/services/router-coord-server.ts'
import { findTask } from '../src/db/primary-tasks.ts'
import { readRouterBinding, readRouterSession, routerStorageResult } from '../src/db/router-sessions.ts'
import { stalledTasks } from '../src/db/steering.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createPrimaryRouter } from '../src/services/primary-router.ts'
import { createSteerCoordinator } from '../src/services/steer-coordinator.ts'
import { scheduledRouter } from './support/scheduled-router.ts'

async function fixture(idleMs = 60_000, tokens = 40_000, compactTimeoutMs = 30_000) {
  const scheduler = fc.sample(fc.scheduler(), { numRuns: 1, seed: 104 })[0]!
  const h = await scheduledRouter(scheduler, { idleMs, cancelMs: 25, tokens, compactTimeoutMs })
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
  const primary = createPrimaryRouter(h.db, (input) => channel.execute({ ...input, mode: 'coord', blocks: [...input.context!.blocks] }), {
    events, steering, coord: h.coord, publish() {}, settled() {}, timeline() {}, preparationMs: 35_000,
    workerEnabled: false, continueSession: dispatch,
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
  return { ...h, scheduler, turn, start, pause, close: async () => { permissions.close(); await h.close() } }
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
      expect((await h.turn()).homeScope).not.toBe(first.homeScope)
    }
  } finally { await h.close() }
})

it.each(['privacy', 'identity', 'policy'] as const)('invalidates a compacting process with the actual %s reason', async (loss) => {
  const h = await fixture(10)
  try {
    initializeMemory(h.db, { memory: randomUUID() }, Date.now())
    const first = await h.turn()
    const gate = h.blockPrompt()
    await h.scheduler.waitFor(gate.started)
    if (loss === 'privacy') h.db.exec("UPDATE memory_items SET status='forgotten',retired_revision=2")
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
