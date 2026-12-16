import { expect, it, vi } from 'vitest'
import { gatewayOptions } from '../src/services/gateway.ts'
import { createDesktopControlClient, DesktopControlHttpError, type DesktopControlEvent, type DesktopControlStatus } from '../src/services/desktop-control-client.ts'
import { createDesktopLease, desktopTarget, type DesktopInputGate } from '../src/services/desktop-lease.ts'

it('keeps the capability disabled until the environment enables it', () => {
  expect(gatewayOptions({}).desktop).toBeUndefined()
  expect(gatewayOptions({ HACHIMI_DESKTOP_ENABLED: 'false' }).desktop).toBeUndefined()
  expect(gatewayOptions({ HACHIMI_DESKTOP_ENABLED: 'true' }).desktop).toEqual({ host: '127.0.0.1', port: 5901 })
  expect(() => gatewayOptions({ HACHIMI_DESKTOP_ENABLED: 'true', HACHIMI_VNC_TARGET: 'localhost:5901' })).toThrow()
  expect(gatewayOptions({ HACHIMI_LOCAL_MODE: '1', HACHIMI_DESKTOP_ENABLED: 'false' })).toMatchObject({ desktop: undefined, localDesktop: false })
  expect(gatewayOptions({ HACHIMI_LOCAL_MODE: '1', HACHIMI_DESKTOP_ENABLED: 'true' })).toMatchObject({ desktop: undefined, localDesktop: true })
  expect(gatewayOptions({ HACHIMI_LOCAL_MODE: '1', HACHIMI_DESKTOP_ENABLED: 'true', HACHIMI_VNC_TARGET: '127.0.0.1:5901' })).toMatchObject({
    desktop: { host: '127.0.0.1', port: 5901 },
  })
})

it('accepts only numeric IPv4 loopback and a valid port', () => {
  expect(desktopTarget('127.0.0.1:5901')).toEqual({ host: '127.0.0.1', port: 5901 })
  for (const value of ['127.0.0.2:5901', '[::1]:5901', 'localhost:5901', '127.0.0.1:0', '127.0.0.1:65536', '127.0.0.1:5901/path']) {
    expect(() => desktopTarget(value)).toThrow()
  }
})

it('exchanges one ticket exactly once and invalidates outstanding tickets on release', () => {
  let now = 1
  const lease = createDesktopLease(desktopTarget('127.0.0.1:5901'), () => now)
  const view = lease.issue('a', 'view')
  expect(view?.expiresAtMs).toBe(60001)
  expect(lease.consume(view?.ticket ?? '')?.mode).toBe('view')
  expect(lease.consume(view?.ticket ?? '')).toBeUndefined()
  const expired = lease.issue('a', 'view')
  now = 60001
  expect(lease.consume(expired?.ticket ?? '')).toBeUndefined()
  const first = lease.issue('a', 'takeover')
  const second = lease.issue('a', 'takeover')
  const grant = lease.consume(first?.ticket ?? '')
  const disconnect = vi.fn()
  expect(grant?.mode === 'takeover' && grant.connect(disconnect)).toBeTypeOf('function')
  expect(lease.release('b')).toBe(false)
  expect(lease.release('a')).toBe(true)
  expect(disconnect).toHaveBeenCalledOnce()
  expect(lease.consume(second?.ticket ?? '')).toBeUndefined()
  expect(lease.issue('b', 'takeover')).toBeDefined()
  lease.release('b')
})

it('holds control after a disconnect, reclaims it after 60 seconds, and serializes with Agent work', async () => {
  let now = 100
  const lease = createDesktopLease(desktopTarget('127.0.0.1:5901'), () => now)
  const first = lease.issue('a', 'takeover')
  const grant = lease.consume(first?.ticket ?? '')
  if (grant?.mode !== 'takeover') throw new Error('未获得租约')
  const detach = grant.connect(() => undefined)
  now += 120_000
  expect(lease.issue('b', 'takeover')).toBeUndefined()
  detach?.()
  const work = Promise.withResolvers<void>()
  const run = vi.fn(() => work.promise)
  const agent = lease.runAgent(new AbortController().signal, run)
  expect(run).not.toHaveBeenCalled()
  expect(lease.issue('b', 'takeover')).toBeUndefined()
  now += 60_000
  expect(lease.consume('unknown')).toBeUndefined()
  await Promise.resolve()
  expect(run).toHaveBeenCalledOnce()
  expect(lease.issue('b', 'takeover')).toBeUndefined()
  work.resolve()
  await agent
  expect(lease.issue('b', 'takeover')).toBeDefined()
  lease.release('b')
})

