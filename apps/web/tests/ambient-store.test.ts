// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setLanguagePreference } from '../src/framework/i18n/store.ts'
import { ambientStore } from '../src/framework/sync/ambient-store.ts'
import { AmbientWatchesSection } from '../src/product/AmbientWatchesSection.tsx'

function watchFixture(id: string, title: string) {
  return {
    id,
    sourceGrantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    kind: 'pain_point_watch' as const,
    title,
    entityKind: 'topic' as const,
    entityId: 'topic-1',
    queryTemplate: 'public_search' as const,
    resolvedPublicQuery: 'public query',
    approvalStatus: 'approved' as const,
    status: 'watching' as const,
    nextCheckAtMs: 1700000000000,
    lastCheckedAtMs: null,
    expiresAtMs: 1800000000000,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  setLanguagePreference('zh-CN')
  document.body.innerHTML = ''
})

describe('ambientStore post-mutation refresh busy lifecycle', () => {
  it('keeps busy true and AmbientWatchesSection buttons disabled/aria-busy until post-write GET commits, blocking double clicks', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const getGates: Array<PromiseWithResolvers<Response>> = []
    let deleteCount = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path === '/api/ambient') {
        const gate = Promise.withResolvers<Response>()
        getGates.push(gate)
        return gate.promise
      }
      if (init?.method === 'DELETE' && path.startsWith('/api/ambient/watches/')) {
        deleteCount += 1
        return new Response(null, { status: 204 })
      }
      return new Response('{}', { status: 404 })
    }))

    setLanguagePreference('zh-CN')
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const connection = { serverUrl: 'http://127.0.0.1:9981', bearerToken: 'tok-watch-busy' }

    await act(async () => {
      root.render(createElement(AmbientWatchesSection, { connection, connected: true, revision: 1 }))
    })
    await vi.waitFor(() => expect(getGates).toHaveLength(1))
    await act(async () => {
      getGates[0]!.resolve(new Response(JSON.stringify({
        activeHours: '全天',
        grants: [],
        watches: [watchFixture('11111111-1111-4111-8111-111111111111', 'Model Leaderboard Watch')],
      }), { status: 200 }))
    })
    await vi.waitFor(() => expect(host.textContent).toContain('Model Leaderboard Watch'))

    const dismissButton = () => [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('取消追踪'))
    expect(dismissButton()?.disabled).toBe(false)
    expect(dismissButton()?.getAttribute('aria-busy')).toBeNull()

    // Click dismiss: DELETE returns 204 immediately, but post-write GET #2 stays pending.
    await act(async () => {
      dismissButton()!.click()
    })
    await vi.waitFor(() => expect(getGates).toHaveLength(2))
    expect(deleteCount).toBe(1)
    expect(dismissButton()?.disabled).toBe(true)
    expect(dismissButton()?.getAttribute('aria-busy')).toBe('true')

    // Second click while post-write GET #2 is still in flight must be ignored (no second DELETE / 409).
    await act(async () => {
      dismissButton()!.click()
    })
    expect(deleteCount).toBe(1)

    // Commit post-write GET #2 -> watch disappears and busy clears.
    await act(async () => {
      getGates[1]!.resolve(new Response(JSON.stringify({
        activeHours: '全天',
        grants: [],
        watches: [],
      }), { status: 200 }))
    })
    await vi.waitFor(() => expect(host.textContent).not.toContain('Model Leaderboard Watch'))
    expect(ambientStore(connection.serverUrl, connection.bearerToken).getSnapshot().busy).toBe(false)

    await act(async () => { root.unmount() })
    host.remove()
  })

  it('waits for a new post-mutation GET even when mutation finishes during an older GET finalizer', async () => {
    const getGates: Array<PromiseWithResolvers<Response>> = []
    const deleteGate = Promise.withResolvers<Response>()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path === '/api/ambient') {
        const gate = Promise.withResolvers<Response>()
        getGates.push(gate)
        return gate.promise
      }
      if (init?.method === 'DELETE') return deleteGate.promise
      return new Response('{}', { status: 404 })
    }))

    const store = ambientStore('http://127.0.0.1:9982', 'tok-finalizer-race')
    const unsub = store.subscribe(() => {})
    store.observe(true, 1)
    await vi.waitFor(() => expect(getGates).toHaveLength(1))

    // Start mutation while GET #1 is still in flight.
    const watchId = '22222222-2222-4222-8222-222222222222'
    const write = store.run((api) => api.dismissWatch(watchId), { surface: 'watches', targetId: watchId })
    expect(store.getSnapshot().busy).toBe(true)

    // Resolve older GET #1 and DELETE concurrently so mutation finishes right as GET #1 enters finalizer.
    getGates[0]!.resolve(new Response(JSON.stringify({ activeHours: 'old', grants: [], watches: [watchFixture(watchId, 'Old')] }), { status: 200 }))
    deleteGate.resolve(new Response(null, { status: 204 }))

    await vi.waitFor(() => expect(getGates).toHaveLength(2))
    // Must STILL be busy until post-mutation GET #2 commits.
    expect(store.getSnapshot().busy).toBe(true)

    getGates[1]!.resolve(new Response(JSON.stringify({ activeHours: 'fresh', grants: [], watches: [] }), { status: 200 }))
    await write
    expect(store.getSnapshot().busy).toBe(false)
    expect(store.getSnapshot().data?.activeHours).toBe('fresh')
    unsub()
  })

  it('keeps busy true across locale switch abort until the replacement GET commits', async () => {
    const getCalls: Array<{ gate: PromiseWithResolvers<Response>; signal?: AbortSignal }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path === '/api/ambient') {
        const gate = Promise.withResolvers<Response>()
        getCalls.push({ gate, signal: init?.signal ?? undefined })
        return gate.promise
      }
      if (init?.method === 'DELETE') return new Response(null, { status: 204 })
      return new Response('{}', { status: 404 })
    }))

    const store = ambientStore('http://127.0.0.1:9983', 'tok-locale-race')
    const unsub = store.subscribe(() => {})
    store.observe(true, 1)
    await vi.waitFor(() => expect(getCalls).toHaveLength(1))
    getCalls[0]!.gate.resolve(new Response(JSON.stringify({ activeHours: 'v1', grants: [], watches: [] }), { status: 200 }))
    await vi.waitFor(() => expect(store.getSnapshot().data?.activeHours).toBe('v1'))

    // Start mutation; post-write GET #2 starts and stays pending.
    setLanguagePreference('zh-CN')
    const write = store.run((api) => api.dismissWatch('33333333-3333-4333-8333-333333333333'), { surface: 'watches', targetId: '33333333-3333-4333-8333-333333333333' })
    await vi.waitFor(() => expect(getCalls).toHaveLength(2))
    expect(store.getSnapshot().busy).toBe(true)

    // Switch locale while post-write GET #2 is in flight -> aborts GET #2 and starts replacement GET #3.
    setLanguagePreference('en')
    await vi.waitFor(() => expect(getCalls).toHaveLength(3))
    expect(getCalls[1]!.signal?.aborted).toBe(true)

    // Resolving the aborted GET #2 must NOT release busy early.
    getCalls[1]!.gate.resolve(new Response(JSON.stringify({ activeHours: 'aborted-v2', grants: [], watches: [] }), { status: 200 }))
    await Promise.resolve()
    await Promise.resolve()
    expect(store.getSnapshot().busy).toBe(true)

    // Replacement GET #3 commits -> busy releases and write resolves.
    getCalls[2]!.gate.resolve(new Response(JSON.stringify({ activeHours: 'en-v3', grants: [], watches: [] }), { status: 200 }))
    await write
    expect(store.getSnapshot().busy).toBe(false)
    expect(store.getSnapshot().data?.activeHours).toBe('en-v3')
    unsub()
  })

  it('releases busy as soon as the post-mutation snapshot commits even if a follow-up revision triggers another GET', async () => {
    const getGates: Array<PromiseWithResolvers<Response>> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path === '/api/ambient') {
        const gate = Promise.withResolvers<Response>()
        getGates.push(gate)
        return gate.promise
      }
      if (init?.method === 'DELETE') return new Response(null, { status: 204 })
      return new Response('{}', { status: 404 })
    }))

    const store = ambientStore('http://127.0.0.1:9984', 'tok-followup-rev')
    const unsub = store.subscribe(() => {})
    store.observe(true, 1)
    await vi.waitFor(() => expect(getGates).toHaveLength(1))
    getGates[0]!.resolve(new Response(JSON.stringify({ activeHours: 'v1', grants: [], watches: [] }), { status: 200 }))
    await vi.waitFor(() => expect(store.getSnapshot().data?.activeHours).toBe('v1'))

    const write = store.run((api) => api.dismissWatch('w-followup'), { surface: 'watches', targetId: 'w-followup' })
    await vi.waitFor(() => expect(getGates).toHaveLength(2))

    // A new background revision arrives while post-mutation GET #2 is in flight.
    store.observe(true, 2)

    // Once GET #2 commits, busy MUST release immediately even though background GET #3 is still pending.
    getGates[1]!.resolve(new Response(JSON.stringify({ activeHours: 'v2-fresh', grants: [], watches: [] }), { status: 200 }))
    await write
    expect(store.getSnapshot().busy).toBe(false)
    expect(store.getSnapshot().data?.activeHours).toBe('v2-fresh')
    await vi.waitFor(() => expect(getGates).toHaveLength(3))

    getGates[2]!.resolve(new Response(JSON.stringify({ activeHours: 'v3-bg', grants: [], watches: [] }), { status: 200 }))
    await vi.waitFor(() => expect(store.getSnapshot().data?.activeHours).toBe('v3-bg'))
    unsub()
  })

  it('clears busy and settles cleanly without spurious feedback when disconnect occurs during post-write GET', async () => {
    const getGates: Array<PromiseWithResolvers<Response>> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path === '/api/ambient') {
        const gate = Promise.withResolvers<Response>()
        getGates.push(gate)
        return gate.promise
      }
      if (init?.method === 'DELETE') return new Response(null, { status: 204 })
      return new Response('{}', { status: 404 })
    }))

    const store = ambientStore('http://127.0.0.1:9985', 'tok-disconnect-postwrite')
    const unsub = store.subscribe(() => {})
    store.observe(true, 1)
    await vi.waitFor(() => expect(getGates).toHaveLength(1))
    getGates[0]!.resolve(new Response(JSON.stringify({ activeHours: 'v1', grants: [], watches: [] }), { status: 200 }))
    await vi.waitFor(() => expect(store.getSnapshot().data?.activeHours).toBe('v1'))

    const write = store.run((api) => api.dismissWatch('w-disc'), { surface: 'watches', targetId: 'w-disc' })
    await vi.waitFor(() => expect(getGates).toHaveLength(2))
    expect(store.getSnapshot().busy).toBe(true)

    store.observe(false, 1)
    await write
    expect(store.getSnapshot().busy).toBe(false)
    expect(store.getSnapshot().feedbackByKey).toEqual({})
    unsub()
  })
})
