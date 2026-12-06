import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { launchAcpProcess } from '../src/acp/process-launcher.ts'
import { duplexPair } from 'node:stream'
import type { Socket } from 'node:net'
import { acceptRouterPreface, readRouterPreface, sendRouterPreface } from '../src/acp/router-cache-preface.ts'
import { expect, it, vi } from 'vitest'
import { createRouterSlots, retireRouterChild } from '../src/acp/router-vps-slots.ts'
import { openDatabase } from '../src/db/database.ts'
import { initializePrimary } from '../src/db/workbench-state.ts'
import { admitPrimaryMessage } from '../src/db/primary-admission.ts'
import { claimTask, findTask } from '../src/db/primary-tasks.ts'
import { createPrimaryRouter } from '../src/services/primary-router.ts'
import { createGatewayEvents } from '../src/services/gateway-events.ts'
import { createGatewayGates } from '../src/services/gateway-gates.ts'
import { createPermissionCoordinator } from '../src/services/permission-coordinator.ts'
import { createSteerCoordinator } from '../src/services/steer-coordinator.ts'
import { gatewaySessionCache } from '../src/services/gateway-session-cache.ts'

it('retires micro and preparing coord slots before admitting queued connections, including across a disconnected requester', async () => {
  const scope = randomUUID()
  const global = Promise.withResolvers<void>()
  const purge = vi.fn(async (id?: string) => { if (!id) await global.promise })
  const slots = createRouterSlots(2, purge)
  const signal = new AbortController().signal
  const micro = { retire: vi.fn() }
  const coord = { retire: vi.fn() }
  const releaseMicro = await slots.acquire(micro, signal)
  const finishHome = await slots.acquire(coord, signal, 'coord', scope)
  if (typeof releaseMicro !== 'function' || typeof finishHome !== 'function') throw new Error('slots not admitted')
  expect(await slots.acquire({ retire() {} }, signal, 'coord', scope)).toBe('busy')
  const scoped = slots.purge(scope)
  const purged = slots.purge()
  expect(slots.purge()).toBe(purged)
  expect(micro.retire).toHaveBeenCalledOnce()
  expect(coord.retire).toHaveBeenCalledOnce()
  const disconnected = new AbortController()
  const abandoned = slots.acquire({ retire() {} }, disconnected.signal)
  disconnected.abort()
  await expect(abandoned).rejects.toThrow()
  const newCoord = slots.acquire({ retire() {} }, signal, 'coord', scope)
  const pendingMicro = Array.from({ length: 12 }, () => slots.acquire({ retire() {} }, signal))
  releaseMicro()
  expect(purge).not.toHaveBeenCalled()
  finishHome()
  await scoped
  await vi.waitFor(() => expect(purge.mock.calls).toEqual([[scope], []]))
  expect([...slots.slots()]).toHaveLength(0)
  global.resolve()
  await purged
  expect(typeof await newCoord).toBe('function')
  expect((await Promise.all(pendingMicro)).filter((entry) => entry === 'purging')).toHaveLength(10)
}, 10_000)

