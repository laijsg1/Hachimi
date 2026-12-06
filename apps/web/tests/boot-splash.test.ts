import type { PrimaryBootstrap } from '@hachimi/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { syncI18nFromEnvironment } from '../src/framework/i18n/index.ts'
import type { DesktopRuntime, RemoteProfileSecret } from '../src/framework/native/desktop-runtime.ts'
import { createConversationStore } from '../src/framework/sync/conversation-store.ts'
import { startWsClient } from '../src/framework/sync/ws-client.ts'

vi.mock('../src/framework/sync/ws-client.ts', () => ({
  startWsClient: vi.fn(() => ({ reconnect: vi.fn() })),
}))

const origin = 'https://gateway.example.test'
const profile: RemoteProfileSecret = {
  origin, label: 'Mac', deviceId: 'dev-1', bearer: 'synthetic-token', role: 'owner',
}

const bootstrapPayload: PrimaryBootstrap = {
  session: { id: 'sess-1', title: 'Primary', createdAtMs: 1, updatedAtMs: 1 },
  tailMessages: [],
  syncedSeq: 0,
  oldestLoadedSeq: 0,
  activeTasks: [],
  activeTasksTotal: 0,
  pendingPermissions: [],
  pendingReceipts: [],
  memoryRevision: 1,
  config: {
    routingMode: 'auto',
    model: null,
    thoughtLevel: null,
    modelConfig: null,
    thoughtLevelConfig: null,
    providerVersion: null,
  },
}

const capabilitiesPayload = {
  desktopEnabled: false,
  desktopAutomationEnabled: false,
  attachmentsEnabled: true,
  voiceBrowserHint: true,
  physicalWorkerSlots: 1,
  modelConfig: null,
  thoughtLevelConfig: null,
  routerModelCoordinationEnabled: false,
  memoryEnabled: true,
  vaultStatus: 'unconfigured',
  protocolVersions: [1, 2],
}

function setupStore(options: {
  isDesktop?: boolean
  runtimeMode?: 'local' | 'remote'
  remoteProfile?: RemoteProfileSecret | null
  readRemoteProfileImpl?: () => Promise<RemoteProfileSecret | null>
  startLocalGatewayImpl?: () => Promise<never>
  bootstrapPromise?: Promise<Response>
} = {}) {
  const storage = new Map<string, string>([['hachimi.language', 'zh-CN']])
  if (options.runtimeMode) {
    storage.set('hachimi.preferences', JSON.stringify({ runtimeMode: options.runtimeMode }))
  }
  if (options.remoteProfile && !options.isDesktop) {
    storage.set('hachimi.remote-profile', JSON.stringify(options.remoteProfile))
  }
  const desktop: DesktopRuntime = {
    isDesktop: options.isDesktop ?? false,
    startLocalGateway: vi.fn(options.startLocalGatewayImpl ?? (async () => { throw new Error('unexpected local start') })),
    stopLocalGateway: vi.fn(async () => undefined),
    getLocalGatewayStatus: vi.fn(async () => null),
    readRemoteProfile: vi.fn(options.readRemoteProfileImpl ?? (async () => options.remoteProfile ?? null)),
    writeRemoteProfile: vi.fn(async () => undefined),
    deleteRemoteProfile: vi.fn(async () => undefined),
    openExternalUrl: vi.fn(async () => undefined),
  }
  vi.stubGlobal('__HACHIMI_DESKTOP_RUNTIME__', desktop)
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value) },
    removeItem: (key: string) => { storage.delete(key) },
  })
  syncI18nFromEnvironment()
  vi.stubGlobal('document', new EventTarget())
  vi.stubGlobal('window', new EventTarget())
  let bootstrapCalls = 0
  vi.stubGlobal('fetch', vi.fn((target: string | URL) => {
    const pathname = new URL(String(target)).pathname
    if (pathname === '/api/primary/bootstrap') {
      bootstrapCalls++
      if (bootstrapCalls === 1 && options.bootstrapPromise) return options.bootstrapPromise
      return Promise.resolve(Response.json(bootstrapPayload))
    }
    if (pathname === '/api/v2/capabilities') {
      return Promise.resolve(Response.json(capabilitiesPayload))
    }
    return Promise.resolve(new Response(null, { status: 404 }))
  }))
  return { desktop, store: createConversationStore(desktop) }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  syncI18nFromEnvironment()
  vi.clearAllMocks()
})