it('distinguishes manual and agent contention and ignores a stale release', () => {
  const lease = createDesktopLease(desktopTarget('127.0.0.1:5901'))
  expect(lease.issue('human', 'takeover')).toBeDefined()
  expect(lease.acquireAgent('first').status).toBe('manual')
  expect(lease.release('human')).toBe(true)
  const first = lease.acquireAgent('first')
  if (first.status !== 'acquired') throw new Error('未获得租约')
  expect(lease.acquireAgent('second').status).toBe('busy')
  expect(lease.issue('human', 'takeover')).toBeUndefined()
  first.release()
  const second = lease.acquireAgent('second')
  if (second.status !== 'acquired') throw new Error('未获得租约')
  first.release()
  expect(lease.issue('human', 'takeover')).toBeUndefined()
  second.release()
  expect(lease.issue('human', 'takeover')).toBeDefined()
  lease.release('human')
})

it('validates the verified desktop bridge independently of view-only desktop access', () => {
  const desktop = { HACHIMI_DESKTOP_ENABLED: 'true' }
  const verified = { ...desktop, HACHIMI_WORKBENCH_DESKTOP_VERIFIED: 'true' }
  expect(gatewayOptions(desktop)).toMatchObject({ desktopVerified: false, desktopMcpUrl: undefined })
  expect(gatewayOptions(verified)).toMatchObject({ desktopVerified: true, desktopMcpUrl: 'http://127.0.0.1:9223/mcp' })
  expect(gatewayOptions({ ...verified, HACHIMI_WORKBENCH_DESKTOP_EXECUTOR_SOCKET: 'desktop.sock' }).desktopWorkerSocket)
    .toBe('desktop.sock')
  expect(() => gatewayOptions({ ...verified, HACHIMI_DESKTOP_MCP_URL: 'http://localhost:9223/mcp' })).toThrow()
})

const identity = { deviceId: 'device', principalId: 'principal' }
const address = desktopTarget('127.0.0.1:5901')

async function scopedLease(options: Parameters<typeof createDesktopLease>[1] = {}) {
  const control = createDesktopControlClient('http://127.0.0.1:9223/mcp')
  const main = { scopeId: 'main', label: 'main', kind: 'main' as const, ownerId: 'main', incarnation: 0,
    tabCount: 1, activeUrl: '', activeTitle: '', needsAttention: false, windowAlive: true, lastActiveAtMs: 1 }
  const status: DesktopControlStatus = { controllerEpoch: 9, controlSeq: 0, browserEpoch: 7, cdpConnected: true,
    cdpState: 'connected', daemonFence: 'open', daemonFenceOwner: 0, takeoverGen: 0, focusedScopeId: 'main',
    views: [main, { ...main, kind: 'worker', scopeId: 'target', ownerId: 'worker', incarnation: 5 }] }
  vi.spyOn(control, 'reconcile').mockResolvedValue(status)
  vi.spyOn(control, 'getStatus').mockResolvedValue(status)
  vi.spyOn(control, 'getViews').mockResolvedValue(status)
  const result = (p: Parameters<typeof control.focus>[0]) => ({
    ok: true as const, browserEpoch: p.browserEpoch, controlSeq: p.controlSeq, focusedScopeId: p.targetScopeId, activeXid: 15,
  })
  vi.spyOn(control, 'fence').mockImplementation(async p => ({ ...result(p), takeoverGen: 1 }))
  const focus = vi.spyOn(control, 'focus').mockImplementation(async p => result(p))
  const viewFocus = vi.spyOn(control, 'viewFocus').mockImplementation(async p => {
    status.focusedScopeId = p.targetScopeId
    return { ok: true as const, browserEpoch: p.browserEpoch, controlSeq: p.controlSeq, focusedScopeId: p.targetScopeId, activeXid: 15 }
  })
  const unfence = vi.spyOn(control, 'unfence').mockImplementation(async p => ({ ...p, ok: true, lifted: true }))
  let emit!: (event: DesktopControlEvent) => void
  vi.spyOn(control, 'subscribeEvents').mockImplementation((_signal, listener) => { emit = listener; return () => {} })
  const lease = createDesktopLease(address, { control, controllerEpoch: 9, ...options })
  await lease.startDaemonSync(new AbortController().signal)
  async function reserve() {
    const ticket = await lease.issueV2({ ...identity, mode: 'takeover' })
    expect(ticket).toBeDefined()
    const grant = lease.consume(ticket!.ticket)
    if (grant?.mode !== 'takeover') throw new Error('takeover expected')
    expect(lease.consume(ticket!.ticket)).toBeUndefined()
    return grant
  }
  return { reserve, lease, control, status, focus, viewFocus, unfence, reconcile: vi.spyOn(control, 'reconcile'), emit, result }
}

