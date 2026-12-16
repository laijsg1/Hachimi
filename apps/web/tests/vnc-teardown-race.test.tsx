// @vitest-environment happy-dom
import { act, createElement, createRef } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

// CRITICAL: Install console.error spy BEFORE @novnc/novnc is imported because
// @novnc/novnc/core/util/logging.js binds console.error at module evaluation time.
const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

const { initI18n, setLanguagePreference } = await import('../src/framework/i18n/index.ts')
const { VncCanvas } = await import('../src/framework/components/VncCanvas.tsx')
const { useDesktopScreen } = await import('../src/framework/sync/use-desktop-screen.ts')
import type { VncCutoverHandle } from '../src/framework/components/VncCanvas.tsx'

type CloseHandler = ((ev: CloseEvent) => void) | null
type OpenHandler = ((ev: Event) => void) | null
type MessageHandler = ((ev: MessageEvent) => void) | null
type ErrorHandler = ((ev: Event) => void) | null

class HeldHandshakeWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static instances: HeldHandshakeWebSocket[] = []
  static onCloseHook: ((ws: HeldHandshakeWebSocket) => void) | null = null

  readonly CONNECTING = 0
  readonly OPEN = 1
  readonly CLOSING = 2
  readonly CLOSED = 3

  readonly url: string
  binaryType: BinaryType = 'arraybuffer'
  protocol = 'binary'
  readyState = HeldHandshakeWebSocket.CONNECTING
  onerror: ErrorHandler = null
  onmessage: MessageHandler = null
  onopen: OpenHandler = null
  onclose: CloseHandler = null
  closeCalls = 0
  sent: unknown[] = []

  constructor(url: string) {
    this.url = url
    HeldHandshakeWebSocket.instances.push(this)
  }

  send(data: unknown) {
    this.sent.push(data)
  }

  close() {
    this.closeCalls += 1
    HeldHandshakeWebSocket.onCloseHook?.(this)
    if (this.readyState === HeldHandshakeWebSocket.CLOSED) return
    this.readyState = HeldHandshakeWebSocket.CLOSED
    this.onclose?.(new CloseEvent('close', { code: 1000, wasClean: true }))
  }

  openForTest() {
    this.readyState = HeldHandshakeWebSocket.OPEN
    this.onopen?.(new Event('open'))
  }

  serverTerminate1006() {
    this.readyState = HeldHandshakeWebSocket.CLOSED
    this.onclose?.(new CloseEvent('close', { code: 1006, wasClean: false }))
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
  consoleErrorSpy.mockClear()
  HeldHandshakeWebSocket.instances = []
  HeldHandshakeWebSocket.onCloseHook = null
  vi.unstubAllGlobals()
  setLanguagePreference('zh-CN')
  document.body.innerHTML = ''
})