describe('boot splash & reconnect grace state', () => {
  it('stays booting while restoring credentials and settles immediately when unconfigured', async () => {
    const pendingProfile = Promise.withResolvers<RemoteProfileSecret | null>()
    const { store } = setupStore({
      isDesktop: true,
      runtimeMode: 'remote',
      readRemoteProfileImpl: () => pendingProfile.promise,
    })

    expect(store.snapshot().booting).toBe(true)
    const restoring = store.restoreCredentials()
    expect(store.snapshot().booting).toBe(true)

    pendingProfile.resolve(null)
    await restoring
    expect(store.snapshot()).toMatchObject({
      booting: false,
      status: 'unconfigured',
      reconnectingNotice: false,
    })
  })

  it('keeps booting until primary bootstrap + capabilities connect, then never re-splashes and applies 800ms grace', async () => {
    vi.useFakeTimers()
    const deferredBootstrap = Promise.withResolvers<Response>()
    const { store } = setupStore({
      remoteProfile: profile,
      bootstrapPromise: deferredBootstrap.promise,
    })

    expect(store.snapshot().booting).toBe(true)
    await store.restoreCredentials()
    expect(store.snapshot()).toMatchObject({ booting: true, status: 'reconnecting', reconnectingNotice: false })

    const wire = vi.mocked(startWsClient).mock.lastCall?.[0]
    expect(wire).toBeDefined()
    wire!.onStatus('connected')
    wire!.onOpen()
    expect(store.snapshot().booting).toBe(true)

    deferredBootstrap.resolve(Response.json(bootstrapPayload))
    await vi.waitFor(() => expect(store.snapshot().status).toBe('connected'))
    expect(store.snapshot()).toMatchObject({ booting: false, status: 'connected', reconnectingNotice: false })

    // Post-boot transient disconnect: 800ms visual grace before showing reconnecting notice, never flips booting back
    wire!.onStatus('reconnecting')
    expect(store.snapshot()).toMatchObject({ booting: false, status: 'reconnecting', reconnectingNotice: false })

    await vi.advanceTimersByTimeAsync(799)
    expect(store.snapshot().reconnectingNotice).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    expect(store.snapshot()).toMatchObject({ booting: false, status: 'reconnecting', reconnectingNotice: true })

    // Quick reconnect resets reconnectingNotice
    wire!.onStatus('connected')
    wire!.onOpen()
    await vi.waitFor(() => expect(store.snapshot().status).toBe('connected'))
    expect(store.snapshot().reconnectingNotice).toBe(false)
    await store.unpairRemote()
  })

  it('settles booting after 6000ms fallback timeout and still connects seamlessly afterward', async () => {
    vi.useFakeTimers()
    const { store } = setupStore({ remoteProfile: profile })

    await store.restoreCredentials()
    expect(store.snapshot().booting).toBe(true)

    await vi.advanceTimersByTimeAsync(5999)
    expect(store.snapshot().booting).toBe(true)

    await vi.advanceTimersByTimeAsync(1)
    expect(store.snapshot()).toMatchObject({ booting: false, status: 'reconnecting', reconnectingNotice: true })

    // Late WS connect still completes seamlessly
    const wire = vi.mocked(startWsClient).mock.lastCall?.[0]
    wire!.onStatus('connected')
    wire!.onOpen()
    await vi.waitFor(() => expect(store.snapshot().status).toBe('connected'))
    expect(store.snapshot()).toMatchObject({ booting: false, status: 'connected', reconnectingNotice: false })
    await store.unpairRemote()
  })

  it('settles booting immediately on localGatewayError, credential read error, or authRevoked', async () => {
    const { store: localStore } = setupStore({
      isDesktop: true,
      runtimeMode: 'local',
      startLocalGatewayImpl: async () => { throw new Error('启动失败') },
    })
    await localStore.restoreCredentials()
    expect(localStore.snapshot()).toMatchObject({
      booting: false,
      localGateway: { error: '启动失败' },
    })

    const { store: errorStore } = setupStore({
      isDesktop: true,
      runtimeMode: 'remote',
      readRemoteProfileImpl: async () => { throw new Error('keychain locked') },
    })
    await errorStore.restoreCredentials()
    expect(errorStore.snapshot()).toMatchObject({
      booting: false,
      error: '无法恢复连接，请检查网关设置和系统钥匙串',
    })

    const { store: revokedStore } = setupStore({
      remoteProfile: profile,
      bootstrapPromise: Promise.resolve(new Response(null, { status: 401 })),
    })
    await revokedStore.restoreCredentials()
    const wire = vi.mocked(startWsClient).mock.lastCall?.[0]
    wire!.onStatus('connected')
    wire!.onOpen()
    await vi.waitFor(() => expect(revokedStore.snapshot().authRevoked).toBe(true))
    expect(revokedStore.snapshot().booting).toBe(false)
  })
})
