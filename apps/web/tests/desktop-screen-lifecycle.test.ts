// @vitest-environment happy-dom
import { act, createElement, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setLanguagePreference } from '../src/framework/i18n/store.ts'
import { ScreencastCanvas } from '../src/framework/components/ScreencastCanvas.tsx'
import { VncKeyboard } from '../src/framework/components/VncKeyboard.tsx'
import { useDesktopScreen } from '../src/framework/sync/use-desktop-screen.ts'
import { McpServersPanel } from '../src/product/McpServersPanel.tsx'

function mountDesktopHook(initial: { serverUrl: string; bearerToken: string; enabled?: boolean }) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  let current!: ReturnType<typeof useDesktopScreen>
  function Harness({ serverUrl, bearerToken, enabled = true }: { serverUrl: string; bearerToken: string; enabled?: boolean }) {
    current = useDesktopScreen({ serverUrl, bearerToken }, enabled, 0)
    return null
  }
  const render = (props = initial) => act(async () => {
    root.render(createElement(Harness, props))
  })
  return {
    get hook() { return current },
    render,
    unmount: () => act(async () => { root.unmount(); host.remove() }),
  }
}

const okCapabilities = { transport: 'vnc', nativeWindowSupported: false, browserMode: 'external' }
const okWaits = { waits: [], revision: 1 }
const okViews = {
  cdpConnected: true,
  focusedScopeId: 'main',
  leaseId: null,
  controlledByDeviceId: null,
  state: 'none',
  browserEpoch: 1,
  revision: 1,
  views: [
    { scopeId: 'main', kind: 'main', label: '主浏览器', ownerId: 'main', incarnation: 0, tabCount: 1, windowAlive: true, activeTitle: 'Home', activeUrl: 'https://example.test', lastActiveAtMs: 1000, needsAttention: false },
  ],
}
const expiresAtMs = 1800000000000

afterEach(() => {
  vi.unstubAllGlobals()
  setLanguagePreference('zh-CN')
  document.body.innerHTML = ''
})

