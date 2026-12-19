import { encodePairingBundle } from '@hachimi/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { syncI18nFromEnvironment } from '../src/framework/i18n/index.ts'
import { desktopRuntime } from '../src/framework/native/desktop-runtime.ts'
import type { DesktopRuntime, LocalGatewayInfo, RemoteProfileSecret } from '../src/framework/native/desktop-runtime.ts'
import { loadPreferences, PREFERENCES_STORAGE_KEY, REMOTE_PROFILE_STORAGE_KEY } from '../src/framework/storage.ts'
import { createConversationStore } from '../src/framework/sync/conversation-store.ts'
import { createPairingCode, fetchDevices, parsePairingInput, redeemPairingCode, revokeDevice } from '../src/framework/sync/pairing-api.ts'
import { createAgyAuthState } from '../src/framework/sync/use-agy-auth.ts'

const url = 'http://192.168.10.2:4550'
const code = 'synthetic-pairing-code'
const label = '办公室 Mac'
const bundle = encodePairingBundle({ v: 1, url, code, label })
const paired = { deviceId: 'device-1', bearerToken: 'synthetic-device-token', role: 'device' as const }
const profile = { origin: url, label, deviceId: paired.deviceId, bearer: paired.bearerToken, role: paired.role }

beforeEach(() => {
  vi.stubGlobal('navigator', { languages: ['zh-CN'], language: 'zh-CN' })
  syncI18nFromEnvironment()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  syncI18nFromEnvironment()
})

describe('pairing and devices transport', () => {
  it('parses canonical LAN bundles and rejects invalid bundles', () => {
    expect(parsePairingInput('  ' + bundle + '\n')).toEqual({ host: '192.168.10.2:4550', url, code, label })
    for (const value of ['', 'https://example.com', bundle + '=',
      'hachimi-pair-v1:' + Buffer.from(JSON.stringify({ v: 1, url: 'http://example.com', code, label })).toString('base64url')]) {
      expect(() => parsePairingInput(value)).toThrow('配对信息无效')
    }
  })

  it('redeems with only a JSON body and rejects redirects, rate limits and malformed responses', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(paired, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ error: 'invalid_pairing' }, { status: 400 }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(Response.json({ ...paired, extra: true }, { status: 201 }))
    vi.stubGlobal('fetch', fetch)
    await expect(redeemPairingCode(url, code, ' iPhone ')).resolves.toEqual(paired)
    const [target, options] = fetch.mock.calls[0] ?? []
    expect(String(target)).toBe(url + '/api/pairing/redeem')
    expect(options).toMatchObject({ redirect: 'error', credentials: 'omit', method: 'POST', body: JSON.stringify({ code, deviceName: 'iPhone' }) })
    expect(new Headers(options?.headers).has('Authorization')).toBe(false)
    await expect(redeemPairingCode(url, code, 'iPhone')).rejects.toThrow('配对码无效')
    await expect(redeemPairingCode(url, code, 'iPhone')).rejects.toThrow('过于频繁')
    await expect(redeemPairingCode(url, code, 'iPhone')).rejects.toThrow('无法连接配对网关')
    await expect(redeemPairingCode(url, code, 'iPhone')).rejects.toThrow('配对凭据无效')
  })

  it('pairs and cancels a device request when newer WebKit URL and AbortSignal helpers are unavailable', async () => {
    const nativeParse = vi.spyOn(URL, 'parse').mockImplementation(() => { throw new Error('URL.parse unavailable') })
    vi.stubGlobal('AbortSignal', undefined)
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(paired, { status: 201 }))
      .mockImplementationOnce((_, options) => new Promise((_, reject) => {
        options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })
      }))
    vi.stubGlobal('fetch', fetch)
    try {
      const parsed = parsePairingInput(bundle)
      await expect(redeemPairingCode(parsed.url, parsed.code, 'iPhone')).resolves.toEqual(paired)
      const controller = new AbortController()
      const request = fetchDevices({ serverUrl: url, bearerToken: paired.bearerToken, signal: controller.signal })
      controller.abort()
      await expect(request).rejects.toMatchObject({ name: 'AbortError' })
      expect(fetch.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true)
    } finally {
      nativeParse.mockRestore()
    }
  })

  it('authenticates create, list, and revoke, and validates the device response', async () => {
    const pairing = { pairing: bundle, url, code, label, role: 'device', expiresAtMs: 100 }
    const device = { id: paired.deviceId, name: 'iPhone', role: 'device', createdAtMs: 1, lastSeenAtMs: 2, current: false }
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(pairing))
      .mockResolvedValueOnce(Response.json({ devices: [device] }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ devices: [{ ...device, current: 'false' }] }))
    vi.stubGlobal('fetch', fetch)
    const connection = { serverUrl: 'http://127.0.0.1:4550', bearerToken: 'synthetic-owner-token' }
    await expect(createPairingCode(connection, { url })).resolves.toEqual(pairing)
    await expect(fetchDevices(connection)).resolves.toEqual({ devices: [device] })
    await expect(revokeDevice(connection, 'a/b')).resolves.toBeUndefined()
    await expect(fetchDevices(connection)).rejects.toThrow()
    expect(fetch.mock.calls.map(([target, options]) => [new URL(String(target)).pathname,
      options?.method, new Headers(options?.headers).get('authorization')])).toEqual([
      ['/api/pairing/create', 'POST', 'Bearer synthetic-owner-token'],
      ['/api/devices', 'GET', 'Bearer synthetic-owner-token'],
      ['/api/devices/a%2Fb', 'DELETE', 'Bearer synthetic-owner-token'],
      ['/api/devices', 'GET', 'Bearer synthetic-owner-token'],
    ])
  })
})

