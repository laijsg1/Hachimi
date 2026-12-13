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

  it('ambientStore clears 409 conflict on manual retry, revision bump, or clearConflict while keeping it during immediate post-409 sync', async () => {
    let getCalls = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path === '/api/ambient') {
        getCalls += 1
        return new Response(JSON.stringify({ activeHours: '全天', grants: [], watches: [] }), { status: 200 })
      }
      if (init?.method === 'PATCH') {
        return new Response(JSON.stringify({ error: 'conflict' }), { status: 409 })
      }
      return new Response('{}', { status: 404 })
    }))

    const store = ambientStore('http://127.0.0.1:9996', 'tok-conflict')
    const unsub = store.subscribe(() => {})
    store.observe(true, 1)
    await vi.waitFor(() => expect(getCalls).toBe(1))

    // Trigger 409 conflict -> immediate reconciliation GET preserves conflict banner
    await store.run((api) => api.ambientGrant('11111111-1111-4111-8111-111111111111', { grantGeneration: 1, action: 'pause' }))
    await vi.waitFor(() => expect(getCalls).toBe(2))
    expect(store.getSnapshot().conflict).toBe(true)

    // Manual retry clears conflict and refreshes
    store.retry()
    expect(store.getSnapshot().conflict).toBe(false)
    await vi.waitFor(() => expect(getCalls).toBe(3))
    expect(store.getSnapshot().conflict).toBe(false)

    // Subsequent revision bump clears stale conflict
    await store.run((api) => api.ambientGrant('11111111-1111-4111-8111-111111111111', { grantGeneration: 1, action: 'pause' }))
    await vi.waitFor(() => expect(getCalls).toBe(4))
    expect(store.getSnapshot().conflict).toBe(true)
    store.observe(true, 2)
    await vi.waitFor(() => expect(getCalls).toBe(5))
    expect(store.getSnapshot().conflict).toBe(false)

    // clearConflict clears stale conflict on panel mount
    await store.run((api) => api.ambientGrant('11111111-1111-4111-8111-111111111111', { grantGeneration: 1, action: 'pause' }))
    await vi.waitFor(() => expect(getCalls).toBe(6))
    expect(store.getSnapshot().conflict).toBe(true)
    store.clearConflict()
    expect(store.getSnapshot().conflict).toBe(false)
    unsub()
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
