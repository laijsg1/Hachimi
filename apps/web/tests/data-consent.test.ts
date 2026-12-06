import { encodePairingBundle } from '@hachimi/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DATA_CONSENT_ACCEPTED_VALUE, DATA_CONSENT_STORAGE_KEY, createDataConsentStore } from '../src/framework/data-consent.ts'
import type { DesktopRuntime, LocalGatewayInfo, RemoteProfileSecret } from '../src/framework/native/desktop-runtime.ts'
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
  it('starts as required on web when unaccepted, accepts, persists, withdraws, and ignores stale cross-tab events', async () => {
    const storage = new Map<string, string>()
    const win = new EventTarget()
    vi.stubGlobal('window', win)
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value) },
      removeItem: (key: string) => { storage.delete(key) },
    })

    const store = createDataConsentStore({ isNative: () => false })
    expect(store.snapshot()).toEqual({ status: 'required', withdrawalPersistFailed: false })
    await store.init()
    expect(store.snapshot()).toEqual({ status: 'required', withdrawalPersistFailed: false })

    await store.accept()
    expect(store.snapshot()).toEqual({ status: 'accepted', withdrawalPersistFailed: false })
    expect(storage.get(DATA_CONSENT_STORAGE_KEY)).toBe(DATA_CONSENT_ACCEPTED_VALUE)

    await store.withdraw()
    expect(store.snapshot()).toEqual({ status: 'required', withdrawalPersistFailed: false })
    expect(storage.has(DATA_CONSENT_STORAGE_KEY)).toBe(false)

    // Stale cross-tab acceptance event while storage no longer holds 'accepted' must NOT undo withdrawal
    win.dispatchEvent(Object.assign(new Event('storage'), {
      key: DATA_CONSENT_STORAGE_KEY,
      newValue: DATA_CONSENT_ACCEPTED_VALUE,
    }))
    expect(store.snapshot().status).toBe('required')

    // Genuine cross-tab storage sync when localStorage is mutated
    storage.set(DATA_CONSENT_STORAGE_KEY, DATA_CONSENT_ACCEPTED_VALUE)
    win.dispatchEvent(Object.assign(new Event('storage'), {
      key: DATA_CONSENT_STORAGE_KEY,
      newValue: DATA_CONSENT_ACCEPTED_VALUE,
    }))
    expect(store.snapshot().status).toBe('accepted')

    storage.delete(DATA_CONSENT_STORAGE_KEY)
    win.dispatchEvent(Object.assign(new Event('storage'), {
      key: DATA_CONSENT_STORAGE_KEY,
      newValue: null,
    }))
    expect(store.snapshot().status).toBe('required')
    store.dispose()
  })

  it('surfaces storage removal failure on withdrawal and clears it when retry succeeds', async () => {
    const storage = new Map<string, string>([[DATA_CONSENT_STORAGE_KEY, DATA_CONSENT_ACCEPTED_VALUE]])
    let failRemove = true
    vi.stubGlobal('window', new EventTarget())
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value) },
      removeItem: (key: string) => {
        if (failRemove) throw new Error('SecurityError')
        storage.delete(key)
      },
    })

    const webStore = createDataConsentStore({ isNative: () => false })
    expect(webStore.snapshot().status).toBe('accepted')
    await webStore.withdraw()
    expect(webStore.snapshot()).toEqual({ status: 'required', withdrawalPersistFailed: true })

    failRemove = false
    await webStore.withdraw()
    expect(webStore.snapshot()).toEqual({ status: 'required', withdrawalPersistFailed: false })
    expect(storage.has(DATA_CONSENT_STORAGE_KEY)).toBe(false)
    webStore.dispose()

    // Native Capacitor Preferences remove failure
    let failNativeRemove = true
    const nativeStore = createDataConsentStore({
      isNative: () => true,
      nativeStorage: {
        get: async () => DATA_CONSENT_ACCEPTED_VALUE,
        set: async () => undefined,
        remove: async () => {
          if (failNativeRemove) throw new Error('Preferences unavailable')
        },
      },
    })
    await nativeStore.init()
    expect(nativeStore.snapshot().status).toBe('accepted')
    await nativeStore.withdraw()
    expect(nativeStore.snapshot()).toEqual({ status: 'required', withdrawalPersistFailed: true })

    failNativeRemove = false
    await nativeStore.withdraw()
    expect(nativeStore.snapshot()).toEqual({ status: 'required', withdrawalPersistFailed: false })
  })

  it('falls back to in-memory consent state when web storage throws on read/write', async () => {
    vi.stubGlobal('window', new EventTarget())
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('SecurityError') },
      setItem: () => { throw new Error('SecurityError') },
      removeItem: () => { throw new Error('SecurityError') },
    })

    const store = createDataConsentStore({ isNative: () => false })
    expect(store.snapshot()).toEqual({ status: 'required', withdrawalPersistFailed: false })
    await store.init()
    expect(store.snapshot()).toEqual({ status: 'required', withdrawalPersistFailed: false })

    await store.accept()
    expect(store.snapshot()).toEqual({ status: 'accepted', withdrawalPersistFailed: false })

    await store.withdraw()
    expect(store.snapshot()).toEqual({ status: 'required', withdrawalPersistFailed: true })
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
  function setupEnvironment(options: {
    isDesktop?: boolean
    runtimeMode?: 'local' | 'remote'
    initialProfile?: RemoteProfileSecret | null
    consentAccepted?: () => boolean
  } = {}) {
    const storage = new Map<string, string>([['hachimi.language', 'zh-CN']])
    if (options.runtimeMode) {
      storage.set('hachimi.preferences', JSON.stringify({ runtimeMode: options.runtimeMode }))
    }
    if (options.initialProfile) {
      storage.set('hachimi.remote-profile', JSON.stringify(options.initialProfile))
    }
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
      isDesktop: options.isDesktop ?? false,
      startLocalGateway: vi.fn(async () => { throw new Error('unexpected') }),
      stopLocalGateway: vi.fn(async () => undefined),
      getLocalGatewayStatus: vi.fn(async () => null),
      readRemoteProfile: vi.fn(async () => options.initialProfile ?? null),
      writeRemoteProfile: vi.fn(async () => undefined),
      deleteRemoteProfile: vi.fn(async () => undefined),
      openExternalUrl: vi.fn(async () => undefined),
    }

    const store = createConversationStore(desktop, options.consentAccepted)
    return { desktop, fetchSpy, storage, store }
  }

  it('suspends active transport without deleting saved pairing profile and reconnects when re-accepted', async () => {
    const profile: RemoteProfileSecret = {
      origin: 'https://gateway.example.test',
      label: 'Test Gateway',
      deviceId: 'dev-1',
      bearer: 'synthetic-token',
      role: 'owner',
    }
    let consented = false
    const { fetchSpy, storage, store } = setupEnvironment({
      initialProfile: profile,
      consentAccepted: () => consented,
    })

    // Before consent is accepted, restoreCredentials is a no-op -> zero fetch or WS calls
    await store.restoreCredentials()
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(vi.mocked(startWsClient)).not.toHaveBeenCalled()

    consented = true
    await store.restoreCredentials()
    expect(vi.mocked(startWsClient)).toHaveBeenCalledTimes(1)
    expect(store.snapshot().connection.bearerToken).toBe('synthetic-token')

    // Withdraw consent -> transport disconnects, saved pairing profile stays intact
    consented = false
    await store.suspendForConsent()
    expect(store.snapshot().connection.bearerToken).toBe('')
    expect(store.snapshot().remoteProfile).toMatchObject({ deviceId: 'dev-1', serverUrl: profile.origin })
    expect(storage.get('hachimi.remote-profile')).toContain('synthetic-token')

    // Re-accept -> restoreCredentials reconnects using preserved pairing profile
    consented = true
    await store.restoreCredentials()
    expect(vi.mocked(startWsClient)).toHaveBeenCalledTimes(2)
    expect(store.snapshot().connection.bearerToken).toBe('synthetic-token')
  })

  it('blocks pairRemote while withdrawn and discards an in-flight pairRemote if consent is withdrawn mid-flight', async () => {
    let consented = false
    const { desktop, fetchSpy, storage, store } = setupEnvironment({ consentAccepted: () => consented })
    const bundle = encodePairingBundle({ v: 1, url: 'https://gateway.example.test', code: 'pair-secret', label: 'VPS' })

    // Direct call while withdrawn does nothing
    expect(await store.pairRemote(bundle, 'Mac')).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(desktop.writeRemoteProfile).not.toHaveBeenCalled()
    expect(vi.mocked(startWsClient)).not.toHaveBeenCalled()

    // In-flight pairRemote (e.g., async provisioning finishing) aborted by withdrawal
    consented = true
    await store.restoreCredentials()
    const deferredRedeem = Promise.withResolvers<Response>()
    fetchSpy.mockImplementationOnce(() => deferredRedeem.promise)

    const pairingPromise = store.pairRemote(bundle, 'Mac')
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1))

    consented = false
    await store.suspendForConsent()
    deferredRedeem.resolve(Response.json({ deviceId: 'dev-late', bearerToken: 'late-token', role: 'owner' }, { status: 201 }))
    expect(await pairingPromise).toBeNull()

    expect(desktop.writeRemoteProfile).not.toHaveBeenCalled()
    expect(storage.has('hachimi.remote-profile')).toBe(false)
    expect(store.snapshot().connection.bearerToken).toBe('')
    expect(vi.mocked(startWsClient)).not.toHaveBeenCalled()
  })

  it('discards delayed startLocalGateway completion after withdrawal without killing shared Mac gateway', async () => {
    let consented = true
    const deferredLocal = Promise.withResolvers<LocalGatewayInfo>()
    const invoked = Promise.withResolvers<void>()
    const { desktop, store } = setupEnvironment({
      isDesktop: true,
      runtimeMode: 'local',
      consentAccepted: () => consented,
    })
    vi.mocked(desktop.startLocalGateway).mockImplementationOnce(() => {
      invoked.resolve()
      return deferredLocal.promise
    })

    const restoring = store.restoreCredentials()
    await invoked.promise

    consented = false
    await store.suspendForConsent()

    deferredLocal.resolve({
      origin: 'http://127.0.0.1:8787',
      bearerToken: 'local-token',
      port: 8787,
      allowLan: true,
      agyPath: '/usr/local/bin/agy',
      lanOrigin: 'http://192.168.1.5:8787',
      tailscaleOrigin: null,
      workspaceDir: '/tmp/workspace',
    })
    await restoring

    // Withdrawal keeps any Mac local gateway alive for paired devices while client stays disconnected
    expect(desktop.stopLocalGateway).not.toHaveBeenCalled()
    expect(store.snapshot().connection.bearerToken).toBe('')
    expect(store.snapshot().localGateway.running).toBe(false)
    expect(vi.mocked(startWsClient)).not.toHaveBeenCalled()
  })
})