describe('VncCanvas R3-B1 deterministic noVNC handshake teardown race', () => {
  it('suppresses noVNC 1006 console.error via disconnectIfConnecting() while proving baseline triggers it', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('isSecureContext', true)
    vi.stubGlobal('WebSocket', HeldHandshakeWebSocket as unknown as typeof WebSocket)
    initI18n()
    setLanguagePreference('zh-CN')

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const cutoverRef = createRef<VncCutoverHandle>()

    try {
      // 1. Baseline: open WS, hold RFB handshake (no RFB banner), terminate with 1006 WITHOUT disconnectIfConnecting()
      await act(async () => {
        root.render(createElement(VncCanvas, {
          key: 'baseline',
          url: 'ws://127.0.0.1:9911/vnc-baseline',
          viewOnly: false,
          softKeyboard: false,
          cutoverRef,
        }))
      })
      await vi.waitFor(() => expect(HeldHandshakeWebSocket.instances).toHaveLength(1))
      const baselineWs = HeldHandshakeWebSocket.instances[0]!
      await act(async () => {
        baselineWs.openForTest()
        baselineWs.serverTerminate1006()
      })
      expect(consoleErrorSpy.mock.calls.flat().join(' ')).toContain('Failed when connecting: Connection closed (code: 1006)')

      // 2. Fixed path: open WS, hold RFB handshake, call disconnectIfConnecting() BEFORE server 1006 termination
      consoleErrorSpy.mockClear()
      await act(async () => {
        root.render(createElement(VncCanvas, {
          key: 'fixed',
          url: 'ws://127.0.0.1:9911/vnc-fixed',
          viewOnly: false,
          softKeyboard: false,
          cutoverRef,
        }))
      })
      await vi.waitFor(() => expect(HeldHandshakeWebSocket.instances).toHaveLength(2))
      const fixedWs = HeldHandshakeWebSocket.instances[1]!
      await act(async () => {
        fixedWs.openForTest()
      })
      expect(host.textContent).toContain('正在连接云电脑…')

      let cancelled = false
      await act(async () => {
        cancelled = Boolean(cutoverRef.current?.disconnectIfConnecting())
      })
      expect(cancelled).toBe(true)
      expect(fixedWs.closeCalls).toBe(1)
      // Status transitions immediately to disconnected (never stranded on connecting)
      expect(host.textContent).toContain('云电脑已断开，请重新选择模式')

      // Even if a late 1006 close event arrives, 0 console.error are emitted
      await act(async () => {
        fixedWs.serverTerminate1006()
      })
      expect(consoleErrorSpy).not.toHaveBeenCalled()

      // Idempotent second call returns false and emits 0 errors
      expect(cutoverRef.current?.disconnectIfConnecting()).toBe(false)
      expect(consoleErrorSpy).not.toHaveBeenCalled()
    } finally {
      await act(async () => { root.unmount() })
    }
  })

  it('orders VncCanvas disconnect strictly before releaseDesktop on close(), unmount, and keyed connection replacement in React 19', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('isSecureContext', true)
    vi.stubGlobal('WebSocket', HeldHandshakeWebSocket as unknown as typeof WebSocket)
    initI18n()

    const events: string[] = []
    let nextLease = 1
    HeldHandshakeWebSocket.onCloseHook = (ws) => {
      events.push(`vnc:close:${ws.url.split('ticket=')[1] ?? ws.url}`)
    }

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/desktop/capabilities') return Response.json(okCapabilities)
      if (url.pathname === '/api/desktop/waits') return Response.json(okWaits)
      if (url.pathname === '/api/desktop/views') return Response.json(okViews)
      if (url.pathname === '/api/desktop/ticket') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { mode: string }
        const lease = body.mode === 'takeover' ? nextLease++ : undefined
        return Response.json({ ticket: `tk-${lease ?? 'view'}`, expiresAtMs, ...(lease !== undefined ? { leaseId: lease } : {}), scopeId: 'main', revision: 1 })
      }
      if (url.pathname === '/api/desktop/release') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { leaseId?: number }
        events.push(`http:release:${body.leaseId ?? 'none'}`)
        // Simulate server ws.terminate() after release arrives
        const latestWs = HeldHandshakeWebSocket.instances.at(-1)
        if (latestWs && latestWs.readyState !== HeldHandshakeWebSocket.CLOSED) latestWs.serverTerminate1006()
        return new Response(null, { status: 204 })
      }
      return new Response('{}', { status: 404 })
    }))

    let current!: ReturnType<typeof useDesktopScreen>
    function MountedDesktop({ serverUrl, bearerToken }: { serverUrl: string; bearerToken: string }) {
      const screen = useDesktopScreen({ serverUrl, bearerToken }, true, 0)
      current = screen
      return screen.screen
        ? createElement(VncCanvas, {
          key: screen.screen.url,
          url: screen.screen.url,
          viewOnly: screen.screen.mode === 'view',
          softKeyboard: false,
          cutoverRef: screen.cutoverRef,
        })
        : null
    }

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)

    try {
      // Scenario A: explicit close() while RFB is in connecting state -> disconnect BEFORE release
      await act(async () => {
        root.render(createElement(MountedDesktop, { key: 'gw-1', serverUrl: 'http://127.0.0.1:9921', bearerToken: 'tok-1' }))
      })
      await act(async () => {
        await current.change('takeover', { scopeId: 'main', expectedOwnerId: 'main', expectedIncarnation: 0 })
      })
      await vi.waitFor(() => expect(HeldHandshakeWebSocket.instances).toHaveLength(1))
      await act(async () => { HeldHandshakeWebSocket.instances[0]!.openForTest() })

      events.length = 0
      await act(async () => { current.close() })
      await vi.waitFor(() => expect(events).toEqual(['vnc:close:tk-1', 'http:release:1']))

      // Scenario B: keyed connection replacement (<Workbench key={gatewayVersion}>) -> disconnect BEFORE release
      await act(async () => {
        await current.change('takeover', { scopeId: 'main', expectedOwnerId: 'main', expectedIncarnation: 0 })
      })
      await vi.waitFor(() => expect(HeldHandshakeWebSocket.instances).toHaveLength(2))
      await act(async () => { HeldHandshakeWebSocket.instances[1]!.openForTest() })

      events.length = 0
      await act(async () => {
        root.render(createElement(MountedDesktop, { key: 'gw-2', serverUrl: 'http://127.0.0.1:9922', bearerToken: 'tok-2' }))
      })
      await vi.waitFor(() => expect(events).toEqual(['vnc:close:tk-2', 'http:release:2']))

      // Scenario C: full React unmount -> disconnect BEFORE release
      await act(async () => {
        await current.change('takeover', { scopeId: 'main', expectedOwnerId: 'main', expectedIncarnation: 0 })
      })
      await vi.waitFor(() => expect(HeldHandshakeWebSocket.instances).toHaveLength(3))
      await act(async () => { HeldHandshakeWebSocket.instances[2]!.openForTest() })

      events.length = 0
      await act(async () => { root.unmount() })
      await vi.waitFor(() => expect(events).toEqual(['vnc:close:tk-3', 'http:release:3']))

      expect(consoleErrorSpy).not.toHaveBeenCalled()
    } finally {
      host.remove()
    }
  })

  it('cancels a pending dynamic @novnc/novnc import before release and creates zero sockets when the import later resolves', async () => {
    vi.resetModules()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('isSecureContext', true)
    vi.stubGlobal('WebSocket', HeldHandshakeWebSocket as unknown as typeof WebSocket)

    const importGate = Promise.withResolvers<void>()
    const rfbCtorSpy = vi.fn()
    vi.doMock('@novnc/novnc', async () => {
      await importGate.promise
      return { default: rfbCtorSpy }
    })

    const { initI18n: initFresh } = await import('../src/framework/i18n/index.ts')
    const { VncCanvas: FreshVncCanvas } = await import('../src/framework/components/VncCanvas.tsx')
    const { useDesktopScreen: freshUseDesktopScreen } = await import('../src/framework/sync/use-desktop-screen.ts')
    initFresh()

    const releaseEvents: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/desktop/capabilities') return Response.json(okCapabilities)
      if (url.pathname === '/api/desktop/waits') return Response.json(okWaits)
      if (url.pathname === '/api/desktop/views') return Response.json(okViews)
      if (url.pathname === '/api/desktop/ticket') {
        return Response.json({ ticket: 'tk-pending-import', expiresAtMs, leaseId: 41, scopeId: 'main', revision: 1 })
      }
      if (url.pathname === '/api/desktop/release') {
        releaseEvents.push('http:release:41')
        return new Response(null, { status: 204 })
      }
      return new Response('{}', { status: 404 })
    }))

    let current!: ReturnType<typeof freshUseDesktopScreen>
    function PendingImportHarness() {
      const screen = freshUseDesktopScreen({ serverUrl: 'http://127.0.0.1:9925', bearerToken: 'tok-imp' }, true, 0)
      current = screen
      return screen.screen
        ? createElement(FreshVncCanvas, {
          key: screen.screen.url,
          url: screen.screen.url,
          viewOnly: screen.screen.mode === 'view',
          softKeyboard: false,
          cutoverRef: screen.cutoverRef,
        })
        : null
    }

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => { root.render(createElement(PendingImportHarness)) })
      await act(async () => {
        await current.change('takeover', { scopeId: 'main', expectedOwnerId: 'main', expectedIncarnation: 0 })
      })
      // Dynamic import is STILL pending -> 0 sockets created
      expect(HeldHandshakeWebSocket.instances).toHaveLength(0)

      // Release/close cancels the pending import BEFORE release runs
      await act(async () => { current.close() })
      await vi.waitFor(() => expect(releaseEvents).toEqual(['http:release:41']))

      // Now let the dynamic import resolve -> MUST NOT create any WebSocket or RFB instance
      await act(async () => {
        importGate.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(HeldHandshakeWebSocket.instances).toHaveLength(0)
      expect(rfbCtorSpy).not.toHaveBeenCalled()
    } finally {
      vi.doUnmock('@novnc/novnc')
      await act(async () => { root.unmount() })
      host.remove()
    }
  })
})