function setupDesktop(initialProfile: RemoteProfileSecret | null = null) {
  let storedProfile = initialProfile
  let running: LocalGatewayInfo | null = null
  let port = 4550
  const files = new Map<string, string>([['hachimi.language', 'zh-CN']])
  if (initialProfile) files.set('hachimi.preferences', JSON.stringify({ runtimeMode: 'remote' }))
  const events: string[] = []
  const desktop = {
    isDesktop: true,
    startLocalGateway: vi.fn(async (allowLan: boolean) => {
      events.push('start:' + allowLan)
      port++
      running = {
        origin: 'http://127.0.0.1:' + port, bearerToken: 'local-token-' + port, port, allowLan,
        agyPath: '/fake/agy', lanOrigin: allowLan ? 'http://192.168.10.2:' + port : null,
        tailscaleOrigin: null, workspaceDir: '/fake/workspace',
      }
      return running
    }),
    stopLocalGateway: vi.fn(async () => { events.push('stop'); running = null }),
    getLocalGatewayStatus: vi.fn(async () => running),
    readRemoteProfile: vi.fn(async () => storedProfile),
    writeRemoteProfile: vi.fn(async (value: RemoteProfileSecret) => { storedProfile = value }),
    deleteRemoteProfile: vi.fn(async () => { storedProfile = null }),
    openExternalUrl: vi.fn(async () => undefined),
  } satisfies DesktopRuntime
  vi.stubGlobal('__HACHIMI_DESKTOP_RUNTIME__', desktop)
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => files.get(key) ?? null,
    setItem: (key: string, value: string) => { files.set(key, value) },
    removeItem: (key: string) => { files.delete(key) },
  })
  syncI18nFromEnvironment()
  vi.stubGlobal('document', new EventTarget())
  vi.stubGlobal('window', new EventTarget())
  const fetch = vi.fn<typeof globalThis.fetch>((target, options) => {
    if (String(target).endsWith('/api/pairing/redeem')) return Promise.resolve(Response.json(paired, { status: 201 }))
    return new Promise((_, reject) => {
      options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })
    })
  })
  vi.stubGlobal('fetch', fetch)
  return { desktop, files, events, fetch, store: createConversationStore() }
}

