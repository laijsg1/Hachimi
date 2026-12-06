import { expect, it, vi } from 'vitest'
import { startCapacitorBridge } from '../src/framework/native/capacitor-bridge.ts'

type Bindings = Parameters<typeof startCapacitorBridge>[0]
type Tap = Parameters<Parameters<Bindings['notification']>[0]>[0]

function setup(isNativePlatform = true) {
  const listeners = {
    token: (_token: string) => {},
    notification: (_action: Tap) => {},
    appState: (_active: boolean) => {},
    network: (_connected: boolean) => {},
    keyboard: (_height: number) => {},
  }
  const writes: string[] = []
  let saved = 'original'
  const register = vi.fn(async () => undefined)
  const plugin = {
    isNativePlatform: () => isNativePlatform,
    token: vi.fn(async (listener: typeof listeners.token) => { listeners.token = listener }),
    notification: vi.fn(async (listener: typeof listeners.notification) => { listeners.notification = listener }),
    appState: vi.fn(async (listener: typeof listeners.appState) => { listeners.appState = listener }),
    network: vi.fn(async (listener: typeof listeners.network) => { listeners.network = listener }),
    keyboard: vi.fn(async (listener: typeof listeners.keyboard) => { listeners.keyboard = listener }),
    register,
    loadToken: async () => saved,
    async saveToken(_origin: string, token: string) { saved = token; writes.push('save:' + token) },
  }
  const actions = { appState: vi.fn(), wake: vi.fn(), keyboard: vi.fn(), route: vi.fn() }
  const gateway = {
    origin: 'https://dot.example.com',
    registerPushToken: vi.fn(async (token: string) => { writes.push('post:' + token) }),
    deletePushToken: vi.fn(async (token: string) => { writes.push('delete:' + token) }),
  }
  return { bridge: startCapacitorBridge(plugin, actions), gateway, actions, listeners, plugin, writes }
}

it('leaves all native plugins untouched on the web', () => {
  const { bridge, plugin } = setup(false)
  expect(bridge).toBeUndefined()
  for (const listener of [plugin.token, plugin.notification, plugin.appState, plugin.network, plugin.keyboard, plugin.register]) {
    expect(listener).not.toHaveBeenCalled()
  }
})

it('serializes rotations and preserves the previous token when POST fails', async () => {
  const { bridge, gateway, listeners, plugin, writes } = setup()
  await bridge?.ready
  await bridge?.setGateway(gateway)
  expect(plugin.register).toHaveBeenCalledOnce()
  gateway.registerPushToken.mockRejectedValueOnce(new Error('offline'))
  listeners.token('rotated')
  await bridge?.settled()
  expect(writes).toEqual([])
  listeners.network(true)
  listeners.token('later')
  await bridge?.settled()
  expect(writes).toEqual(['post:rotated', 'save:rotated', 'delete:original', 'post:later', 'save:later', 'delete:rotated'])
})

it('queues a cold tap before configuration and routes it once when the warm listener also delivers it', async () => {
  const { bridge, gateway, listeners, actions } = setup()
  await bridge?.ready
  const cold = { actionId: 'tap', notification: { id: 'request1', data: { body: { sessionId: 'session-1', permissionId: 'p1' } } } }
  listeners.notification(cold)
  expect(actions.route).not.toHaveBeenCalled()
  await bridge?.setGateway(gateway)
  listeners.notification(cold)
  listeners.notification({ ...cold, notification: { ...cold.notification, id: 'other-request' } })
  listeners.notification({ actionId: 'dismiss', notification: { id: 'ignored', data: { sessionId: 'session-2' } } })
  listeners.notification({ actionId: 'tap', notification: { id: 'request2', data: '{"url":"/session/session-3"}' } })
  expect(actions.route.mock.calls).toMatchObject([[{ sessionId: 'session-1', permissionId: 'p1' }], [{ sessionId: 'session-3' }]])
})

it('wakes immediately on foreground and network restoration and reports keyboard height', async () => {
  const { bridge, listeners, actions } = setup()
  await bridge?.ready
  listeners.appState(false)
  listeners.network(false)
  expect(actions.wake).not.toHaveBeenCalled()
  listeners.appState(true)
  listeners.network(true)
  listeners.keyboard(291)
  listeners.keyboard(0)
  expect(actions.appState.mock.calls).toEqual([[false], [true]])
  expect(actions.wake).toHaveBeenCalledTimes(2)
  expect(actions.keyboard.mock.calls).toEqual([[291], [0]])
})

it.each(['turnId', 'permissionId'] as const)('deduplicates cold and warm task taps by %s even with different native IDs', async (field) => {
  const { bridge, gateway, listeners, actions } = setup()
  await bridge?.ready
  const sessionId = crypto.randomUUID()
  const data = { sessionId, taskSessionId: sessionId, [field]: 'event-1' }
  listeners.notification({ actionId: 'tap', notification: { id: 'cold', data: { body: JSON.stringify(data) } } })
  await bridge?.setGateway(gateway)
  listeners.notification({ actionId: 'tap', notification: { id: 'warm', data: { body: data } } })
  expect(actions.route).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(data))
})

