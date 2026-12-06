import { afterEach, describe, expect, it, vi } from 'vitest'
import { DATA_CONSENT_ACCEPTED_VALUE, DATA_CONSENT_STORAGE_KEY, createDataConsentStore } from '../src/framework/data-consent.ts'
import type { DesktopRuntime, RemoteProfileSecret } from '../src/framework/native/desktop-runtime.ts'
import { createConversationStore } from '../src/framework/sync/conversation-store.ts'
import { startWsClient } from '../src/framework/sync/ws-client.ts'

vi.mock('../src/framework/sync/ws-client.ts', () => ({
  startWsClient: vi.fn(() => ({ reconnect: vi.fn() })),
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('data consent store', () => {
  it('starts as required on web when unaccepted, accepts, persists, and withdraws cleanly', async () => {
    const storage = new Map<string, string>()
    const win = new EventTarget()
    vi.stubGlobal('window', win)
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value) },
      removeItem: (key: string) => { storage.delete(key) },
    })

    const store = createDataConsentStore({ isNative: () => false })
    expect(store.snapshot().status).toBe('required')
    await store.init()
    expect(store.snapshot().status).toBe('required')

    await store.accept()
    expect(store.snapshot().status).toBe('accepted')
    expect(storage.get(DATA_CONSENT_STORAGE_KEY)).toBe(DATA_CONSENT_ACCEPTED_VALUE)

    await store.withdraw()
    expect(store.snapshot().status).toBe('required')
    expect(storage.has(DATA_CONSENT_STORAGE_KEY)).toBe(false)

    // Cross-tab storage sync
    win.dispatchEvent(Object.assign(new Event('storage'), {
      key: DATA_CONSENT_STORAGE_KEY,
      newValue: DATA_CONSENT_ACCEPTED_VALUE,
    }))
    expect(store.snapshot().status).toBe('accepted')
    win.dispatchEvent(Object.assign(new Event('storage'), {
      key: DATA_CONSENT_STORAGE_KEY,
      newValue: null,
    }))
    expect(store.snapshot().status).toBe('required')
    store.dispose()
  })

  it('falls back to in-memory consent state when web storage throws', async () => {
    vi.stubGlobal('window', new EventTarget())
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('SecurityError') },
      setItem: () => { throw new Error('SecurityError') },
      removeItem: () => { throw new Error('SecurityError') },
    })

    const store = createDataConsentStore({ isNative: () => false })
    expect(store.snapshot().status).toBe('required')
    await store.init()
    expect(store.snapshot().status).toBe('required')

    await store.accept()
    expect(store.snapshot().status).toBe('accepted')

    await store.withdraw()
    expect(store.snapshot().status).toBe('required')
    store.dispose()
  })

  it('stays loading on native Capacitor until Preferences resolves and guards against user race', async () => {
    const pendingGet = Promise.withResolvers<string | null>()
    const nativePrefs = new Map<string, string>()
    const store = createDataConsentStore({
      isNative: () => true,
      nativeStorage: {
        get: () => pendingGet.promise,
        set: async (key, value) => { nativePrefs.set(key, value) },
        remove: async (key) => { nativePrefs.delete(key) },
      },
    })

    expect(store.snapshot().status).toBe('loading')
    const initPromise = store.init()
    expect(store.snapshot().status).toBe('loading')

    pendingGet.resolve(null)
    await initPromise
    expect(store.snapshot().status).toBe('required')

    await store.accept()
    expect(store.snapshot().status).toBe('accepted')
    expect(nativePrefs.get(DATA_CONSENT_STORAGE_KEY)).toBe(DATA_CONSENT_ACCEPTED_VALUE)

    await store.withdraw()
    expect(store.snapshot().status).toBe('required')
    expect(nativePrefs.has(DATA_CONSENT_STORAGE_KEY)).toBe(false)
  })
})

describe('consent gating with conversation store', () => {
  it('suspends active transport without deleting saved pairing profile and reconnects when re-accepted', async () => {
    const profile: RemoteProfileSecret = {
      origin: 'https://gateway.example.test',
      label: 'Test Gateway',
      deviceId: 'dev-1',
      bearer: 'synthetic-token',
      role: 'owner',
    }
    const storage = new Map<string, string>([
      ['hachimi.language', 'zh-CN'],
      ['hachimi.remote-profile', JSON.stringify(profile)],
    ])
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value) },
      removeItem: (key: string) => { storage.delete(key) },
    })
    vi.stubGlobal('document', new EventTarget())
    vi.stubGlobal('window', new EventTarget())
    const fetchSpy = vi.fn(() => Promise.resolve(new Response(null, { status: 404 })))
    vi.stubGlobal('fetch', fetchSpy)

    const desktop: DesktopRuntime = {
      isDesktop: false,
      startLocalGateway: vi.fn(async () => { throw new Error('unexpected') }),
      stopLocalGateway: vi.fn(async () => undefined),
      getLocalGatewayStatus: vi.fn(async () => null),
      readRemoteProfile: vi.fn(async () => null),
      writeRemoteProfile: vi.fn(async () => undefined),
      deleteRemoteProfile: vi.fn(async () => undefined),
      openExternalUrl: vi.fn(async () => undefined),
    }

    const conversation = createConversationStore(desktop)
    // Before consent is accepted, restoreCredentials is never called -> zero fetch or WS calls
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(vi.mocked(startWsClient)).not.toHaveBeenCalled()

    await conversation.restoreCredentials()
    expect(vi.mocked(startWsClient)).toHaveBeenCalledTimes(1)
    expect(conversation.snapshot().connection.bearerToken).toBe('synthetic-token')

    // Withdraw consent -> transport disconnects, saved pairing profile stays intact
    await conversation.suspendForConsent()
    expect(conversation.snapshot().connection.bearerToken).toBe('')
    expect(conversation.snapshot().remoteProfile).toMatchObject({ deviceId: 'dev-1', serverUrl: profile.origin })
    expect(storage.get('hachimi.remote-profile')).toContain('synthetic-token')

    // Re-accept -> restoreCredentials reconnects using preserved pairing profile
    await conversation.restoreCredentials()
    expect(vi.mocked(startWsClient)).toHaveBeenCalledTimes(2)
    expect(conversation.snapshot().connection.bearerToken).toBe('synthetic-token')
  })
})