describe('desktop runtime', () => {
  it('starts a fresh Mac install in remote mode without launching the local gateway and supports switching to local and back', async () => {
    const { desktop, files, events, store } = setupDesktop()
    expect(loadPreferences(true).runtimeMode).toBe('remote')
    expect(await store.restoreCredentials()).toBeNull()
    expect(desktop.startLocalGateway).not.toHaveBeenCalled()
    expect(store.snapshot()).toMatchObject({
      runtimeMode: 'remote', status: 'unconfigured',
      localGateway: { running: false, allowLan: false },
      manualConnection: { serverUrl: '', bearerToken: '' },
    })
    expect(events).toEqual([])

    expect(await store.switchMode('local')).toBeNull()
    expect(store.snapshot()).toMatchObject({
      runtimeMode: 'local',
      localGateway: { running: true, allowLan: false },
    })
    expect(JSON.parse(files.get('hachimi.preferences') ?? '{}')).toMatchObject({ runtimeMode: 'local' })

    expect(await store.switchMode('remote')).toBeNull()
    expect(store.snapshot()).toMatchObject({
      runtimeMode: 'remote', status: 'unconfigured',
      localGateway: { running: false, allowLan: false },
    })
    expect(events).toEqual(['start:false', 'stop'])
  })

  it('restores saved local runtimeMode preference on startup for desktop clients', async () => {
    const { desktop, files, events } = setupDesktop()
    files.set('hachimi.preferences', JSON.stringify({ runtimeMode: 'local' }))
    expect(loadPreferences(true).runtimeMode).toBe('local')

    const store = createConversationStore()
    expect(await store.restoreCredentials()).toBeNull()
    expect(desktop.startLocalGateway).toHaveBeenCalledOnce()
    expect(store.snapshot()).toMatchObject({
      runtimeMode: 'local',
      localGateway: { running: true, allowLan: false },
    })
    expect(events).toEqual(['start:false'])
    expect(await store.switchMode('remote')).toBeNull()
    expect(events).toEqual(['start:false', 'stop'])
  })

  it('switches remote to local and back, restarts for LAN and restores the paired origin with its own bearer', async () => {
    const { desktop, files, events, fetch, store } = setupDesktop(profile)
    expect(desktopRuntime()).toBe(desktop)
    await store.restoreCredentials()
    expect(store.snapshot().connection).toMatchObject({ serverUrl: url, bearerToken: paired.bearerToken })
    const remote = store.snapshot().connection
    const generation = store.snapshot().connectionGeneration
    expect(await store.switchMode('local')).toBeNull()
    expect(remote.signal?.aborted).toBe(true)
    expect(store.snapshot()).toMatchObject({ runtimeMode: 'local', localGateway: { running: true, allowLan: false, lanOrigin: null } })
    const oldLocal = store.snapshot().connection
    expect(await store.setLocalAllowLan(true)).toBeNull()
    const local = store.snapshot().connection
    expect(oldLocal.signal?.aborted).toBe(true)
    expect(local.bearerToken).not.toBe(oldLocal.bearerToken)
    expect(store.snapshot().localGateway).toMatchObject({ allowLan: true, lanOrigin: 'http://192.168.10.2:4552' })
    expect(await store.switchMode('remote')).toBeNull()
    expect(local.signal?.aborted).toBe(true)
    expect(store.snapshot().connectionGeneration).toBeGreaterThan(generation)
    expect(store.snapshot().connection).toMatchObject({ serverUrl: url, bearerToken: paired.bearerToken })
    expect(events).toEqual(['start:false', 'stop', 'start:true', 'stop'])
    expect(JSON.stringify([...files])).not.toMatch(/local-token|synthetic-device-token/u)
    expect(fetch.mock.calls.at(-1)?.[0].toString()).toBe(url + '/api/ws-ticket')
    await store.unpairRemote()
  })

  it('stores paired credentials atomically, marks a 401 as revoked and clears it after unpairing', async () => {
    const { desktop, fetch, store } = setupDesktop()
    fetch.mockImplementation(async (target) => String(target).endsWith('/api/pairing/redeem')
      ? Response.json(paired, { status: 201 }) : new Response(null, { status: 401 }))
    expect(await store.pairRemote(bundle, 'iPhone')).toBeNull()
    expect(desktop.writeRemoteProfile).toHaveBeenCalledExactlyOnceWith(profile)
    await vi.waitFor(() => expect(store.snapshot()).toMatchObject({
      authRevoked: true, status: 'unconfigured', error: '设备授权已失效，请重新配对',
      remoteProfile: { serverUrl: url, label, deviceId: paired.deviceId, role: 'device' },
    }))
    expect(store.snapshot().connection.bearerToken).toBe('')
    await store.unpairRemote()
    expect(desktop.deleteRemoteProfile).toHaveBeenCalledOnce()
    expect(store.snapshot()).toMatchObject({ authRevoked: false, remoteProfile: null })
  })

  it('discards a late local start and stops its child before publishing the remote connection', async () => {
    const { desktop, events, store } = setupDesktop(profile)
    await store.restoreCredentials()
    const started = Promise.withResolvers<LocalGatewayInfo>()
    const invoked = Promise.withResolvers<void>()
    desktop.startLocalGateway.mockImplementationOnce(() => { events.push('pending-start'); invoked.resolve(); return started.promise })
    const local = store.switchMode('local')
    await invoked.promise
    const remote = store.switchMode('remote')
    started.resolve({
      origin: 'http://127.0.0.1:4444', bearerToken: 'stale', port: 4444, allowLan: false,
      agyPath: null, lanOrigin: null, tailscaleOrigin: null, workspaceDir: '/fake',
    })
    await Promise.all([local, remote])
    expect(events).toEqual(['pending-start', 'stop'])
    expect(store.snapshot()).toMatchObject({ runtimeMode: 'remote', connection: { serverUrl: url, bearerToken: paired.bearerToken } })
    await store.unpairRemote()
  })

  it('does not increment gatewayVersion twice when delayed stopLocalGateway completes after switchMode(remote)', async () => {
    const { desktop, store } = setupDesktop()
    await store.restoreCredentials()
    expect(await store.switchMode('local')).toBeNull()
    const versionInLocal = store.snapshot().gatewayVersion

    const stopInvoked = Promise.withResolvers<void>()
    const allowStop = Promise.withResolvers<void>()
    desktop.stopLocalGateway.mockImplementationOnce(async () => {
      stopInvoked.resolve()
      await allowStop.promise
    })

    const versions: number[] = []
    const unsubscribe = store.subscribe(() => {
      versions.push(store.snapshot().gatewayVersion)
    })
    try {
      const switching = store.switchMode('remote')
      const versionImmediatelyAfterDisconnect = store.snapshot().gatewayVersion
      expect(versionImmediatelyAfterDisconnect).toBe(versionInLocal + 1)

      await stopInvoked.promise
      allowStop.resolve()
      expect(await switching).toBeNull()

      expect(store.snapshot().gatewayVersion).toBe(versionImmediatelyAfterDisconnect)
      expect(versions.every((v) => v === versionImmediatelyAfterDisconnect)).toBe(true)
    } finally {
      unsubscribe()
    }
  })

  it('recovers the saved remote metadata in local mode and reports an unexpected gateway exit', async () => {
    vi.useFakeTimers()
    const { desktop, files } = setupDesktop(profile)
    files.set('hachimi.preferences', JSON.stringify({ runtimeMode: 'local', allowLan: true }))
    const local = createConversationStore()
    await local.restoreCredentials()
    expect(local.snapshot()).toMatchObject({
      runtimeMode: 'local', remoteProfile: { serverUrl: url, deviceId: paired.deviceId, label },
      localGateway: { running: true, allowLan: true },
    })
    const signal = local.snapshot().connection.signal
    await desktop.stopLocalGateway()
    await vi.advanceTimersByTimeAsync(3000)
    expect(signal?.aborted).toBe(true)
    expect(local.snapshot()).toMatchObject({
      status: 'unconfigured', localGateway: { running: false, error: '本地网关已退出，请重新启动' },
    })
  })

  it('keeps the manual bearer independent of a paired profile and preserves trim and validation behavior', async () => {
    const { store } = setupDesktop(profile)
    await store.restoreCredentials()
    expect(await store.configure({ serverUrl: 'http://example.com', bearerToken: 'manual' })).toContain('HTTPS')
    expect(store.snapshot().connection.serverUrl).toBe(url)
    expect(await store.configure({ serverUrl: ' https://legacy.example.com ', bearerToken: ' manual ' })).toBeNull()
    expect(store.snapshot().connection).toMatchObject({ serverUrl: 'https://legacy.example.com', bearerToken: 'manual' })
    expect(store.snapshot().remoteProfile).toBeNull()
    await store.configure({ serverUrl: 'https://legacy.example.com', bearerToken: '' })
  })
})