function socketGate() {
  const opened = Promise.withResolvers<void>()
  let open = false
  return { isOpen: () => open, open: vi.fn(() => { open = true; opened.resolve() }), close: vi.fn(() => { open = false }),
    opened: opened.promise, releaseHeldInputs: vi.fn(), latestCutover: vi.fn(() => 0),
    awaitCutoverMarker: vi.fn<DesktopInputGate['awaitCutoverMarker']>(async () => true),
    drainServerFence: vi.fn<DesktopInputGate['drainServerFence']>().mockResolvedValue('ok') }
}

it('immediately releases a takeover aborted while its fence response was in flight', async () => {
  const { lease, control, unfence } = await scopedLease()
  const abort = new AbortController()
  const fence = vi.mocked(control.fence)
  const original = fence.getMockImplementation()!
  fence.mockImplementationOnce(async (...args) => {
    const reply = await original(...args)
    abort.abort()
    return reply
  })
  try {
    expect(await lease.issueV2({ ...identity, mode: 'takeover', signal: abort.signal })).toBeUndefined()
    expect(lease.getActiveLease()).toBeNull()
    expect(unfence).toHaveBeenCalled()
  } finally { lease.close() }
})

it('admits concurrent Workers and blocks new admissions throughout human takeover', async () => {
  const lease = createDesktopLease(address, { multiWorker: true })
  const workers = [lease.acquireAgent('one'), lease.acquireAgent('two')]
  expect(workers.map(w => w.status)).toEqual(['acquired', 'acquired'])
  const ticket = await lease.issueV2({ ...identity, mode: 'takeover' })
  expect(ticket).toBeDefined()
  expect(lease.acquireAgent('three').status).toBe('manual')
  expect(lease.release(identity.deviceId, identity.principalId)).toBe(false)
  for (const worker of workers) if (worker.status === 'acquired') worker.release()
  lease.close()
})

it.each(['ok', 'unsupported', 'failed'] as const)('orders marker, %s Fence, daemon focus and gate opening', async fence => {
  const f = await scopedLease()
  const grant = await f.reserve()
  const gate = socketGate()
  grant.attach(vi.fn(), { gate })
  await gate.opened
  const marker = Promise.withResolvers<boolean>()
  gate.awaitCutoverMarker.mockReturnValue(marker.promise)
  gate.drainServerFence.mockResolvedValue(fence)
  const switchWindow = f.lease.focusV2({ ...identity, leaseId: grant.leaseId, targetScopeId: 'target', cutoverSeq: 4 })
  expect(gate.isOpen()).toBe(false)
  expect(gate.drainServerFence).not.toHaveBeenCalled()
  marker.resolve(true)
  expect((await switchWindow).ok).toBe(fence !== 'failed')
  expect(gate.isOpen()).toBe(fence !== 'failed')
  // InputGateSafety: open input belongs to the connected lease whose physical focus was acknowledged.
  if (gate.isOpen()) {
    expect(await f.lease.getViews()).toMatchObject({ state: 'connected', leaseId: grant.leaseId, focusedScopeId: 'target' })
    expect(f.focus.mock.lastCall?.[0].leaseId).toBe(grant.leaseId)
  }
  expect(f.focus).toHaveBeenCalledTimes(fence === 'failed' ? 1 : 2)
  if (fence !== 'failed') expect(f.focus.mock.lastCall?.[0]).toMatchObject({ expectedOwnerId: 'worker', expectedIncarnation: 5 })
  expect(f.lease.manualControl()).toBe(fence !== 'failed')
  expect(f.lease.release(identity.deviceId, identity.principalId, grant.leaseId)).toBe(true)
  expect(gate.isOpen()).toBe(false)
  expect(f.unfence).toHaveBeenCalledOnce()
  f.lease.close()
})