describe('useDesktopScreen R2-B1 lifecycle & cleanup barrier', () => {
  it('serializes takeover B behind closed takeover A cleanup across same-mount and remount while allowing immediate read-only view', async () => {
    const ticketGates: Array<{ mode: string; gate: PromiseWithResolvers<Response> }> = []
    const releaseGates: Array<{ leaseId: number; gate: PromiseWithResolvers<Response> }> = []
    const callOrder: string[] = []

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path === '/api/desktop/capabilities') return Response.json(okCapabilities)
      if (path === '/api/desktop/waits') return Response.json(okWaits)
      if (path === '/api/desktop/views') return Response.json(okViews)
      if (path === '/api/desktop/ticket') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { mode: string }
        callOrder.push(`ticket:${body.mode}`)
        const gate = Promise.withResolvers<Response>()
        ticketGates.push({ mode: body.mode, gate })
        return gate.promise
      }
      if (path === '/api/desktop/release') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { leaseId: number }
        callOrder.push(`release:${body.leaseId}`)
        const gate = Promise.withResolvers<Response>()
        releaseGates.push({ leaseId: body.leaseId, gate })
        return gate.promise
      }
      return new Response('{}', { status: 404 })
    }))

    const conn = { serverUrl: 'http://127.0.0.1:9911', bearerToken: 'tok-barrier' }
    const m1 = mountDesktopHook(conn)
    await m1.render()

    // 1. Start takeover A (delayed ticket)
    let takeoverA!: Promise<boolean | undefined>
    await act(async () => {
      takeoverA = m1.hook.change('takeover', { scopeId: 'main', expectedOwnerId: 'main', expectedIncarnation: 0 })
    })
    await vi.waitFor(() => expect(ticketGates).toHaveLength(1))
    expect(m1.hook.opened).toBe(true)
    expect(m1.hook.busy).toBe(true)
    expect(m1.hook.controlBusy).toBe(true)

    // 2. User closes immediately while takeover A is still in flight
    await act(async () => { m1.hook.close() })
    expect(m1.hook.opened).toBe(false)
    expect(m1.hook.busy).toBe(false)
    expect(m1.hook.controlBusy).toBe(false)

    // 3. Read-only view opens immediately without waiting for takeover A's background cleanup
    let viewOpen!: Promise<boolean | undefined>
    await act(async () => { viewOpen = m1.hook.change('view') })
    await vi.waitFor(() => expect(ticketGates).toHaveLength(2))
    expect(ticketGates[1]!.mode).toBe('view')
    await act(async () => {
      ticketGates[1]!.gate.resolve(Response.json({ ticket: 'tv1', expiresAtMs, scopeId: 'main', revision: 1 }))
      await viewOpen
    })
    expect(m1.hook.screen?.mode).toBe('view')

    // 4. Unmount m1 and remount m2 on same connection, then start takeover B -> MUST wait for A's late release(1)!
    await m1.unmount()
    const m2 = mountDesktopHook(conn)
    await m2.render()
    let takeoverB!: Promise<boolean | undefined>
    await act(async () => {
      takeoverB = m2.hook.change('takeover', { scopeId: 'main', expectedOwnerId: 'main', expectedIncarnation: 0 })
    })
    await Promise.resolve()
    // Takeover B has NOT issued its ticket yet because A is still pending cleanup!
    expect(ticketGates).toHaveLength(2)

    // 5. Delayed takeover A ticket resolves -> automatically triggers release(1), still holding B
    await act(async () => {
      ticketGates[0]!.gate.resolve(Response.json({ ticket: 'ta1', expiresAtMs, leaseId: 1, scopeId: 'main', revision: 1 }))
    })
    await vi.waitFor(() => expect(releaseGates).toHaveLength(1))
    expect(releaseGates[0]!.leaseId).toBe(1)
    expect(ticketGates).toHaveLength(2) // B still waits for release(1) to finish!

    // 6. Release(1) finishes -> ONLY NOW does takeover B issue its ticket!
    await act(async () => {
      releaseGates[0]!.gate.resolve(new Response(null, { status: 204 }))
      await takeoverA
    })
    await vi.waitFor(() => expect(ticketGates).toHaveLength(3))
    expect(callOrder).toEqual(['ticket:takeover', 'ticket:view', 'release:1', 'ticket:takeover'])

    await act(async () => {
      ticketGates[2]!.gate.resolve(Response.json({ ticket: 'tb2', expiresAtMs, leaseId: 2, scopeId: 'main', revision: 2 }))
      await takeoverB
    })
    expect(m2.hook.screen?.leaseId).toBe(2)
    await m2.unmount()
    if (releaseGates[1]) releaseGates[1].gate.resolve(new Response(null, { status: 204 }))
  })

  it('reuses inFlightRelease when closed during releaseAndResume (zero competing release) and aborts takeover during fetchDesktopViews', async () => {
    const releaseCalls: Array<{ leaseId: number; resumeWaitId?: string }> = []
    const releaseGate = Promise.withResolvers<Response>()
    const viewsGate = Promise.withResolvers<Response>()
    let blockViews = true
    let ticketCalls = 0
    let viewsCalls = 0

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path === '/api/desktop/capabilities') return Response.json(okCapabilities)
      if (path === '/api/desktop/waits') return Response.json(okWaits)
      if (path === '/api/desktop/views') {
        viewsCalls += 1
        return blockViews ? viewsGate.promise : Response.json(okViews)
      }
      if (path === '/api/desktop/ticket') {
        ticketCalls += 1
        return Response.json({ ticket: `t-${ticketCalls}`, expiresAtMs, leaseId: 7, scopeId: 'main', revision: 1 })
      }
      if (path === '/api/desktop/release') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { leaseId: number; resumeWaitId?: string }
        releaseCalls.push(body)
        return releaseGate.promise
      }
      return new Response('{}', { status: 404 })
    }))

    // Case A: close during fetchDesktopViews issues ZERO openDesktopV2 calls
    const m = mountDesktopHook({ serverUrl: 'http://127.0.0.1:9912', bearerToken: 'tok-views-cancel' })
    await m.render()
    let pendingTakeover!: Promise<boolean | undefined>
    await act(async () => { pendingTakeover = m.hook.change('takeover') })
    await vi.waitFor(() => expect(viewsCalls).toBeGreaterThanOrEqual(1))
    await act(async () => { m.hook.close() })
    blockViews = false
    await act(async () => {
      viewsGate.resolve(Response.json(okViews))
      await pendingTakeover
    })
    expect(ticketCalls).toBe(0)
    expect(m.hook.opened).toBe(false)

    // Case B: close during releaseAndResume completes resume once with zero competing release
    await act(async () => {
      await m.hook.change('takeover', { scopeId: 'main', expectedOwnerId: 'main', expectedIncarnation: 0 })
    })
    expect(m.hook.screen?.leaseId).toBe(7)
    let releasePromise!: Promise<boolean | undefined | void>
    await act(async () => { releasePromise = m.hook.releaseAndResume('44444444-4444-4444-8444-444444444444') })
    await vi.waitFor(() => expect(releaseCalls).toHaveLength(1))
    expect(releaseCalls[0]).toMatchObject({ leaseId: 7, resumeWaitId: '44444444-4444-4444-8444-444444444444' })

    await act(async () => { m.hook.close() })
    expect(m.hook.opened).toBe(false)
    // Still ONLY 1 release call (reused inFlightRelease, no competing plain release!)
    expect(releaseCalls).toHaveLength(1)

    await act(async () => {
      releaseGate.resolve(Response.json({ ok: true, resumed: true }))
      await releasePromise
    })
    expect(releaseCalls).toHaveLength(1)
    expect(m.hook.opened).toBe(false)
    await m.unmount()
  })

  it('prevents replaced-connection op from mutating new state and preserves retryable leaseId on ordinary network failure and 503 unfence failure', async () => {
    const firstTicketGate = Promise.withResolvers<Response>()
    let failMode: 'network' | 'unfence503' | 'none' = 'none'
    let releaseAttempts = 0
    let ticketCount = 0

    let activeLease: number | null = null
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/desktop/capabilities') return Response.json(okCapabilities)
      if (url.pathname === '/api/desktop/waits') return Response.json(okWaits)
      if (url.pathname === '/api/desktop/views') {
        return Response.json(activeLease !== null
          ? { ...okViews, leaseId: activeLease, controlledByDeviceId: 'principal-paired-device', state: 'grace' }
          : okViews)
      }
      if (url.pathname === '/api/desktop/ticket') {
        ticketCount += 1
        if (url.port === '9913') return firstTicketGate.promise
        activeLease = 9
        return Response.json({ ticket: `t-${ticketCount}`, expiresAtMs, leaseId: 9, scopeId: 'main', revision: 1 })
      }
      if (url.pathname === '/api/desktop/release') {
        releaseAttempts += 1
        if (failMode === 'network') throw new TypeError('network down')
        if (failMode === 'unfence503') return Response.json({ error: 'desktop_unfence_failed' }, { status: 503 })
        activeLease = null
        return new Response(null, { status: 204 })
      }
      if (url.pathname === '/api/desktop/waits/cancel') return new Response(null, { status: 204 })
      return new Response('{}', { status: 404 })
    }))

    // 1. Connection replacement while old op is pending must NOT clear or corrupt new connection's busy/state
    const m = mountDesktopHook({ serverUrl: 'http://127.0.0.1:9913', bearerToken: 'tok-conn-a' })
    await m.render()
    let oldOp!: Promise<boolean | undefined>
    await act(async () => { oldOp = m.hook.change('view') })
    await vi.waitFor(() => expect(ticketCount).toBe(1))

    await m.render({ serverUrl: 'http://127.0.0.1:9914', bearerToken: 'tok-conn-b' })
    expect(m.hook.opened).toBe(false)
    expect(m.hook.busy).toBe(false)
    await act(async () => {
      firstTicketGate.resolve(Response.json({ ticket: 'stale', expiresAtMs, scopeId: 'main', revision: 1 }))
      await oldOp
    })
    expect(m.hook.opened).toBe(false)
    expect(m.hook.screen).toBeUndefined()

    // 2. Ordinary release network failure preserves retryable leaseId
    await act(async () => {
      await m.hook.change('takeover', { scopeId: 'main', expectedOwnerId: 'main', expectedIncarnation: 0 })
    })
    expect(m.hook.screen?.leaseId).toBe(9)
    failMode = 'network'
    await act(async () => { await m.hook.release() })
    expect(m.hook.error).not.toBe('')
    expect(m.hook.screen?.leaseId).toBe(9)

    // 3. 503 desktop_unfence_failed preserves retryable leaseId
    failMode = 'unfence503'
    await act(async () => { await m.hook.releaseAndResume('55555555-5555-4555-8555-555555555555') })
    expect(m.hook.error).not.toBe('')
    expect(m.hook.screen?.leaseId).toBe(9)

    // 4. Subsequent release retry succeeds using the preserved leaseId
    failMode = 'none'
    await act(async () => { await m.hook.release() })
    expect(releaseAttempts).toBe(3)
    expect(m.hook.screen?.mode).toBe('view')
    await m.unmount()
  })
})

