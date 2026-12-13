// @vitest-environment happy-dom
import { StrictMode, act, createElement, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockDevicesState = vi.hoisted(() => ({
  devices: [] as Array<{ id: string; name: string; role: 'owner' | 'device'; lastSeenAtMs: number; current: boolean }>,
}))

vi.mock('../src/framework/sync/use-devices.ts', () => ({
  useDevices: () => ({
    devices: mockDevicesState.devices,
    pairingCode: null,
    creatingPairing: false,
    revokingId: null,
    error: '',
    refresh: vi.fn(),
    createPairing: vi.fn(),
    clearPairingCode: vi.fn(),
    revoke: vi.fn(),
  }),
}))

import { Drawer } from '../src/framework/components/Drawer.tsx'
import { useMountedRef, useScrollIntoView } from '../src/framework/components/use-scroll-into-view.ts'
import {
  LANGUAGE_STORAGE_KEY, setLanguagePreference, syncI18nFromEnvironment,
} from '../src/framework/i18n/index.ts'
import { ambientStore } from '../src/framework/sync/ambient-store.ts'
import { useApps } from '../src/framework/sync/use-apps.ts'
import { useComposioCatalog } from '../src/framework/sync/use-composio-catalog.ts'
import { useVault } from '../src/framework/sync/use-vault.ts'
import { AmbientInviteCard } from '../src/product/AmbientInviteCard.tsx'
import { AmbientWatchesSection } from '../src/product/AmbientWatchesSection.tsx'
import { PairingDevicesSection } from '../src/product/PairingDevicesSection.tsx'

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.setItem(LANGUAGE_STORAGE_KEY, 'zh-CN')
  syncI18nFromEnvironment()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.removeItem(LANGUAGE_STORAGE_KEY)
  syncI18nFromEnvironment()
  document.body.innerHTML = ''
})

describe('useMountedRef & useScrollIntoView', () => {
  it('restores mountedRef.current = true after StrictMode remount and respects prefers-reduced-motion', async () => {
    let latestMountedRef: { current: boolean } | undefined
    const scrollIntoView = vi.fn()
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })))

    function Probe() {
      const mountedRef = useMountedRef()
      const ref = useScrollIntoView<HTMLDivElement>(true)
      useEffect(() => {
        latestMountedRef = mountedRef
      }, [mountedRef])
      return createElement('div', {
        ref: (el: HTMLDivElement | null) => {
          if (el) el.scrollIntoView = scrollIntoView
          ref.current = el
        },
      }, 'probe')
    }

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(StrictMode, null, createElement(Probe)))
    })
    expect(latestMountedRef?.current).toBe(true)
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', behavior: 'auto' })
    await act(async () => { root.unmount() })
    expect(latestMountedRef?.current).toBe(false)
    host.remove()
  })
})

describe('BUG-34: PairingDevicesSection device name localization', () => {
  it('localizes 当前设备 / This Device only when current === true, localizes Mac 桌面端 / Mac Desktop, and preserves custom names', async () => {
    mockDevicesState.devices = [
      { id: 'd1', name: ' 当前设备 ', role: 'owner', lastSeenAtMs: Date.now(), current: true },
      { id: 'd2', name: '当前设备', role: 'device', lastSeenAtMs: Date.now(), current: false },
      { id: 'd3', name: ' Mac 桌面端 ', role: 'device', lastSeenAtMs: Date.now(), current: false },
      { id: 'd4', name: 'Work MacBook', role: 'owner', lastSeenAtMs: Date.now(), current: true },
      { id: 'd5', name: 'This Device', role: 'owner', lastSeenAtMs: Date.now(), current: true },
    ]

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)

    await act(async () => { setLanguagePreference('en') })
    await act(async () => {
      root.render(createElement(PairingDevicesSection, {
        connection: { serverUrl: 'https://mac.local:8787', bearerToken: 'tok' },
        localGateway: { running: false, allowLan: false, lanOrigin: null, tailscaleOrigin: null, tailscale: null, agyPath: null, error: null },
        localMode: false,
        remoteOwner: true,
      }))
    })

    const enItems = Array.from(host.querySelectorAll('li'))
    // d1: current === true & '当前设备' -> 'This Device', badge deduplicated, aria-label localized
    expect(enItems[0]!.textContent).toContain('This Device')
    expect(enItems[0]!.querySelectorAll('.settings-badge')).toHaveLength(0)
    expect(enItems[0]!.querySelector('button[aria-label="Revoke This Device"]')).not.toBeNull()
    // d2: current === false & '当前设备' -> remains '当前设备' (never mislabeled 'This Device')
    expect(enItems[1]!.textContent).toContain('当前设备')
    expect(enItems[1]!.textContent).not.toContain('This Device')
    // d3: 'Mac 桌面端' -> 'Mac Desktop'
    expect(enItems[2]!.textContent).toContain('Mac Desktop')
    // d4: custom name preserved + badge shown
    expect(enItems[3]!.textContent).toContain('Work MacBook')
    expect(enItems[3]!.querySelectorAll('.settings-badge')).toHaveLength(1)

    // Switch back to zh-CN: d5 ('This Device', current: true) -> '当前设备'
    await act(async () => { setLanguagePreference('zh-CN') })
    const zhItems = Array.from(host.querySelectorAll('li'))
    expect(zhItems[4]!.textContent).toContain('当前设备')
    expect(zhItems[4]!.querySelectorAll('.settings-badge')).toHaveLength(0)
    expect(zhItems[4]!.querySelector('button[aria-label="撤销 当前设备"]')).not.toBeNull()

    await act(async () => { root.unmount() })
    host.remove()
  })
})

