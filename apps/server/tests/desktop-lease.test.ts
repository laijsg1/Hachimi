import { expect, it, vi } from 'vitest'
import { gatewayOptions } from '../src/services/gateway.ts'
import { createDesktopLease, desktopTarget } from '../src/services/desktop-lease.ts'

it('keeps the capability disabled until the environment enables it', () => {
  expect(gatewayOptions({}).desktop).toBeUndefined()
  expect(gatewayOptions({ HACHIMI_DESKTOP_ENABLED: 'false' }).desktop).toBeUndefined()
  expect(gatewayOptions({ HACHIMI_DESKTOP_ENABLED: 'true' }).desktop).toEqual({ host: '127.0.0.1', port: 5901 })
  expect(() => gatewayOptions({ HACHIMI_DESKTOP_ENABLED: 'true', HACHIMI_VNC_TARGET: 'localhost:5901' })).toThrow()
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

it('matches only the exact Agent turn and generation while holding the desktop', async () => {
  const lease = createDesktopLease(desktopTarget('127.0.0.1:5901'))
  const owner = { turnId: 'turn', generation: 2 }
  expect(lease.ownsAgent(owner)).toBe(false)
  expect(lease.issue('human', 'takeover')).toBeDefined()
  const acquired = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<void>()
  const run = lease.runAgent(new AbortController().signal, async () => {
    acquired.resolve()
    await finished.promise
  }, owner)
  expect(lease.ownsAgent(owner)).toBe(false)
  expect(lease.release('human')).toBe(true)
  await acquired.promise
  expect(lease.ownsAgent({ ...owner })).toBe(true)
  expect(lease.ownsAgent({ ...owner, generation: 1 })).toBe(false)
  expect(lease.ownsAgent({ ...owner, turnId: 'other' })).toBe(false)
  expect(lease.issue('human', 'takeover')).toBeUndefined()
  finished.resolve()
  await run
  expect(lease.ownsAgent(owner)).toBe(false)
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