describe('R2-B2 input lock guards on VncKeyboard and ScreencastCanvas', () => {
  it('VncKeyboard blocks late clipboard paste keystrokes and finally focus restore after disabled toggles', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const clipGate = Promise.withResolvers<string>()
    vi.stubGlobal('navigator', {
      ...navigator,
      clipboard: { readText: () => clipGate.promise },
    })

    const sentKeys: number[] = []
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    let inputEl: HTMLTextAreaElement | null = null

    function Harness({ disabled, open }: { disabled: boolean; open: boolean }) {
      const ref = useRef<HTMLTextAreaElement>(null)
      return createElement(VncKeyboard, {
        disabled,
        open,
        onOpenChange: () => {},
        inputRef: ref,
        sendKey: (key: number) => {
          sentKeys.push(key)
        },
      })
    }

    await act(async () => { root.render(createElement(Harness, { disabled: false, open: true })) })
    inputEl = host.querySelector('textarea')
    const focusSpy = vi.spyOn(inputEl!, 'focus')
    const pasteBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('粘贴'))!

    // Start async clipboard read, then lock (disabled=true) and unlock (disabled=false) before clipboard resolves
    await act(async () => { pasteBtn.click() })
    await act(async () => { root.render(createElement(Harness, { disabled: true, open: false })) })
    await act(async () => { root.render(createElement(Harness, { disabled: false, open: true })) })
    focusSpy.mockClear()

    await act(async () => {
      clipGate.resolve('secret-late-paste')
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(sentKeys).toEqual([])
    expect(focusSpy).not.toHaveBeenCalled()

    await act(async () => { root.unmount(); host.remove() })
  })

  it('ScreencastCanvas blocks queued compositionend and late clipboard paste/focus when inputLocked is true', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const clipGate = Promise.withResolvers<string>()
    vi.stubGlobal('navigator', {
      ...navigator,
      clipboard: { readText: () => clipGate.promise },
    })

    const sentMessages: string[] = []
    class FakeWs {
      static readonly CONNECTING = 0
      static readonly OPEN = 1
      static readonly CLOSING = 2
      static readonly CLOSED = 3
      readyState = 1
      onopen: (() => void) | null = null
      onmessage: ((ev: { data: string }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: (() => void) | null = null
      constructor() {
        queueMicrotask(() => { this.onopen?.() })
      }
      send(data: string) { sentMessages.push(data) }
      close() { this.readyState = 3 }
    }
    vi.stubGlobal('WebSocket', FakeWs)

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(ScreencastCanvas, {
        url: 'ws://127.0.0.1:9915/ws/browser?ticket=t',
        scopeId: 'main',
        viewOnly: false,
        inputLocked: false,
        softKeyboard: true,
      }))
    })
    const textarea = host.querySelector('textarea[data-screencast-keyboard="true"]') as HTMLTextAreaElement
    const focusSpy = vi.spyOn(textarea, 'focus')
    const pasteBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('粘贴'))!

    // Start paste while unlocked, then lock inputLocked=true
    sentMessages.length = 0
    await act(async () => { pasteBtn.click() })
    await act(async () => {
      root.render(createElement(ScreencastCanvas, {
        url: 'ws://127.0.0.1:9915/ws/browser?ticket=t',
        scopeId: 'main',
        viewOnly: false,
        inputLocked: true,
        softKeyboard: true,
      }))
    })
    focusSpy.mockClear()

    // Dispatch queued compositionend while inputLocked=true AND resolve late clipboard
    await act(async () => {
      textarea.value = '中文输入'
      textarea.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中文输入' }))
      clipGate.resolve('late-clipboard-text')
      await Promise.resolve()
      await Promise.resolve()
    })

    const inputFrames = sentMessages.filter((msg) => msg.includes('"type":"input"'))
    expect(inputFrames).toEqual([])
    expect(focusSpy).not.toHaveBeenCalled()

    await act(async () => { root.unmount(); host.remove() })
  })
})