describe('BUG-37: useComposioCatalog clears toolkits on failure and prefers cached empty query over stale search', () => {
  it('returns empty toolkits with error on 502, retries via retry(), and falls back to cached empty catalog on clear', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      const q = url.searchParams.get('q')
      if (q === '') {
        return new Response(JSON.stringify({ toolkits: [{ slug: 'github', name: 'GitHub', managedAuth: true }] }), { status: 200 })
      }
      if (q === 'fail') {
        return new Response(JSON.stringify({ error: 'apps_composio_broker_failed' }), { status: 502 })
      }
      return new Response(JSON.stringify({ toolkits: [{ slug: 'asana', name: 'Asana', managedAuth: true }] }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const onFail = vi.fn()
    const connection = { serverUrl: 'http://127.0.0.1:9999', bearerToken: 'tok' }
    let latest!: ReturnType<typeof useComposioCatalog>
    function Harness() {
      latest = useComposioCatalog(connection, true, 0, onFail)
      return null
    }
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    await act(async () => { root.render(createElement(Harness)) })
    await vi.waitFor(() => {
      expect(latest.pending).toBe(false)
      expect(latest.toolkits.map((t) => t.slug)).toEqual(['github'])
    })
    expect(latest.failed).toBe(false)

    // Search 'fail' -> fails with 502 -> toolkits must be cleared []
    await act(async () => { latest.setQuery('fail') })
    await vi.waitFor(() => {
      expect(latest.failed).toBe(true)
    })
    expect(latest.toolkits).toEqual([])
    expect(latest.error).toContain('Composio')

    // Clear search back to '' -> immediately shows cached ['github'] instead of stale []
    await act(async () => { latest.setQuery('') })
    expect(latest.toolkits.map((t) => t.slug)).toEqual(['github'])

    await vi.waitFor(() => {
      expect(latest.pending).toBe(false)
    })
    const beforeCalls = fetchMock.mock.calls.length
    await act(async () => { latest.retry() })
    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.length).toBeGreaterThan(beforeCalls)
    })

    await act(async () => { root.unmount() })
    host.remove()
  })

  it('preserves refresh=true on retry() under React StrictMode', async () => {
    const requested: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      requested.push(url.searchParams.toString())
      return new Response(JSON.stringify({ toolkits: [{ slug: 'github', name: 'GitHub', managedAuth: true }] }), { status: 200 })
    }))

    const onFail = vi.fn()
    const connection = { serverUrl: 'http://127.0.0.1:9996', bearerToken: 'tok' }
    let latest!: ReturnType<typeof useComposioCatalog>
    function Harness() {
      latest = useComposioCatalog(connection, true, 0, onFail)
      return null
    }
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    await act(async () => { root.render(createElement(StrictMode, null, createElement(Harness))) })
    await vi.waitFor(() => {
      expect(latest.pending).toBe(false)
    })

    requested.length = 0
    await act(async () => { latest.retry() })
    await vi.waitFor(() => {
      expect(requested.some((q) => q.includes('refresh=1'))).toBe(true)
    })

    await act(async () => { root.unmount() })
    host.remove()
  })
})