it('polls active Antigravity attempts at 1500 ms, refreshes on account transitions, and aborts stale requests', async () => {
  vi.useFakeTimers()
  const connection = { serverUrl: 'https://gateway.example.test', bearerToken: 'synthetic-owner-token' }
  const modes = ['code']
  const signedOut = { state: 'signed_out', modes, canManage: true, canLogout: false }
  const signedIn = { ...signedOut, state: 'signed_in', canLogout: true }
  const attempt = { attemptId: 'login-1', mode: 'code', phase: 'awaiting_code', expiresAtMs: 30000 }
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json(signedOut))
    .mockResolvedValueOnce(Response.json(attempt, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ ...attempt, phase: 'verifying' }, { status: 202 }))
    .mockResolvedValueOnce(Response.json(signedIn))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json(signedOut))
    .mockImplementationOnce((_, options) => new Promise((_, reject) => {
      options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })
    }))
  vi.stubGlobal('fetch', fetch)
  const changed = vi.fn()
  const state = createAgyAuthState(connection, changed)
  const stop = state.activate()
  await vi.advanceTimersByTimeAsync(0)
  expect(state.snapshot()).toMatchObject({ status: signedOut, loading: false })
  const start = state.startLogin('code')
  expect(state.snapshot().actionPending).toBe(true)
  expect(await start).toEqual(attempt)
  expect(state.snapshot().status?.attempt?.phase).toBe('awaiting_code')
  await state.completeLogin('login-1', 'synthetic-authorization-code')
  expect(state.snapshot().status?.attempt?.phase).toBe('verifying')
  await vi.advanceTimersByTimeAsync(1499)
  expect(fetch).toHaveBeenCalledTimes(3)
  await vi.advanceTimersByTimeAsync(1)
  expect(state.snapshot()).toMatchObject({ status: signedIn, loading: false, actionPending: false })
  expect(changed).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(3000)
  expect(fetch).toHaveBeenCalledTimes(4)
  await state.logout()
  expect(state.snapshot().status?.state).toBe('signed_out')
  expect(changed).toHaveBeenCalledTimes(2)
  expect(fetch.mock.calls.slice(0, 6).map(([target, options]) => [new URL(String(target)).pathname, options?.method])).toEqual([
    ['/api/agy/auth/status', 'GET'], ['/api/agy/auth/login/start', 'POST'], ['/api/agy/auth/login/complete', 'POST'],
    ['/api/agy/auth/status', 'GET'], ['/api/agy/auth/logout', 'POST'], ['/api/agy/auth/status', 'GET'],
  ])
  const pending = state.refresh()
  const request = fetch.mock.calls.at(-1)?.[1]
  stop()
  expect(request?.signal?.aborted).toBe(true)
  await pending
  expect(changed).toHaveBeenCalledTimes(2)
})