it('re-registers the active token on the serialized queue when refreshLocale() is called', async () => {
  const { bridge, gateway, listeners, writes } = setup()
  await bridge?.ready
  await bridge?.setGateway(gateway)
  listeners.token('active-token')
  await bridge?.settled()
  expect(writes).toEqual(['post:active-token', 'save:active-token', 'delete:original'])

  writes.length = 0
  await bridge?.refreshLocale()
  expect(writes).toEqual(['post:active-token', 'save:active-token'])
})

it('serializes rapid consecutive refreshLocale() calls without overlapping', async () => {
  const { bridge, gateway, listeners, writes } = setup()
  await bridge?.ready
  await bridge?.setGateway(gateway)
  listeners.token('active-token')
  await bridge?.settled()
  writes.length = 0

  let inFlight = 0
  let maxConcurrent = 0
  let releaseFirst!: () => void
  const firstPending = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let callCount = 0
  gateway.registerPushToken.mockImplementation(async (token: string) => {
    callCount += 1
    inFlight += 1
    maxConcurrent = Math.max(maxConcurrent, inFlight)
    writes.push(`start:${callCount}:${token}`)
    if (callCount === 1) await firstPending
    writes.push(`end:${callCount}:${token}`)
    inFlight -= 1
  })

  const first = bridge?.refreshLocale()
  const second = bridge?.refreshLocale()
  await vi.waitFor(() => {
    expect(writes).toContain('start:1:active-token')
  })
  expect(callCount).toBe(1)
  releaseFirst()
  await Promise.all([first, second])

  expect(maxConcurrent).toBe(1)
  expect(writes).toEqual([
    'start:1:active-token',
    'end:1:active-token',
    'save:active-token',
    'start:2:active-token',
    'end:2:active-token',
    'save:active-token',
  ])
})

it('treats refreshLocale() before gateway or token readiness as a safe no-op and still registers later', async () => {
  const { bridge, gateway, listeners, writes } = setup()
  await bridge?.ready

  await bridge?.refreshLocale()
  expect(writes).toEqual([])
  expect(gateway.registerPushToken).not.toHaveBeenCalled()

  await bridge?.setGateway(gateway)
  await bridge?.refreshLocale()
  expect(writes).toEqual([])
  expect(gateway.registerPushToken).not.toHaveBeenCalled()

  listeners.token('ready-token')
  await bridge?.settled()
  expect(writes).toEqual(['post:ready-token', 'save:ready-token', 'delete:original'])
})

it('aborts in-flight push registration and best-effort unregisters token on suspend without blocking on errors', async () => {
  const pushListenerReady = Promise.withResolvers<void>()
  const listeners = {
    token: (_token: string) => {},
    notification: (_action: Tap) => {},
    appState: (_active: boolean) => {},
    network: (_connected: boolean) => {},
    keyboard: (_height: number) => {},
  }
  const register = vi.fn(async () => undefined)
  const deletePushToken = vi.fn(async () => { throw new Error('offline') })
  const plugin = {
    isNativePlatform: () => true,
    token: vi.fn(async (listener: typeof listeners.token) => { listeners.token = listener }),
    notification: vi.fn(async (listener: typeof listeners.notification) => {
      listeners.notification = listener
      await pushListenerReady.promise
    }),
    appState: vi.fn(async (listener: typeof listeners.appState) => { listeners.appState = listener }),
    network: vi.fn(async (listener: typeof listeners.network) => { listeners.network = listener }),
    keyboard: vi.fn(async (listener: typeof listeners.keyboard) => { listeners.keyboard = listener }),
    register,
    loadToken: async () => null,
    saveToken: vi.fn(async () => undefined),
  }
  const actions = { appState: vi.fn(), wake: vi.fn(), keyboard: vi.fn(), route: vi.fn() }
  const gateway = {
    origin: 'https://dot.example.com',
    registerPushToken: vi.fn(async () => undefined),
    deletePushToken,
  }

  const bridge = startCapacitorBridge(plugin, actions)!
  // Start setGateway while pushReady is still pending, then suspend before pushReady resolves
  const pendingSet = bridge.setGateway(gateway)
  await bridge.suspend()
  pushListenerReady.resolve()
  await pendingSet
  await bridge.ready
  expect(register).not.toHaveBeenCalled()

  // Also abort between permission check and PushNotifications.register()
  bridge.resume()
  const permissionWait = Promise.withResolvers<void>()
  let continuedPastPermissionCheck = false
  register.mockImplementationOnce(async (shouldContinue?: () => boolean) => {
    await permissionWait.promise
    if (shouldContinue && !shouldContinue()) return
    continuedPastPermissionCheck = true
  })
  const inFlight = bridge.setGateway(gateway)
  await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(1))
  await bridge.suspend()
  permissionWait.resolve()
  await inFlight
  expect(continuedPastPermissionCheck).toBe(false)

  // When a token is active and suspend() runs, best-effort deletePushToken is called and errors do not reject suspend()
  bridge.resume()
  await bridge.setGateway(gateway)
  listeners.token('active-apns-token')
  await bridge.settled()
  await expect(bridge.suspend()).resolves.toBeUndefined()
  expect(deletePushToken).toHaveBeenCalledWith('active-apns-token')
})