describe('R2-B3 McpServersPanel loading, populated, empty, and error states', () => {
  it('renders localized loading state, populated servers, empty state, and error state', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const gates: Array<PromiseWithResolvers<Response>> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname
      if (path === '/api/apps/mcp') {
        const gate = Promise.withResolvers<Response>()
        gates.push(gate)
        return gate.promise
      }
      return new Response('{}', { status: 404 })
    }))

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const conn = { serverUrl: 'http://127.0.0.1:9916', bearerToken: 'tok-mcp' }

    // 1. Loading state (zh-CN)
    await act(async () => { root.render(createElement(McpServersPanel, { connection: conn, revision: 1 })) })
    expect(host.querySelector('[role="status"]')?.textContent).toBe('正在读取 MCP 服务器…')

    // 2. Loading state (en)
    await act(async () => { setLanguagePreference('en') })
    expect(host.querySelector('[role="status"]')?.textContent).toBe('Loading MCP servers…')

    // 3. Populated state (resolve all pending initial gates, including any locale-retriggered fetch)
    const populatedPayload = {
      servers: [{
        id: '11111111-1111-4111-8111-111111111111',
        label: 'Docs MCP',
        endpoint: 'https://mcp.example.test',
        enabled: true,
        hasCredential: false,
        status: 'ready',
        tools: [{ name: 'search_docs', description: 'Search docs', inputSchemaHash: 'a'.repeat(64), access: 'read', granted: true, schemaChanged: false }],
      }],
      budget: { bytes: 128, limit: 8192 },
    }
    await act(async () => {
      for (const gate of gates) gate.resolve(Response.json(populatedPayload))
    })
    await vi.waitFor(() => expect(host.textContent).toContain('Docs MCP'))
    expect(host.querySelector('[role="status"]')).toBeNull()

    // 4. Empty state
    const beforeEmpty = gates.length
    await act(async () => { root.render(createElement(McpServersPanel, { connection: conn, revision: 2 })) })
    await vi.waitFor(() => expect(gates.length).toBeGreaterThan(beforeEmpty))
    await act(async () => { gates.at(-1)!.resolve(Response.json({ servers: [], budget: { bytes: 0, limit: 8192 } })) })
    await vi.waitFor(() => expect(host.textContent).toContain('No custom MCP servers yet.'))

    // 5. Error state (loading indicator hidden when error is shown)
    const beforeErr = gates.length
    const hostErr = document.body.appendChild(document.createElement('div'))
    const rootErr = createRoot(hostErr)
    await act(async () => {
      rootErr.render(createElement(McpServersPanel, {
        connection: { serverUrl: 'http://127.0.0.1:9917', bearerToken: 'tok-mcp-err' },
        revision: 1,
      }))
    })
    await vi.waitFor(() => expect(gates.length).toBeGreaterThan(beforeErr))
    await act(async () => { gates.at(-1)!.resolve(new Response('boom', { status: 500 })) })
    await vi.waitFor(() => expect(hostErr.querySelector('[role="alert"]')?.textContent).toContain('Unable to load custom MCP servers.'))
    expect(hostErr.querySelector('[role="status"]')).toBeNull()

    await act(async () => { root.unmount(); rootErr.unmount(); host.remove(); hostErr.remove() })
  })
})