it('releases a WS-first cutover to a closed target and retries the exact unfence command', async () => {
  const f = await scopedLease()
  const grant = await f.reserve()
  const gate = socketGate()
  grant.attach(vi.fn(), { gate })
  await gate.opened
  gate.close()
  gate.latestCutover.mockReturnValue(4)
  f.unfence.mockRejectedValueOnce(new Error('lost response'))
  await expect(f.lease.focusV2({ ...identity, leaseId: grant.leaseId, targetScopeId: 'closed', cutoverSeq: 4 }))
    .resolves.toMatchObject({ ok: false, error: 'desktop_target_changed' })
  expect(f.lease.manualControl()).toBe(false)
  await expect.poll(() => f.unfence.mock.calls.length).toBe(2)
  expect(f.unfence.mock.calls[1]).toEqual(f.unfence.mock.calls[0])
  expect(gate.isOpen()).toBe(false)
  f.lease.close()
})

it('retires an outstanding switch and waits for a newer physical focus before reopening socket 2', async () => {
  const f = await scopedLease()
  const first = await f.reserve()
  const g1 = socketGate()
  const detach = first.attach(vi.fn(), { gate: g1 })
  await g1.opened
  const focusStarted = Promise.withResolvers<void>()
  const oldFocus = Promise.withResolvers<void>()
  f.focus.mockImplementationOnce(async p => { focusStarted.resolve(); await oldFocus.promise; return f.result(p) })
  const switching = f.lease.focusV2({ ...identity, leaseId: first.leaseId, targetScopeId: 'target', cutoverSeq: 1 })
  await focusStarted.promise
  detach?.()
  const second = await f.reserve()
  const barrier = Promise.withResolvers<void>()
  f.focus.mockImplementationOnce(async p => { await barrier.promise; return f.result(p) })
  const g2 = socketGate()
  second.attach(vi.fn(), { gate: g2 })
  expect(second.leaseId).toBe(first.leaseId)
  expect(f.focus.mock.calls.map(([p]) => [p.targetScopeId, p.controlSeq])).toEqual([['main', 2], ['target', 3], ['main', 4]])
  oldFocus.resolve()
  expect((await switching).ok).toBe(false)
  expect(g1.isOpen()).toBe(false)
  expect(g2.isOpen()).toBe(false)
  barrier.resolve()
  await g2.opened
  expect((await f.lease.getViews()).focusedScopeId).toBe('main')
  f.lease.close()
})

it('ignores stale grace timers, socket detach and earlier lease releases', async () => {
  vi.useFakeTimers()
  try {
    const f = await scopedLease()
    const timers = vi.spyOn(globalThis, 'setTimeout')
    const g1 = socketGate()
    const first = await f.reserve()
    const detach1 = first.attach(vi.fn(), { gate: g1 })
    await g1.opened
    detach1?.()
    const stale = timers.mock.lastCall![0]
    const second = await f.reserve()
    const g2 = socketGate()
    const detach2 = second.attach(vi.fn(), { gate: g2 })
    await g2.opened
    vi.setSystemTime(Date.now() + 65_000)
    stale()
    detach1?.()
    expect(g2.isOpen()).toBe(true)
    detach2?.()
    vi.setSystemTime(Date.now() + 65_000)
    stale()
    expect((await f.lease.getViews()).state).toBe('grace')
    vi.advanceTimersByTime(60_000)
    const next = await f.reserve()
    f.lease.release(identity.deviceId, identity.principalId, first.leaseId)
    expect((await f.lease.getViews()).leaseId).toBe(next.leaseId)
    f.lease.close()
    timers.mockRestore()
  } finally { vi.useRealTimers() }
})