it('shares purge flights, preserves a newer dirty generation and retries after 5, 15 and 60 seconds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'router-purge-flight-'))
  using db = openDatabase(':memory:')
  try {
    const cache = await gatewaySessionCache(db, dir, { path: ':memory:', token: '', launch: { cwd: dir, executable: process.execPath, args: [] } })
    const first = Promise.withResolvers<void>()
    const purge = vi.fn<() => Promise<void>>().mockReturnValueOnce(first.promise).mockRejectedValue(new Error('timeout'))
    const registration = cache.registerRouterPurge(purge)
    const waiting = cache.allowRouter('socket')
    const newer = cache.registerRouterPurge(purge)
    first.resolve()
    await Promise.all([registration, newer])
    expect(await waiting).toBe(false)
    expect(purge).toHaveBeenCalledTimes(1)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      const allowed = () => Promise.all(Array.from({ length: 8 }, () => cache.allowRouter('socket')))
      expect(await allowed()).toEqual(Array(8).fill(false))
      let now = 1000
      for (const delay of [5000, 15_000, 60_000]) {
        const before = purge.mock.calls.length
        now += delay
        clock.mockReturnValue(now - 1)
        await allowed()
        expect(purge.mock.calls.length).toBe(before)
        clock.mockReturnValue(now)
        if (delay === 60_000) purge.mockResolvedValue(undefined)
        expect((await allowed())[0]).toBe(delay === 60_000)
        expect(purge.mock.calls.length).toBe(before + 1)
      }
    } finally { clock.mockRestore() }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it('keeps the Router circuit available after consecutive purging responses', async () => {
  using db = openDatabase(':memory:')
  const sessionId = initializePrimary(db, 1)
  const epoch = randomUUID()
  const events = createGatewayEvents()
  const signal = new AbortController().signal
  const permissions = createPermissionCoordinator(db, epoch, events, createGatewayGates(), signal, 60_000, () => {})
  const steering = createSteerCoordinator({ db, sessionId, epoch, permissions, publish() {}, settled() {} })
  let calls = 0
  const router = createPrimaryRouter(db, async (round) => {
    if (++calls < 3) return 'router_vps_purging'
    round.text('available')
    return 'completed'
  }, { events, steering, workerEnabled: false, publish() {}, timeline() {}, settled() {} })
  try {
    for (let i = 0; i < 3; i++) {
      admitPrimaryMessage(db, sessionId, { localId: randomUUID(), text: randomUUID() }, {
        runEpoch: epoch, now: 100, deterministic: false, desktop: false, maxPromptBytes: 50_000,
      })
      const task = claimTask(db, sessionId, 'router', epoch, 2000)!
      await router.execute(task, signal)
      expect(findTask(db, task.id)).toMatchObject(i < 2 ? { reason: 'Router 暂不可用，请重试。' } : { executionStatus: 'completed' })
    }
    expect(calls).toBe(3)
  } finally { permissions.close() }
})

it('returns purging after the admission deadline while the background purge continues', async () => {
  const gate = Promise.withResolvers<void>()
  const slots = createRouterSlots(1, () => gate.promise)
  const clearing = slots.purge()
  const signal = new AbortController().signal
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    expect(ms).toBe(12_000)
    const controller = new AbortController()
    queueMicrotask(() => controller.abort(new DOMException('Timeout', 'TimeoutError')))
    return controller.signal
  })
  try {
    expect(await slots.acquire({ retire() {} }, signal, 'coord')).toBe('purging')
    expect(timeout).toHaveBeenCalledWith(12_000)
    expect([...slots.slots()]).toEqual([])
  } finally {
    timeout.mockRestore()
    gate.resolve()
    await clearing
  }
  expect(await slots.acquire({ retire() {} }, signal, 'coord')).toBeTypeOf('function')
}, 17_000)

it.each(['accepted', 'busy', 'purging'] as const)('carries the %s admission decision on the preface wire', async (decision) => {
  const [client, supervisor] = duplexPair() as [Socket, Socket]
  const signal = AbortSignal.timeout(1000)
  try {
    const exchange = sendRouterPreface(client, { version: 1, mode: 'zero_tool' }, signal)
    expect(await readRouterPreface(supervisor, signal)).toMatchObject({ mode: 'zero_tool' })
    await acceptRouterPreface(supervisor, decision)
    if (decision === 'accepted') await expect(exchange).resolves.toBeUndefined()
    else await expect(exchange).rejects.toThrow('router_vps_' + decision)
  } finally { client.destroy(); supervisor.destroy() }
})

it('retires a live micro process in under ten seconds and admits coord alongside further micro decisions', async () => {
  const slots = createRouterSlots(2, async () => {})
  const signal = new AbortController().signal
  const child = launchAcpProcess({ executable: process.execPath, cwd: tmpdir(),
    args: ['-e', "process.stdin.resume(); process.stdout.write('ready')"] }, true)
  try {
    const release = await slots.acquire({ retire: () => retireRouterChild(child) }, signal)
    if (typeof release !== 'function') throw new Error('micro not admitted')
    await once(child.stdout, 'data')
    const stopped = child.closed.then((exit) => { release(); return exit })
    const purged = slots.purge()
    const coord = slots.acquire({ retire() {} }, signal, 'coord')
    const traffic = Promise.all(Array.from({ length: 24 }, async () => {
      const done = await slots.acquire({ retire() {} }, signal)
      if (typeof done === 'function') done()
    }))
    await purged
    expect((await stopped).signal).toBe('SIGTERM')
    expect(await coord).toBeTypeOf('function')
    await traffic
  } finally { await child.stop() }
}, 10_000)