describe('BUG-09b: useVault, useApps, and ambientStore decouple write abort signals from view unmount and notify live views', () => {
  it('avoids redundant double readVault on self-initiated mutation', async () => {
    let entries = [{ id: '11111111-1111-4111-8111-111111111111', kind: 'login', label: 'A', username: 'u', hasTotp: false, version: 1, updatedAtMs: 1 }]
    let entryGetCount = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path === '/api/vault/status') return new Response(JSON.stringify({ status: 'ready', epoch: 1, records: [] }), { status: 200 })
      if (path === '/api/vault/entries' && (!init?.method || init.method === 'GET')) {
        entryGetCount++
        return new Response(JSON.stringify({ entries }), { status: 200 })
      }
      if (path === '/api/vault/templates') return new Response(JSON.stringify({ templates: [], budget: { bytes: 0, limit: 48000 } }), { status: 200 })
      if (init?.method === 'DELETE') {
        entries = []
        return new Response(null, { status: 204 })
      }
      return new Response('{}', { status: 404 })
    }))

    let model!: ReturnType<typeof useVault>
    const connection = { serverUrl: 'http://127.0.0.1:9995', bearerToken: 'tok' }
    function View() { model = useVault(connection, true); return null }

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    await act(async () => { root.render(createElement(View)) })
    await vi.waitFor(() => { expect(model.busy).toBe(false) })
    expect(entryGetCount).toBe(1)

    await act(async () => {
      await model.run((api) => api.deleteEntry('11111111-1111-4111-8111-111111111111'))
    })
    await vi.waitFor(() => { expect(model.data?.entries).toHaveLength(0) })
    expect(entryGetCount).toBe(2)

    await act(async () => { root.unmount() })
    host.remove()
  })

  it('queues refresh for newly mounted busy useApps view when an unmounted write finishes', async () => {
    let accounts = [{ id: '22222222-2222-4222-8222-222222222222', label: 'Draft GitHub', toolkit: 'github', status: 'draft', tools: [] }]
    const deleteGate = Promise.withResolvers<void>()
    const viewBReadGate = Promise.withResolvers<void>()
    let mountCount = 0

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path === '/api/apps/composio' && (!init?.method || init.method === 'GET')) {
        if (mountCount === 2) {
          mountCount++
          const snapshot = accounts
          await viewBReadGate.promise
          return new Response(JSON.stringify({
            configured: false, catalogUnlocked: false, managedBroker: false, firstToolkit: 'gmail',
            accounts: snapshot, budget: { bytes: 0, limit: 48000 },
          }), { status: 200 })
        }
        return new Response(JSON.stringify({
          configured: false, catalogUnlocked: false, managedBroker: false, firstToolkit: 'gmail',
          accounts, budget: { bytes: 0, limit: 48000 },
        }), { status: 200 })
      }
      if (path.startsWith('/api/apps/composio/accounts/') && init?.method === 'DELETE') {
        await deleteGate.promise
        accounts = []
        return new Response(null, { status: 204 })
      }
      return new Response('{}', { status: 404 })
    }))

    let modelA!: ReturnType<typeof useApps>
    let modelB!: ReturnType<typeof useApps>
    const connection = { serverUrl: 'http://127.0.0.1:9994', bearerToken: 'tok' }
    function ViewA() { modelA = useApps(connection, true, 0); return null }
    function ViewB() { modelB = useApps(connection, true, 0); return null }

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    mountCount = 1
    await act(async () => { root.render(createElement(ViewA)) })
    await vi.waitFor(() => { expect(modelA.busy).toBe(false); expect(modelA.data?.accounts).toHaveLength(1) })

    let delPromise!: Promise<unknown>
    await act(async () => {
      delPromise = modelA.run((api) => api.deleteAccount('22222222-2222-4222-8222-222222222222'))
    })

    // Mount ViewB while its own initial read is still busy, then finish ViewA's DELETE BEFORE ViewB's initial read resolves!
    mountCount = 2
    await act(async () => { root.render(createElement(ViewB)) })
    expect(modelB.busy).toBe(true)

    await act(async () => {
      deleteGate.resolve()
      await delPromise
    })
    viewBReadGate.resolve()

    await vi.waitFor(() => {
      expect(modelB.busy).toBe(false)
      expect(modelB.data?.accounts).toHaveLength(0)
    })

    await act(async () => { root.unmount() })
    host.remove()
  })
  it('completes delayed DELETE after old useVault unmounts and triggers refresh on newly mounted useVault', async () => {
    let entries = [{ id: '11111111-1111-4111-8111-111111111111', kind: 'login', label: 'A', username: 'u', hasTotp: false, version: 1, updatedAtMs: 1 }]
    const gate = Promise.withResolvers<void>()
    let deleteAborted = false
    const onUnauthorized = vi.fn()

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path === '/api/vault/status') return new Response(JSON.stringify({ status: 'ready', epoch: 1, records: [] }), { status: 200 })
      if (path === '/api/vault/entries' && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ entries }), { status: 200 })
      }
      if (path === '/api/vault/templates') return new Response(JSON.stringify({ templates: [], budget: { bytes: 0, limit: 48000 } }), { status: 200 })
      if (init?.method === 'DELETE') {
        init.signal?.addEventListener('abort', () => { deleteAborted = true })
        await gate.promise
        entries = []
        return new Response(null, { status: 204 })
      }
      return new Response('{}', { status: 404 })
    }))

    let modelA!: ReturnType<typeof useVault>
    let modelB!: ReturnType<typeof useVault>
    const connection = { serverUrl: 'http://127.0.0.1:9998', bearerToken: 'tok', onUnauthorized }
    function ViewA() {
      modelA = useVault(connection, true)
      return null
    }
    function ViewB() {
      modelB = useVault(connection, true)
      return null
    }

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    await act(async () => { root.render(createElement(ViewA)) })
    await vi.waitFor(() => {
      expect(modelA.busy).toBe(false)
      expect(modelA.data?.entries).toHaveLength(1)
    })

    // Start delayed DELETE, then unmount ViewA and mount ViewB BEFORE DELETE resolves!
    let deletePromise!: Promise<unknown>
    await act(async () => {
      deletePromise = modelA.run((api) => api.deleteEntry('11111111-1111-4111-8111-111111111111'))
    })
    await act(async () => { root.render(createElement(ViewB)) })
    await vi.waitFor(() => {
      expect(modelB.busy).toBe(false)
      expect(modelB.data?.entries).toHaveLength(1)
    })
    expect(deleteAborted).toBe(false)

    // Complete DELETE; ViewB must be notified and refresh to 0 entries!
    await act(async () => {
      gate.resolve()
      await deletePromise
    })
    await vi.waitFor(() => {
      expect(modelB.data?.entries).toHaveLength(0)
    })
    expect(deleteAborted).toBe(false)

    await act(async () => { root.unmount() })
    host.remove()
  })

  it('ambientStore does not abort PATCH when disconnect() runs', async () => {
    const gate = Promise.withResolvers<void>()
    let patchAborted = false
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path === '/api/ambient') {
        return new Response(JSON.stringify({ activeHours: '全天', grants: [], watches: [] }), { status: 200 })
      }
      if (init?.method === 'PATCH') {
        init.signal?.addEventListener('abort', () => { patchAborted = true })
        await gate.promise
        return new Response(null, { status: 204 })
      }
      return new Response('{}', { status: 404 })
    }))

    const store = ambientStore('http://127.0.0.1:9997', 'tok')
    const unsub = store.subscribe(() => {})
    store.observe(true, 1)
    let write!: Promise<void>
    await act(async () => {
      write = store.run((api) => api.ambientGrant('11111111-1111-4111-8111-111111111111', { grantGeneration: 1, action: 'pause' }))
    })
    // Disconnect while PATCH is in flight
    store.observe(false, 1)
    expect(patchAborted).toBe(false)
    gate.resolve()
    await write
    expect(patchAborted).toBe(false)
    unsub()
  })

  it('ambientStore preserves a newer 409 when an older revision GET finishes after it and runs a fresh reconciliation GET', async () => {
    const getGates: Array<PromiseWithResolvers<string>> = []
    const patchGate = Promise.withResolvers<Response>()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path === '/api/ambient') {
        const gate = Promise.withResolvers<string>()
        getGates.push(gate)
        const label = await gate.promise
        return new Response(JSON.stringify({ activeHours: label, grants: [], watches: [] }), { status: 200 })
      }
      if (init?.method === 'PATCH') {
        return patchGate.promise
      }
      return new Response('{}', { status: 404 })
    }))

    const store = ambientStore('http://127.0.0.1:9996', 'tok-race-get-409')
    const unsub = store.subscribe(() => {})
    store.observe(true, 1)
    await vi.waitFor(() => expect(getGates).toHaveLength(1))
    getGates[0]!.resolve('snap-1')
    await vi.waitFor(() => expect(store.getSnapshot().data?.activeHours).toBe('snap-1'))

    // 1. Start PATCH at revision 1
    const write = store.run(
      (api) => api.ambientGrant('11111111-1111-4111-8111-111111111111', { grantGeneration: 1, action: 'pause' }),
      { surface: 'apps', targetId: '11111111-1111-4111-8111-111111111111' },
    )
    // 2. Concurrent revision 2 starts a background GET while PATCH is still in flight
    store.observe(true, 2)
    await vi.waitFor(() => expect(getGates).toHaveLength(2))
    // 3. PATCH rejects with 409 while the rev-2 GET is still in flight
    patchGate.resolve(new Response(JSON.stringify({ error: 'conflict' }), { status: 409 }))
    await write
    expect(store.getSnapshot().conflict).toBe(true)
    expect(store.getSnapshot().feedbackByKey['apps:11111111-1111-4111-8111-111111111111']).toMatchObject({ kind: 'conflict', surface: 'apps' })

    // 4. Older rev-2 GET finishes -> MUST NOT erase the newer 409, AND a fresh post-409 reconciliation GET must follow
    getGates[1]!.resolve('snap-2-stale')
    await vi.waitFor(() => expect(store.getSnapshot().data?.activeHours).toBe('snap-2-stale'))
    expect(store.getSnapshot().conflict).toBe(true)

    await vi.waitFor(() => expect(getGates).toHaveLength(3))
    getGates[2]!.resolve('snap-3-reconciled')
    await vi.waitFor(() => expect(store.getSnapshot().data?.activeHours).toBe('snap-3-reconciled'))
    expect(store.getSnapshot().conflict).toBe(true)

    // Explicit user retry clears 'apps' conflict and fetches fresh snapshot
    store.retry('apps')
    expect(store.getSnapshot().conflict).toBe(false)
    await vi.waitFor(() => expect(getGates).toHaveLength(4))
    getGates[3]!.resolve('snap-4-retried')
    await vi.waitFor(() => expect(store.getSnapshot().data?.activeHours).toBe('snap-4-retried'))
    expect(store.getSnapshot().conflict).toBe(false)
    unsub()
  })

  it('unmounted store write completion refreshes the live store via refresh() without clearing its active 409 conflict', async () => {
    const patchAGate = Promise.withResolvers<Response>()
    const patchBGate = Promise.withResolvers<Response>()
    let patchCount = 0
    let getCount = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path === '/api/ambient') {
        getCount += 1
        return new Response(JSON.stringify({ activeHours: `snap-${getCount}`, grants: [], watches: [] }), { status: 200 })
      }
      if (init?.method === 'PATCH') {
        patchCount += 1
        return patchCount === 1 ? patchAGate.promise : patchBGate.promise
      }
      return new Response('{}', { status: 404 })
    }))

    // Store A starts PATCH and then unmounts (removed from registry on microtask)
    const storeA = ambientStore('http://127.0.0.1:9995', 'tok-two-stores')
    const unsubA = storeA.subscribe(() => {})
    storeA.observe(true, 1)
    await vi.waitFor(() => expect(storeA.getSnapshot().data?.activeHours).toBe('snap-1'))
    const writeA = storeA.run(
      (api) => api.ambientGrant('11111111-1111-4111-8111-111111111111', { grantGeneration: 1, action: 'pause' }),
      { surface: 'apps', targetId: '11111111-1111-4111-8111-111111111111' },
    )
    unsubA()
    await Promise.resolve()

    // Store B is created for the same connection and receives a 409
    const storeB = ambientStore('http://127.0.0.1:9995', 'tok-two-stores')
    expect(storeB).not.toBe(storeA)
    const unsubB = storeB.subscribe(() => {})
    storeB.observe(true, 1)
    await vi.waitFor(() => expect(storeB.getSnapshot().data?.activeHours).toBe('snap-2'))
    const writeB = storeB.run(
      (api) => api.ambientGrant('22222222-2222-4222-8222-222222222222', { grantGeneration: 1, action: 'pause' }),
      { surface: 'apps', targetId: '22222222-2222-4222-8222-222222222222' },
    )
    patchBGate.resolve(new Response(JSON.stringify({ error: 'conflict' }), { status: 409 }))
    await writeB
    await vi.waitFor(() => expect(storeB.getSnapshot().data?.activeHours).toBe('snap-3'))
    expect(storeB.getSnapshot().conflict).toBe(true)

    // Store A's late PATCH succeeds -> must refresh Store B's data WITHOUT clearing Store B's conflict!
    patchAGate.resolve(new Response(null, { status: 204 }))
    await writeA
    await vi.waitFor(() => expect(storeB.getSnapshot().data?.activeHours).toBe('snap-4'))
    expect(storeB.getSnapshot().conflict).toBe(true)
    unsubB()
  })

  it('enforces opId/connGen write ownership across reconnect so pre-disconnect PATCH never releases busy or overwrites newer feedback', async () => {
    const patchGates: Array<PromiseWithResolvers<Response>> = []
    let getCount = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path === '/api/ambient') {
        getCount += 1
        return new Response(JSON.stringify({ activeHours: `snap-${getCount}`, grants: [], watches: [] }), { status: 200 })
      }
      if (init?.method === 'PATCH') {
        const gate = Promise.withResolvers<Response>()
        patchGates.push(gate)
        return gate.promise
      }
      return new Response('{}', { status: 404 })
    }))

    const store = ambientStore('http://127.0.0.1:9992', 'tok-op-owner')
    const unsub = store.subscribe(() => {})
    store.observe(true, 1)
    await vi.waitFor(() => expect(store.getSnapshot().data?.activeHours).toBe('snap-1'))

    // Start PATCH A before disconnect
    const writeA = store.run(
      (api) => api.ambientGrant('11111111-1111-4111-8111-111111111111', { grantGeneration: 1, action: 'pause' }),
      { surface: 'apps', targetId: '11111111-1111-4111-8111-111111111111' },
    )
    await vi.waitFor(() => expect(patchGates).toHaveLength(1))
    expect(store.getSnapshot().busy).toBe(true)

    // Disconnect and reconnect -> busy resets, allowing PATCH B to start
    store.observe(false, 1)
    expect(store.getSnapshot().busy).toBe(false)
    store.observe(true, 1)
    const writeB = store.run(
      (api) => api.ambientGrant('22222222-2222-4222-8222-222222222222', { grantGeneration: 1, action: 'pause' }),
      { surface: 'apps', targetId: '22222222-2222-4222-8222-222222222222' },
    )
    await vi.waitFor(() => expect(patchGates).toHaveLength(2))
    expect(store.getSnapshot().busy).toBe(true)

    // Pre-disconnect PATCH A completes while PATCH B is still pending -> MUST NOT release busy!
    patchGates[0]!.resolve(new Response(null, { status: 204 }))
    await writeA
    expect(store.getSnapshot().busy).toBe(true)

    // Attempt PATCH C while PATCH B is still pending -> MUST be rejected (not sent)
    await store.run(
      (api) => api.ambientGrant('33333333-3333-4333-8333-333333333333', { grantGeneration: 1, action: 'pause' }),
      { surface: 'apps', targetId: '33333333-3333-4333-8333-333333333333' },
    )
    expect(patchGates).toHaveLength(2)

    // Now PATCH B fails with 409 -> releases busy and publishes B's feedback
    patchGates[1]!.resolve(new Response(JSON.stringify({ error: 'conflict' }), { status: 409 }))
    await writeB
    expect(store.getSnapshot().busy).toBe(false)
    expect(store.getSnapshot().feedbackByKey['apps:22222222-2222-4222-8222-222222222222']).toMatchObject({ kind: 'conflict' })
    expect(store.getSnapshot().feedbackByKey['apps:11111111-1111-4111-8111-111111111111']).toBeUndefined()
    unsub()
  })

  it('disconnect + reconnect clears pre-disconnect conflict on fresh snapshot while preserving a post-reconnect conflict arriving before reconnect GET finishes', async () => {
    const getGates: Array<PromiseWithResolvers<string>> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path === '/api/ambient') {
        const gate = Promise.withResolvers<string>()
        getGates.push(gate)
        const label = await gate.promise
        return new Response(JSON.stringify({ activeHours: label, grants: [], watches: [] }), { status: 200 })
      }
      if (init?.method === 'PATCH') {
        return new Response(JSON.stringify({ error: 'conflict' }), { status: 409 })
      }
      return new Response('{}', { status: 404 })
    }))

    const store = ambientStore('http://127.0.0.1:9994', 'tok-reconnect')
    const unsub = store.subscribe(() => {})
    store.observe(true, 1)
    await vi.waitFor(() => expect(getGates).toHaveLength(1))
    getGates[0]!.resolve('before-disconnect')
    await vi.waitFor(() => expect(store.getSnapshot().data?.activeHours).toBe('before-disconnect'))

    // Pre-disconnect conflict on target A
    await store.run(
      (api) => api.ambientGrant('11111111-1111-4111-8111-111111111111', { grantGeneration: 1, action: 'pause' }),
      { surface: 'apps', targetId: '11111111-1111-4111-8111-111111111111' },
    )
    await vi.waitFor(() => expect(getGates).toHaveLength(2))
    getGates[1]!.resolve('after-409')
    await vi.waitFor(() => expect(store.getSnapshot().data?.activeHours).toBe('after-409'))
    expect(store.getSnapshot().feedbackByKey['apps:11111111-1111-4111-8111-111111111111']).toBeDefined()

    // Disconnect then reconnect -> reconnect GET #3 starts and stays pending
    store.observe(false, 1)
    store.observe(true, 1)
    await vi.waitFor(() => expect(getGates).toHaveLength(3))

    // BEFORE reconnect GET #3 completes, trigger a brand-new post-reconnect 409 on target B
    await store.run(
      (api) => api.ambientGrant('22222222-2222-4222-8222-222222222222', { grantGeneration: 1, action: 'pause' }),
      { surface: 'apps', targetId: '22222222-2222-4222-8222-222222222222' },
    )
    expect(store.getSnapshot().feedbackByKey['apps:22222222-2222-4222-8222-222222222222']).toBeDefined()

    // Now reconnect GET #3 finishes -> clears pre-disconnect target A ONLY, preserving post-reconnect target B!
    getGates[2]!.resolve('after-reconnect')
    await vi.waitFor(() => expect(store.getSnapshot().data?.activeHours).toBe('after-reconnect'))
    expect(store.getSnapshot().feedbackByKey['apps:11111111-1111-4111-8111-111111111111']).toBeUndefined()
    expect(store.getSnapshot().feedbackByKey['apps:22222222-2222-4222-8222-222222222222']).toMatchObject({ kind: 'conflict' })
    expect(store.getSnapshot().conflict).toBe(true)

    // Drain follow-up reconciliation GET #4
    await vi.waitFor(() => expect(getGates).toHaveLength(4))
    getGates[3]!.resolve('post-reconnect-reconciled')
    await vi.waitFor(() => expect(store.getSnapshot().data?.activeHours).toBe('post-reconnect-reconciled'))
    expect(store.getSnapshot().feedbackByKey['apps:22222222-2222-4222-8222-222222222222']).toMatchObject({ kind: 'conflict' })
    unsub()
  })

  it('tracks independent Invite A/B failures, isolates replaced grantGeneration, and retains dismissible alert when reconciled grant disappears', async () => {
    let grants = [
      {
        id: '11111111-1111-4111-8111-111111111111',
        accountId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        connectorKind: 'composio' as const,
        label: 'Invite A',
        grantedReadTools: ['gmail_list'],
        enabled: false,
        grantGeneration: 1,
        lastSyncAtMs: null,
        lastStatus: 'invited' as 'invited' | 'revoked',
        intervalMs: 900_000,
        scopeHint: 'Inbox A',
        canRestrict: false,
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        accountId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        connectorKind: 'composio' as const,
        label: 'Invite B',
        grantedReadTools: ['gmail_list'],
        enabled: false,
        grantGeneration: 1,
        lastSyncAtMs: null,
        lastStatus: 'invited' as 'invited' | 'revoked',
        intervalMs: 900_000,
        scopeHint: 'Inbox B',
        canRestrict: false,
      },
    ]
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path === '/api/ambient') {
        return new Response(JSON.stringify({ activeHours: '全天', grants, watches: [] }), { status: 200 })
      }
      if (init?.method === 'PATCH') {
        return new Response(JSON.stringify({ error: 'conflict' }), { status: 409 })
      }
      return new Response('{}', { status: 404 })
    }))

    const connection = { serverUrl: 'http://127.0.0.1:9993', bearerToken: 'tok-scoped-invites' }
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)

    let setShowWatches!: (show: boolean) => void
    let setRev!: (rev: number) => void
    function Harness() {
      const [showWatches, setShow] = useState(false)
      const [rev, updateRev] = useState(1)
      setShowWatches = setShow
      setRev = updateRev
      return createElement('div', null,
        createElement(AmbientInviteCard, { connection, revision: rev, connected: true, viewingHistory: false }),
        showWatches ? createElement(AmbientWatchesSection, { connection, revision: rev, connected: true }) : null,
      )
    }

    await act(async () => { root.render(createElement(Harness)) })
    await vi.waitFor(() => {
      expect(host.querySelector('section[aria-label="Invite A 只读感知邀请"]')).not.toBeNull()
      expect(host.querySelector('section[aria-label="Invite B 只读感知邀请"]')).not.toBeNull()
    })

    const cardA = host.querySelector('section[aria-label="Invite A 只读感知邀请"]')!
    const cardB = host.querySelector('section[aria-label="Invite B 只读感知邀请"]')!
    const approveBtn = (card: Element) => [...card.querySelectorAll('button')]
      .find((btn) => btn.textContent?.includes('批准只读感知'))!
    // 1. Invite A receives 409 -> ONLY A alerts
    await act(async () => { approveBtn(cardA).click() })
    await vi.waitFor(() => expect(cardA.querySelector('[role="alert"]')?.textContent).toBe('操作未完成，请重试。'))
    expect(cardB.querySelector('[role="alert"]')).toBeNull()

    // 2. Invite B independently receives 409 -> BOTH A and B keep their alerts simultaneously!
    await act(async () => { approveBtn(cardB).click() })
    await vi.waitFor(() => expect(cardB.querySelector('[role="alert"]')?.textContent).toBe('操作未完成，请重试。'))
    expect(cardA.querySelector('[role="alert"]')?.textContent).toBe('操作未完成，请重试。')

    // 3. Mounting AmbientWatchesSection (Settings) neither displays nor clears Invite A/B alerts
    await act(async () => { setShowWatches(true) })
    const watchesSection = host.querySelector('section[aria-labelledby="ambient-watches"]')!
    expect(watchesSection.querySelector('[role="alert"]')).toBeNull()
    expect(cardA.querySelector('[role="alert"]')?.textContent).toBe('操作未完成，请重试。')
    expect(cardB.querySelector('[role="alert"]')?.textContent).toBe('操作未完成，请重试。')

    // 4. Reconciliation replaces Invite A with newer grantGeneration=2 AND revokes Invite B:
    //    - Replacement Invite A (gen 2) MUST NOT inherit gen 1's inline error!
    //    - Orphaned gen-1 notices for Invite A & revoked Invite B remain visible as dismissible alerts!
    grants = [
      { ...grants[0]!, grantGeneration: 2, lastStatus: 'invited' },
      { ...grants[1]!, lastStatus: 'revoked' },
    ]
    await act(async () => { setRev(2) })
    await vi.waitFor(() => expect(host.querySelector('section[aria-label="Invite B 只读感知邀请"]')).toBeNull())
    const replacedCardA = host.querySelector('section[aria-label="Invite A 只读感知邀请"]')!
    expect(replacedCardA.querySelector('[role="alert"]')).toBeNull()
    const orphanAlerts = [...host.querySelectorAll('div[role="alert"]')]
    expect(orphanAlerts.some((el) => el.textContent?.includes('Invite B'))).toBe(true)
    expect(orphanAlerts.some((el) => el.textContent?.includes('Invite A'))).toBe(true)

    // Dismiss all orphaned alerts cleanly
    for (const alert of orphanAlerts) {
      const closeBtn = alert.querySelector('button[aria-label="关闭"]') as HTMLButtonElement
      await act(async () => { closeBtn.click() })
    }
    expect(host.querySelectorAll('div[role="alert"]')).toHaveLength(0)

    await act(async () => { root.unmount() })
    host.remove()
  })
})