function setupWebTab(options: {
  initialProfile?: RemoteProfileSecret | null
  initialPreferences?: Record<string, unknown>
  consentAccepted?: () => boolean
} = {}) {
  const files = new Map<string, string>([['hachimi.language', 'zh-CN']])
  if (options.initialPreferences) {
    files.set(PREFERENCES_STORAGE_KEY, JSON.stringify(options.initialPreferences))
  }
  if (options.initialProfile) {
    files.set(REMOTE_PROFILE_STORAGE_KEY, JSON.stringify(options.initialProfile))
  }
  const win = new EventTarget()
  vi.stubGlobal('__HACHIMI_DESKTOP_RUNTIME__', undefined)
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => files.get(key) ?? null,
    setItem: (key: string, value: string) => { files.set(key, value) },
    removeItem: (key: string) => { files.delete(key) },
  })
  syncI18nFromEnvironment()
  vi.stubGlobal('document', new EventTarget())
  vi.stubGlobal('window', win)
  const fetch = vi.fn<typeof globalThis.fetch>((_target, init) => new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
  }))
  vi.stubGlobal('fetch', fetch)
  const webDesktop = {
    isDesktop: false,
    startLocalGateway: vi.fn(async () => { throw new Error('unexpected') }),
    stopLocalGateway: vi.fn(async () => undefined),
    getLocalGatewayStatus: vi.fn(async () => null),
    readRemoteProfile: vi.fn(async () => null),
    writeRemoteProfile: vi.fn(async () => undefined),
    deleteRemoteProfile: vi.fn(async () => undefined),
    openExternalUrl: vi.fn(async () => undefined),
  } satisfies DesktopRuntime
  const store = createConversationStore(webDesktop, options.consentAccepted)
  const dispatchStorage = (key: string | null) => {
    win.dispatchEvent(Object.assign(new Event('storage'), { key }))
  }
  return { files, fetch, store, dispatchStorage }
}