describe('R3-B1 authoritative lease reconciliation on ambiguous release failures', () => {
  it('reconciles lost-response ordinary release (server cleared) into read-only view with 0 takeover re-acquisitions', async () => {
    const ticketModes: string[] = []
    let serverLease: { leaseId: number; state: string; controlledByDeviceId: string } | null = null

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/desktop/capabilities') return Response.json(okCapabilities)
      if (url.pathname === '/api/desktop/waits') return Response.json(okWaits)
      if (url.pathname === '/api/desktop/views') {
        return Response.json(serverLease ? { ...okViews, ...serverLease } : okViews)
      }
      if (url.pathname === '/api/desktop/ticket') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { mode: string }
        ticketModes.push(body.mode)
        if (body.mode === 'takeover') {
          serverLease = { leaseId: 11, state: 'connected', controlledByDeviceId: 'principal-paired-abc' }
          return Response.json({ ticket: 'tk-11', expiresAtMs, leaseId: 11, scopeId: 'main', revision: 1 })
        }
        return Response.json({ ticket: 'tk-view', expiresAtMs, scopeId: 'main', revision: 2 })
      }
      if (url.pathname === '/api/desktop/release') {
        // Server clears lease, then HTTP response is lost in transit!
        serverLease = null
        throw new TypeError('connection reset after server clearDevice')
      }
      return new Response('{}', { status: 404 })
    }))

    const m = mountDesktopHook({ serverUrl: 'http://127.0.0.1:9931', bearerToken: 'tok-r3-cleared' })
    await m.render()
    await act(async () => {
      await m.hook.change('takeover', { scopeId: 'main', expectedOwnerId: 'main', expectedIncarnation: 0 })
    })
    expect(m.hook.screen?.leaseId).toBe(11)
    ticketModes.length = 0

    // Established session release suffers lost HTTP response -> views reports lease cleared -> falls back to read-only view
    await act(async () => { await m.hook.release() })
    expect(m.hook.screen?.mode).toBe('view')
    expect(m.hook.screen?.leaseId).toBeUndefined()
    expect(ticketModes).toEqual(['view'])
    expect(m.hook.error).not.toBe('')
    await m.unmount()
  })

  it('reconciles paired-device held lease by monotonic leaseId (ignoring controlledByDeviceId) and handles pre- vs post-release 404/409, 503, and unreachable views with 0 takeover retries', async () => {
    const ticketModes: string[] = []
    const releaseCalls: Array<{ leaseId?: number; resumeWaitId?: string }> = []
    let releaseAction: () => Promise<Response> | Response = () => new Response(null, { status: 204 })
    let viewsAction: () => Response = () => Response.json(okViews)
    let disconnectIfConnectingCalls = 0

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/desktop/capabilities') return Response.json(okCapabilities)
      if (url.pathname === '/api/desktop/waits') return Response.json(okWaits)
      if (url.pathname === '/api/desktop/views') return viewsAction()
      if (url.pathname === '/api/desktop/ticket') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { mode: string }
        ticketModes.push(body.mode)
        if (body.mode === 'takeover') {
          return Response.json({ ticket: 'tk-21', expiresAtMs, leaseId: 21, scopeId: 'main', revision: 1 })
        }
        return Response.json({ ticket: 'tk-view', expiresAtMs, scopeId: 'main', revision: 2 })
      }
      if (url.pathname === '/api/desktop/release') {
        releaseCalls.push(JSON.parse(String(init?.body ?? '{}')) as { leaseId?: number; resumeWaitId?: string })
        return releaseAction()
      }
      return new Response('{}', { status: 404 })
    }))

    const m = mountDesktopHook({ serverUrl: 'http://127.0.0.1:9932', bearerToken: 'tok-r3-paired' })
    await m.render()
    m.hook.cutoverRef.current = {
      pauseAndSendCutover: () => true,
      resumeInput: () => undefined,
      disconnect: () => undefined,
      disconnectIfConnecting: () => { disconnectIfConnectingCalls += 1; return true },
    }
    await act(async () => {
      await m.hook.change('takeover', { scopeId: 'main', expectedOwnerId: 'main', expectedIncarnation: 0 })
    })
    expect(m.hook.screen?.leaseId).toBe(21)
    ticketModes.length = 0

    // 1. Paired device still holds lease 21 (server returns principal.id !== desktopDevice()) + pre-release 404 takeover_wait_missing
    viewsAction = () => Response.json({
      ...okViews,
      leaseId: 21,
      controlledByDeviceId: 'paired-principal-id-different-from-browser-uuid',
      state: 'grace',
    })
    releaseAction = () => Response.json({ error: 'takeover_wait_missing' }, { status: 404 })
    await act(async () => { await m.hook.releaseAndResume('66666666-6666-4666-8666-666666666666') })
    expect(disconnectIfConnectingCalls).toBe(1)
    expect(m.hook.screen?.leaseId).toBe(21)
    expect(ticketModes).toEqual([])
    expect(m.hook.error).not.toBe('')

    // 2. Pre-release 409 takeover_scope_mismatch while lease 21 is still active -> preserves retryable leaseId, 0 takeover calls
    releaseAction = () => Response.json({ error: 'takeover_scope_mismatch' }, { status: 409 })
    await act(async () => { await m.hook.releaseAndResume('66666666-6666-4666-8666-666666666666') })
    expect(m.hook.screen?.leaseId).toBe(21)
    expect(ticketModes).toEqual([])

    // 3. Unreachable fetchDesktopViews after network error -> fail-safe keeps retryable leaseId, 0 takeover calls
    viewsAction = () => { throw new TypeError('views unreachable') }
    releaseAction = () => { throw new TypeError('release unreachable') }
    await act(async () => { await m.hook.release() })
    expect(m.hook.screen?.leaseId).toBe(21)
    expect(ticketModes).toEqual([])

    // 4. Post-release 404 takeover_wait_missing (server ALREADY cleared lease 21) -> clears stale lease and falls back to read-only view
    viewsAction = () => Response.json({ ...okViews, leaseId: null, controlledByDeviceId: null, state: 'none' })
    releaseAction = () => Response.json({ error: 'takeover_wait_missing' }, { status: 404 })
    await act(async () => { await m.hook.releaseAndResume('66666666-6666-4666-8666-666666666666') })
    expect(m.hook.screen?.mode).toBe('view')
    expect(m.hook.screen?.leaseId).toBeUndefined()
    expect(ticketModes).toEqual(['view'])

    // 5. Close during in-flight ambiguous release reconciliation cleans up held lease once without competing duplicate release
    await act(async () => {
      await m.hook.change('takeover', { scopeId: 'main', expectedOwnerId: 'main', expectedIncarnation: 0 })
    })
    releaseCalls.length = 0
    const viewsGate = Promise.withResolvers<Response>()
    let viewsBlocked = true
    viewsAction = () => (viewsBlocked ? (viewsGate.promise as unknown as Response) : Response.json({ ...okViews, leaseId: 21, state: 'grace' }))
    releaseAction = () => {
      if (releaseCalls.length === 1) return Response.json({ error: 'desktop_unfence_failed' }, { status: 503 })
      return new Response(null, { status: 204 })
    }
    let pendingRel!: Promise<boolean | undefined>
    await act(async () => { pendingRel = m.hook.release() })
    await vi.waitFor(() => expect(releaseCalls).toHaveLength(1))
    await act(async () => { m.hook.close() })
    // Still only 1 release call while reconciliation is paused (close reused inFlightRelease!)
    expect(releaseCalls).toHaveLength(1)
    viewsBlocked = false
    await act(async () => {
      viewsGate.resolve(Response.json({ ...okViews, leaseId: 21, state: 'grace' }))
      await pendingRel
    })
    // Cleanup release fired once because server still held lease 21 when close() occurred
    expect(releaseCalls).toHaveLength(2)
    expect(m.hook.opened).toBe(false)
    await m.unmount()
  })
})