it('closes an attachment revoked after ticket burn, and closes live input synchronously on CDP loss', async () => {
  const f = await scopedLease()
  const grant = await f.reserve()
  f.lease.revoke(identity.principalId)
  const rejected = socketGate()
  const disconnect = vi.fn()
  expect(grant.attach(disconnect, { gate: rejected })).toBeUndefined()
  expect(disconnect).toHaveBeenCalledOnce()
  expect(rejected.open).not.toHaveBeenCalled()
  const activeGate = socketGate()
  const next = await f.reserve()
  next.attach(vi.fn(), { gate: activeGate })
  await activeGate.opened
  f.emit({ type: 'cdp_disconnected', browserEpoch: 7 })
  expect(activeGate.isOpen()).toBe(false)
  expect((await f.lease.getViews()).state).toBe('none')
  f.lease.close()
})

it('awaits an arriving WS cutover marker on HTTP-first focus to a closed target and stops unfence retry on 409', async () => {
  const f = await scopedLease()
  const grant = await f.reserve()
  const gate = socketGate()
  grant.attach(vi.fn(), { gate })
  await gate.opened
  let cutoverSeq = 0
  gate.latestCutover.mockImplementation(() => cutoverSeq)
  gate.awaitCutoverMarker.mockImplementationOnce(async (seq) => {
    cutoverSeq = seq
    gate.close()
    return true
  })
  f.reconcile.mockClear()
  f.unfence.mockRejectedValueOnce(new DesktopControlHttpError(409, 'stale_control_seq'))
  await expect(f.lease.focusV2({ ...identity, leaseId: grant.leaseId, targetScopeId: 'closed', cutoverSeq: 4 }))
    .resolves.toMatchObject({ ok: false, error: 'desktop_target_changed' })
  expect(f.lease.manualControl()).toBe(false)
  await expect.poll(() => f.reconcile.mock.calls.length).toBe(1)
  expect(f.unfence).toHaveBeenCalledTimes(1)
  f.lease.close()
})

it('preserves window on orderly release/releaseAndRun (restoreMain: false), restores main on disconnect/revocation/grace, and tracks verified focusedScopeId', async () => {
  const f = await scopedLease()
  try {
    // Daemon reports verified focusedScopeId = 'target' when idle -> getViews exposes 'target' instead of hardcoding 'main'.
    f.status.focusedScopeId = 'target'
    expect(await f.lease.getViews()).toMatchObject({ focusedScopeId: 'target', leaseId: null, state: 'none' })

    // 1. Orderly releaseV2 -> restoreMain: false
    const g1 = await f.reserve()
    const gate1 = socketGate()
    g1.attach(vi.fn(), { gate: gate1 })
    await gate1.opened
    const rel1 = await f.lease.releaseV2(identity.deviceId, identity.principalId, g1.leaseId)
    expect(rel1).toMatchObject({ ok: true, released: true })
    expect(f.unfence).toHaveBeenLastCalledWith(expect.objectContaining({ leaseId: g1.leaseId, restoreMain: false }))

    // 2. Orderly releaseAndRun (awaitUnfence: true) -> restoreMain: false
    const g2 = await f.reserve()
    const gate2 = socketGate()
    g2.attach(vi.fn(), { gate: gate2 })
    await gate2.opened
    const rel2 = await f.lease.releaseAndRun(identity.deviceId, identity.principalId, g2.leaseId, { awaitUnfence: true }, async r => r)
    expect(rel2).toMatchObject({ ok: true, released: true, unfenced: true })
    expect(f.unfence).toHaveBeenLastCalledWith(expect.objectContaining({ leaseId: g2.leaseId, restoreMain: false }), undefined)

    // 3. Auth revocation -> restoreMain: true
    const g3 = await f.reserve()
    f.lease.revoke(identity.principalId)
    expect(f.unfence).toHaveBeenLastCalledWith(expect.objectContaining({ leaseId: g3.leaseId, restoreMain: true }))

    // 4. Stream lost disconnect -> restoreMain: true
    const g4 = await f.reserve()
    f.emit({ type: 'stream_lost' })
    expect(f.unfence).toHaveBeenLastCalledWith(expect.objectContaining({ leaseId: g4.leaseId, restoreMain: true }))
  } finally {
    f.lease.close()
  }
})