describe('BUG-41: Drawer backdrop pointer guard', () => {
  it('closes only when pointerdown and click both target the dialog backdrop', async () => {
    const onClose = vi.fn()
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    HTMLDialogElement.prototype.showModal ??= function () { this.open = true }
    HTMLDialogElement.prototype.close ??= function () { this.open = false }

    function Wrapper() {
      const [open] = useState(true)
      return open
        ? createElement(Drawer, { title: 'Vault', side: 'center', onClose, children: createElement('button', { type: 'button' }, 'Inner') })
        : null
    }

    await act(async () => { root.render(createElement(Wrapper)) })
    const dialog = host.querySelector('dialog')!
    const inner = host.querySelector('button:not(.drawer-close)')!

    // Cross-boundary: pointerdown on inner button, click on dialog -> must NOT close
    await act(async () => {
      inner.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      dialog.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(onClose).not.toHaveBeenCalled()

    // Genuine backdrop click: pointerdown on dialog (with isPrimary), click on dialog -> closes
    await act(async () => {
      const pd = new MouseEvent('pointerdown', { bubbles: true })
      Object.defineProperty(pd, 'isPrimary', { value: true })
      Object.defineProperty(pd, 'pointerId', { value: 1 })
      dialog.dispatchEvent(pd)
      dialog.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(onClose).toHaveBeenCalledTimes(1)

    await act(async () => { root.unmount() })
    host.remove()
  })
})