describe('same-origin cross-tab storage sync', () => {
  it('switches immediately to a newly paired gateway on cross-tab storage update without reload', async () => {
    const { files, fetch, store, dispatchStorage } = setupWebTab()
    try {
      await store.restoreCredentials()
      expect(store.snapshot()).toMatchObject({ status: 'unconfigured', remoteProfile: null, connection: { serverUrl: '', bearerToken: '' } })
      const initialGatewayVersion = store.snapshot().gatewayVersion

      const nextProfile: RemoteProfileSecret = {
        origin: 'https://paired-tab.example.test',
        label: 'Tab B Gateway',
        deviceId: 'device-tab-b',
        bearer: 'tab-b-token',
        role: 'owner',
      }
      files.set(REMOTE_PROFILE_STORAGE_KEY, JSON.stringify(nextProfile))
      files.set(PREFERENCES_STORAGE_KEY, JSON.stringify({ runtimeMode: 'remote', usePairedRemote: true, theme: 'system' }))
      dispatchStorage(REMOTE_PROFILE_STORAGE_KEY)
      dispatchStorage(PREFERENCES_STORAGE_KEY)

      await vi.waitFor(() => expect(store.snapshot().connection).toMatchObject({
        serverUrl: nextProfile.origin,
        bearerToken: nextProfile.bearer,
      }))
      expect(store.snapshot().gatewayVersion).toBeGreaterThan(initialGatewayVersion)
      expect(store.snapshot().remoteProfile).toMatchObject({
        serverUrl: nextProfile.origin,
        deviceId: nextProfile.deviceId,
        label: nextProfile.label,
        role: nextProfile.role,
      })
      expect(fetch.mock.calls.at(-1)?.[0].toString()).toBe(nextProfile.origin + '/api/ws-ticket')
    } finally {
      store.dispose()
    }
  })

  it('immediately disconnects and unpairs when another tab deletes hachimi.remote-profile', async () => {
    const { files, store, dispatchStorage } = setupWebTab({ initialProfile: profile })
    try {
      await store.restoreCredentials()
      expect(store.snapshot().connection).toMatchObject({ serverUrl: url, bearerToken: paired.bearerToken })
      const activeSignal = store.snapshot().connection.signal
      const prevVersion = store.snapshot().gatewayVersion

      files.delete(REMOTE_PROFILE_STORAGE_KEY)
      dispatchStorage(REMOTE_PROFILE_STORAGE_KEY)

      await vi.waitFor(() => expect(store.snapshot()).toMatchObject({
        status: 'unconfigured',
        remoteProfile: null,
        connection: { serverUrl: '', bearerToken: '' },
      }))
      expect(activeSignal?.aborted).toBe(true)
      expect(store.snapshot().gatewayVersion).toBeGreaterThan(prevVersion)
    } finally {
      store.dispose()
    }
  })

  it('updates theme without disconnecting or incrementing gatewayVersion when only theme changes', async () => {
    const { files, fetch, store, dispatchStorage } = setupWebTab({
      initialProfile: profile,
      initialPreferences: { runtimeMode: 'remote', usePairedRemote: true, theme: 'system' },
    })
    try {
      await store.restoreCredentials()
      const signalBefore = store.snapshot().connection.signal
      const versionBefore = store.snapshot().gatewayVersion
      const fetchCallsBefore = fetch.mock.calls.length

      files.set(PREFERENCES_STORAGE_KEY, JSON.stringify({ runtimeMode: 'remote', usePairedRemote: true, theme: 'dark' }))
      dispatchStorage(PREFERENCES_STORAGE_KEY)

      expect(store.snapshot().preferences.theme).toBe('dark')
      expect(store.snapshot().gatewayVersion).toBe(versionBefore)
      expect(signalBefore?.aborted).toBe(false)
      expect(fetch.mock.calls.length).toBe(fetchCallsBefore)
    } finally {
      store.dispose()
    }
  })

  it('does not connect on cross-tab storage events while consent is unaccepted or suspended until consent is accepted', async () => {
    let consented = false
    const { files, fetch, store, dispatchStorage } = setupWebTab({
      consentAccepted: () => consented,
    })
    try {
      await store.restoreCredentials()
      expect(fetch).not.toHaveBeenCalled()

      // Cross-tab pairing while consent is NOT accepted must update state without connecting
      files.set(REMOTE_PROFILE_STORAGE_KEY, JSON.stringify(profile))
      files.set(PREFERENCES_STORAGE_KEY, JSON.stringify({ runtimeMode: 'remote', usePairedRemote: true, theme: 'dark' }))
      dispatchStorage(REMOTE_PROFILE_STORAGE_KEY)
      dispatchStorage(PREFERENCES_STORAGE_KEY)

      await vi.waitFor(() => expect(store.snapshot().remoteProfile).toMatchObject({ deviceId: profile.deviceId }))
      expect(store.snapshot().preferences.theme).toBe('dark')
      expect(store.snapshot().connection).toMatchObject({ serverUrl: '', bearerToken: '' })
      expect(fetch).not.toHaveBeenCalled()

      // Accepting consent restores and connects
      consented = true
      await store.restoreCredentials()
      expect(store.snapshot().connection).toMatchObject({ serverUrl: url, bearerToken: paired.bearerToken })
      expect(fetch).toHaveBeenCalled()

      // Suspend for consent, then receive another cross-tab profile update while suspended -> must NOT connect
      consented = false
      await store.suspendForConsent()
      const callsAfterSuspend = fetch.mock.calls.length
      const nextProfile: RemoteProfileSecret = { ...profile, deviceId: 'device-2', bearer: 'token-2' }
      files.set(REMOTE_PROFILE_STORAGE_KEY, JSON.stringify(nextProfile))
      dispatchStorage(REMOTE_PROFILE_STORAGE_KEY)

      await vi.waitFor(() => expect(store.snapshot().remoteProfile).toMatchObject({ deviceId: 'device-2' }))
      expect(store.snapshot().connection).toMatchObject({ serverUrl: '', bearerToken: '' })
      expect(fetch.mock.calls.length).toBe(callsAfterSuspend)
    } finally {
      store.dispose()
    }
  })
})