it('serializes read-only viewFocus with takeover & pendingUnfence without creating a takeover lease or advancing controlSeq on conflict', async () => {
  const f = await scopedLease()
  try {
    // 1. Idle viewFocus succeeds, updates focusedScopeId + revision, and does NOT create a takeover lease.
    const beforeRev = f.lease.getRevision()
    const viewRes = await f.lease.viewFocus({ targetScopeId: 'target', expectedOwnerId: 'worker', expectedIncarnation: 5 })
    expect(viewRes).toEqual({ ok: true, scopeId: 'target', revision: beforeRev + 1 })
    expect(f.lease.getActiveLease()).toBeNull()
    expect(f.viewFocus).toHaveBeenCalledWith(expect.objectContaining({ targetScopeId: 'target', controlSeq: 1 }), undefined)
    expect(await f.lease.getViews()).toMatchObject({ focusedScopeId: 'target', leaseId: null, state: 'none' })

    // 2. Concurrent viewFocus vs takeover: takeover runs first in handoff queue -> viewFocus gets 409 without touching controlSeq.
    const fenceGate = Promise.withResolvers<void>()
    const fenceStarted = Promise.withResolvers<void>()
    const origFence = f.control.fence
    vi.mocked(origFence).mockImplementationOnce(async (p) => {
      fenceStarted.resolve()
      await fenceGate.promise
      return { ok: true as const, browserEpoch: p.browserEpoch, controlSeq: p.controlSeq, focusedScopeId: p.targetScopeId, activeXid: 15, takeoverGen: 1 }
    })
    const takeoverPromise = f.lease.issueV2({ ...identity, mode: 'takeover', scopeId: 'main' })
    await fenceStarted.promise
    const viewCallsBefore = f.viewFocus.mock.calls.length
    const concurrentView = f.lease.viewFocus({ targetScopeId: 'target' })
    fenceGate.resolve()
    const [ticket, concurrentViewRes] = await Promise.all([takeoverPromise, concurrentView])
    if (!ticket || !('leaseId' in ticket) || typeof ticket.leaseId !== 'number') throw new Error('expected v2 takeover ticket')
    expect(concurrentViewRes).toEqual({ ok: false, status: 409, error: 'desktop_takeover_active' })
    expect(f.viewFocus).toHaveBeenCalledTimes(viewCallsBefore)
    expect(f.lease.getActiveLease()?.targetScopeId).toBe('main')

    // 3. viewFocus during pendingUnfence returns 409 and preserves pendingUnfence retry controlSeq!
    const unfenceGate = Promise.withResolvers<void>()
    f.unfence
      .mockRejectedValueOnce(new Error('transient'))
      .mockImplementationOnce(async (p) => {
        await unfenceGate.promise
        return { ...p, ok: true, lifted: true }
      })
    await f.lease.releaseV2(identity.deviceId, identity.principalId, ticket.leaseId)
    const firstUnfenceCall = f.unfence.mock.calls.at(-1)![0]
    const blockedView = await f.lease.viewFocus({ targetScopeId: 'target' })
    expect(blockedView).toEqual({ ok: false, status: 409, error: 'desktop_takeover_active' })
    expect(f.viewFocus).toHaveBeenCalledTimes(viewCallsBefore)
    unfenceGate.resolve()
    await expect.poll(() => f.unfence.mock.calls.length).toBeGreaterThanOrEqual(2)
    const retryUnfenceCall = f.unfence.mock.calls.at(-1)![0]
    expect(retryUnfenceCall.controlSeq).toBe(firstUnfenceCall.controlSeq)

    // 4. Stale expectedIncarnation error from daemon maps to 409.
    f.viewFocus.mockRejectedValueOnce(new DesktopControlHttpError(409, 'target_incarnation_mismatch'))
    await expect(f.lease.viewFocus({ targetScopeId: 'target', expectedIncarnation: 4 })).resolves.toEqual({
      ok: false,
      status: 409,
      error: 'target_incarnation_mismatch',
    })
  } finally {
    f.lease.close()
  }
})

it('handles disconnect -> grace -> competing takeover conflict -> explicit grace release -> immediate second-device takeover & worker progress + stale release / reconnect safety', async () => {
  const f = await scopedLease()
  try {
    const devA = { deviceId: 'dev-a', principalId: 'principal-a' }
    const devB = { deviceId: 'dev-b', principalId: 'principal-b' }

    // 1. Device A acquires takeover, attaches, then disconnects -> enters grace
    const ticketA = await f.lease.issueV2({ ...devA, mode: 'takeover', scopeId: 'main' })
    if (!ticketA || !('leaseId' in ticketA) || typeof ticketA.leaseId !== 'number') throw new Error('expected lease A')
    const grantA = f.lease.consume(ticketA.ticket)
    if (grantA?.mode !== 'takeover') throw new Error('expected takeover grant A')
    const detachA = grantA.connect(vi.fn())
    expect(await f.lease.getViews()).toMatchObject({ leaseId: ticketA.leaseId, state: 'connected', controlledByDeviceId: devA.deviceId })

    detachA?.()
    expect(await f.lease.getViews()).toMatchObject({ leaseId: ticketA.leaseId, state: 'grace', controlledByDeviceId: devA.deviceId })

    // 2. Competing Device B takeover is rejected during grace
    expect(await f.lease.issueV2({ ...devB, mode: 'takeover', scopeId: 'main' })).toBeUndefined()

    // 3. Worker waiting on runAgent is still blocked during grace, then resumes immediately after explicit release from grace
    const agentDone = Promise.withResolvers<void>()
    const agentRun = vi.fn(() => agentDone.promise)
    const agentPromise = f.lease.runAgent(new AbortController().signal, agentRun)
    await Promise.resolve()
    expect(agentRun).not.toHaveBeenCalled()

    const releaseRes = await f.lease.releaseV2(devA.deviceId, devA.principalId, ticketA.leaseId, { awaitUnfence: true })
    expect(releaseRes).toMatchObject({ ok: true, released: true, unfenced: true })
    expect(await f.lease.getViews()).toMatchObject({ leaseId: null, state: 'none' })
    await vi.waitFor(() => expect(agentRun).toHaveBeenCalledOnce())
    agentDone.resolve()
    await agentPromise

    // 4. Device B immediately acquires takeover with a higher leaseId; stale release from Device A is ignored
    const ticketB = await f.lease.issueV2({ ...devB, mode: 'takeover', scopeId: 'main' })
    if (!ticketB || !('leaseId' in ticketB) || typeof ticketB.leaseId !== 'number') throw new Error('expected lease B')
    expect(ticketB.leaseId).toBeGreaterThan(ticketA.leaseId)
    const grantB = f.lease.consume(ticketB.ticket)
    if (grantB?.mode !== 'takeover') throw new Error('expected takeover grant B')
    const disconnectB = vi.fn()
    const detachB1 = grantB.connect(disconnectB)

    const staleRel = await f.lease.releaseV2(devA.deviceId, devA.principalId, ticketA.leaseId)
    expect(staleRel.ok).toBe(false)
    expect(disconnectB).not.toHaveBeenCalled()
    expect(await f.lease.getViews()).toMatchObject({ leaseId: ticketB.leaseId, state: 'connected' })

    // 5. Same-device disconnect -> grace -> reconnect preserves replacement socket when stale detach runs again
    detachB1?.()
    expect(await f.lease.getViews()).toMatchObject({ leaseId: ticketB.leaseId, state: 'grace' })
    const reconnectTicket = await f.lease.issueV2({ ...devB, mode: 'takeover', scopeId: 'main' })
    if (!reconnectTicket || !('leaseId' in reconnectTicket) || reconnectTicket.leaseId !== ticketB.leaseId) {
      throw new Error('expected same-lease reconnect ticket from grace')
    }
    const reconnectGrant = f.lease.consume(reconnectTicket.ticket)
    if (reconnectGrant?.mode !== 'takeover') throw new Error('expected reconnect grant')
    const disconnectB2 = vi.fn()
    reconnectGrant.connect(disconnectB2)
    // Re-invoking old detach must NOT disturb replacement socket or lease
    detachB1?.()
    expect(disconnectB2).not.toHaveBeenCalled()
    expect(await f.lease.getViews()).toMatchObject({ leaseId: ticketB.leaseId, state: 'connected' })

    await f.lease.releaseV2(devB.deviceId, devB.principalId, ticketB.leaseId)
  } finally {
    f.lease.close()
  }
})
