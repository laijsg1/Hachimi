// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { DesktopTakeoverWait, DesktopView } from '@hachimi/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Drawer } from '../src/framework/components/Drawer.tsx'
import { ScreencastCanvas } from '../src/framework/components/ScreencastCanvas.tsx'
import { LANGUAGE_STORAGE_KEY, syncI18nFromEnvironment, translateProgressLabel } from '../src/framework/i18n/index.ts'
import { emptyConversation, emptySession } from '../src/framework/sync/thread-navigation.ts'
import { useDesktopScreen } from '../src/framework/sync/use-desktop-screen.ts'
import { CloudDesktopPane } from '../src/product/CloudDesktopPane.tsx'
import { SessionConversation } from '../src/product/SessionConversation.tsx'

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

function makeView(overrides: Partial<DesktopView> & Pick<DesktopView, 'scopeId'>): DesktopView {
  return {
    label: overrides.scopeId,
    kind: overrides.scopeId === 'main' ? 'main' : 'worker',
    ownerId: overrides.scopeId === 'main' ? 'main' : `owner-${overrides.scopeId}`,
    incarnation: overrides.scopeId === 'main' ? 0 : 1,
    tabCount: 1,
    activeUrl: '',
    activeTitle: '',
    needsAttention: false,
    windowAlive: true,
    lastActiveAtMs: 1,
    ...overrides,
  }
}

async function mountDesktopScreenHook(connection = { serverUrl: 'https://gateway.example', bearerToken: 'tok' }) {
  let latest!: ReturnType<typeof useDesktopScreen>
  let updates = 0
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  function Harness({ tick }: { tick: number }) {
    latest = useDesktopScreen(connection, true, tick)
    return null
  }
  const render = async (nextTick = updates) => {
    updates = nextTick
    await act(async () => {
      root.render(createElement(Harness, { tick: updates }))
    })
  }
  await render(0)
  return {
    get hook() { return latest },
    render,
    unmount: async () => {
      await act(async () => { root.unmount() })
      host.remove()
    },
  }
}

describe('useDesktopScreen audit fixes', () => {
  it('auto-follows newly appeared worker windows and new waits, respects explicit pins, and falls back when worker closes', async () => {
    const mainView = makeView({ scopeId: 'main', label: '主浏览器', lastActiveAtMs: 1 })
    const worker1 = makeView({ scopeId: 'worker-1', label: '任务 1', lastActiveAtMs: 10 })
    const worker2 = makeView({ scopeId: 'worker-2', label: '任务 2', lastActiveAtMs: 20 })
    let currentViews: DesktopView[] = [mainView]
    let currentWaits: DesktopTakeoverWait[] = []

    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const pathname = new URL(String(input)).pathname
      if (pathname === '/api/desktop/capabilities') {
        return Response.json({ transport: 'screencast', nativeWindowSupported: false, browserMode: 'headless' })
      }
      if (pathname === '/api/desktop/views') {
        return Response.json({
          views: currentViews, focusedScopeId: 'main', leaseId: null, controlledByDeviceId: null,
          state: 'none', cdpConnected: true, browserEpoch: 1, revision: 1,
        })
      }
      if (pathname === '/api/desktop/waits') {
        return Response.json({ waits: currentWaits, revision: 1 })
      }
      if (pathname === '/api/desktop/ticket') {
        const body = JSON.parse(String(init?.body)) as { mode: string; scopeId?: string }
        return Response.json({
          ticket: `${body.mode}-tk`, expiresAtMs: 99999,
          ...(body.mode === 'takeover' ? { leaseId: 11 } : {}),
          scopeId: body.scopeId ?? 'main', revision: 1,
        })
      }
      throw new Error('Unexpected fetch: ' + pathname)
    }))

    const m = await mountDesktopScreenHook()
    try {
      await vi.waitFor(() => expect(m.hook.transport).toBe('screencast'))
      await act(async () => { await m.hook.toggle() })
      await vi.waitFor(() => expect(m.hook.views).toHaveLength(1))
      expect(m.hook.watchedScopeId).toBe('main')

      // 1. Newly appeared alive worker auto-follows from unpinned 'main'
      currentViews = [mainView, worker1]
      await m.render(1)
      await vi.waitFor(() => expect(m.hook.watchedScopeId).toBe('worker-1'))

      // 2. Explicit pin to 'main' prevents new worker-2 from overriding 'main'
      await act(async () => { await m.hook.selectView(mainView) })
      expect(m.hook.watchedScopeId).toBe('main')

      currentViews = [mainView, worker1, worker2]
      await m.render(2)
      await vi.waitFor(() => expect(m.hook.views).toHaveLength(3))
      expect(m.hook.watchedScopeId).toBe('main')

      // 3. Explicit pin to worker-1 stays on worker-1 even if worker-2 updates lastActiveAtMs
      await act(async () => { await m.hook.selectView(worker1) })
      expect(m.hook.watchedScopeId).toBe('worker-1')
      currentViews = [mainView, worker1, { ...worker2, lastActiveAtMs: 999 }]
      await m.render(3)
      await vi.waitFor(() => expect(m.hook.views.find(v => v.scopeId === 'worker-2')?.lastActiveAtMs).toBe(999))
      expect(m.hook.watchedScopeId).toBe('worker-1')

      // 4. New wait targeting worker-2 while pinned to worker-1 does NOT yank away from pinned worker-1
      currentWaits = [{
        id: 'w-2', scopeId: 'worker-2', sessionId: 's2', title: '需要登录',
        reason: 'login_required', summary: null, createdAtMs: 1, expiresAtMs: 99999,
      }]
      await m.render(4)
      await vi.waitFor(() => expect(m.hook.waits).toHaveLength(1))
      expect(m.hook.watchedScopeId).toBe('worker-1')

      // 5. When pinned worker-1 closes, falls back cleanly to alive worker-2 and clears pin
      currentViews = [mainView, worker2]
      await m.render(5)
      await vi.waitFor(() => expect(m.hook.watchedScopeId).toBe('worker-2'))
    } finally {
      await m.unmount()
    }
  })

  it('preserves active worker window across takeover, release, and releaseAndResume, and keeps leaseId on 503 desktop_unfence_failed', async () => {
    const mainView = makeView({ scopeId: 'main', label: '主浏览器' })
    const worker1 = makeView({ scopeId: 'worker-1', label: '调研窗口', ownerId: 'turn-1', incarnation: 2 })
    const wait1: DesktopTakeoverWait = {
      id: '11111111-1111-4111-8111-111111111111', scopeId: 'worker-1', sessionId: 's1',
      title: '验证登录', reason: 'login_required', summary: null, createdAtMs: 1, expiresAtMs: 99999,
    }
    let unfenceFails = false
    const ticketBodies: Array<Record<string, unknown>> = []

    let heldLease: number | null = null
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const pathname = new URL(String(input)).pathname
      if (pathname === '/api/desktop/capabilities') {
        return Response.json({ transport: 'screencast', nativeWindowSupported: false, browserMode: 'headless' })
      }
      if (pathname === '/api/desktop/views') {
        return Response.json({
          views: [mainView, worker1], focusedScopeId: 'main', leaseId: heldLease,
          controlledByDeviceId: heldLease !== null ? 'paired-principal-id' : null,
          state: heldLease !== null ? 'grace' : 'none', cdpConnected: true, browserEpoch: 1, revision: 1,
        })
      }
      if (pathname === '/api/desktop/waits') {
        return Response.json({ waits: [wait1], revision: 1 })
      }
      if (pathname === '/api/desktop/ticket') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        ticketBodies.push(body)
        if (body.mode === 'takeover') heldLease = 55
        // Simulate server returning 'main' for view tickets even when worker was watched, to test preservation
        return Response.json({
          ticket: `${String(body.mode)}-tk`, expiresAtMs: 99999,
          ...(body.mode === 'takeover' ? { leaseId: 55 } : {}),
          scopeId: body.mode === 'takeover' ? (body.scopeId ?? 'main') : 'main',
          revision: 2,
        })
      }
      if (pathname === '/api/desktop/release') {
        if (unfenceFails) {
          return Response.json({ error: 'desktop_unfence_failed' }, { status: 503 })
        }
        heldLease = null
        const body = JSON.parse(String(init?.body)) as { resumeWaitId?: string }
        if (body.resumeWaitId) return Response.json({ ok: true, resumed: true, turnId: 'turn-2' })
        return new Response(null, { status: 204 })
      }
      throw new Error('Unexpected fetch: ' + pathname)
    }))

    const m = await mountDesktopScreenHook()
    try {
      await vi.waitFor(() => expect(m.hook.transport).toBe('screencast'))
      await act(async () => { await m.hook.toggle() })
      await vi.waitFor(() => expect(m.hook.views).toHaveLength(2))
      await act(async () => { await m.hook.selectView(worker1) })
      expect(m.hook.watchedScopeId).toBe('worker-1')

      // Takeover preserves worker-1
      await act(async () => { await m.hook.change('takeover') })
      expect(m.hook.screen?.mode).toBe('takeover')
      expect(m.hook.watchedScopeId).toBe('worker-1')
      expect(m.hook.leaseId).toBe(55)
      expect(ticketBodies.at(-1)).toMatchObject({ mode: 'takeover', scopeId: 'worker-1', expectedOwnerId: 'turn-1', expectedIncarnation: 2 })

      // Release (view) preserves worker-1 even if server ticket returned 'main'
      await act(async () => { await m.hook.release() })
      expect(m.hook.screen?.mode).toBe('view')
      expect(m.hook.watchedScopeId).toBe('worker-1')
      expect(ticketBodies.at(-1)).toMatchObject({ mode: 'view', scopeId: 'worker-1' })

      // Re-takeover then test 503 desktop_unfence_failed keeps leaseId
      await act(async () => { await m.hook.change('takeover') })
      expect(m.hook.leaseId).toBe(55)
      unfenceFails = true
      await act(async () => { await m.hook.releaseAndResume(wait1.id) })
      expect(m.hook.leaseId).toBe(55)
      expect(m.hook.error).toContain('交还控制失败')

      // Successful releaseAndResume preserves worker-1
      unfenceFails = false
      await act(async () => { await m.hook.releaseAndResume(wait1.id) })
      expect(m.hook.screen?.mode).toBe('view')
      expect(m.hook.watchedScopeId).toBe('worker-1')
      expect(m.hook.leaseId).toBeUndefined()
    } finally {
      await m.unmount()
    }
  })

  it('calls /api/desktop/view-focus in VNC read-only mode without acquiring takeover lease, and handles 409 conflict', async () => {
    const mainView = makeView({ scopeId: 'main', label: '主浏览器' })
    const worker1 = makeView({ scopeId: 'worker-1', label: '云端窗', ownerId: 'turn-1', incarnation: 4 })
    let conflict = false
    const calls: string[] = []

    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const pathname = new URL(String(input)).pathname
      calls.push(pathname)
      if (pathname === '/api/desktop/capabilities') {
        return Response.json({ transport: 'vnc', nativeWindowSupported: false, browserMode: 'external' })
      }
      if (pathname === '/api/desktop/views') {
        return Response.json({
          views: [mainView, worker1], focusedScopeId: 'main', leaseId: null, controlledByDeviceId: null,
          state: 'none', cdpConnected: true, browserEpoch: 1, revision: 1,
        })
      }
      if (pathname === '/api/desktop/waits') {
        return Response.json({ waits: [], revision: 1 })
      }
      if (pathname === '/api/desktop/ticket') {
        return Response.json({ ticket: 'vnc-view', expiresAtMs: 99999, scopeId: 'main', revision: 1 })
      }
      if (pathname === '/api/desktop/view-focus') {
        if (conflict) return Response.json({ error: 'conflict' }, { status: 409 })
        return Response.json({ ok: true, scopeId: 'worker-1', revision: 2 })
      }
      throw new Error('Unexpected fetch: ' + pathname)
    }))

    const m = await mountDesktopScreenHook()
    try {
      await vi.waitFor(() => expect(m.hook.opened || m.hook.transport === 'vnc').toBe(true))
      await act(async () => { await m.hook.toggle() })
      await vi.waitFor(() => expect(m.hook.views).toHaveLength(2))
      expect(m.hook.screen?.mode).toBe('view')

      calls.length = 0
      await act(async () => { await m.hook.selectView(worker1) })
      expect(calls).toContain('/api/desktop/view-focus')
      expect(calls).not.toContain('/api/desktop/ticket')
      expect(m.hook.screen?.mode).toBe('view')
      expect(m.hook.leaseId).toBeUndefined()
      expect(m.hook.focusedScopeId).toBe('worker-1')

      conflict = true
      await act(async () => { await m.hook.selectView(mainView) })
      expect(m.hook.screen?.mode).toBe('view')
      expect(m.hook.error).toContain('云电脑正由其他设备或任务控制')
    } finally {
      await m.unmount()
    }
  })
})

describe('ScreencastCanvas + Drawer focus, pendingUrl, WS error mapping, and CloudDesktopPane pill labels', () => {
  it('keeps hidden keyboard textarea focused when clicking takeover canvas inside Drawer, manages pendingUrl, and maps WS error codes', async () => {
    const sent: Array<Record<string, unknown>> = []
    const sockets: FakeWs[] = []
    class FakeWs {
      static readonly OPEN = 1
      readyState = 1
      onopen: (() => void) | null = null
      onmessage: ((event: MessageEvent<string>) => void) | null = null
      onerror: (() => void) | null = null
      onclose: (() => void) | null = null
      constructor(_url: string) {
        sockets.push(this)
        queueMicrotask(() => this.onopen?.())
      }
      send(data: string) {
        sent.push(JSON.parse(data) as Record<string, unknown>)
      }
      close() {
        this.readyState = 3
      }
    }
    vi.stubGlobal('WebSocket', FakeWs)

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    await act(async () => {
      const child = createElement(ScreencastCanvas, {
        url: 'wss://gateway.example/ws/browser?ticket=tk',
        scopeId: 'worker-1',
        viewOnly: false,
        softKeyboard: false,
      })
      root.render(createElement(
        Drawer,
        { title: '内置浏览器', side: 'right', inline: true, onClose: () => undefined, children: child },
      ))
    })

    const textarea = host.querySelector<HTMLTextAreaElement>('textarea[data-screencast-keyboard="true"]')!
    const canvas = host.querySelector<HTMLCanvasElement>('canvas[data-screencast-takeover="true"]')!
    expect(textarea).not.toBeNull()
    expect(canvas).not.toBeNull()

    await act(async () => {
      canvas.click()
    })
    expect(document.activeElement).toBe(textarea)

    // Address bar Enter sets pendingUrl until meta arrives (or clears on failed input_result)
    const urlInput = host.querySelector<HTMLInputElement>('input[aria-label="网址"]')!
    await act(async () => { urlInput.focus() })
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(urlInput, 'example.com/docs')
      urlInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      urlInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    const navMsg = sent.find((f) => f.type === 'input' && (f.action as { kind?: string })?.kind === 'navigate')!
    expect(navMsg).toBeDefined()
    expect(urlInput.value).toBe('https://example.com/docs')

    // input_result ok: false clears pendingUrl back to meta.url
    await act(async () => {
      sockets[0]!.onmessage?.(new MessageEvent('message', {
        data: JSON.stringify({ type: 'input_result', seq: navMsg.seq, ok: false, error: 'nav_failed' }),
      }))
    })
    expect(urlInput.value).toBe('')

    // Known WS error code maps to localized message with break-words line-clamp-3
    await act(async () => {
      sockets[0]!.onmessage?.(new MessageEvent('message', {
        data: JSON.stringify({ type: 'error', code: 'browser_profile_locked', message: 'raw internal error' }),
      }))
    })
    const statusEl = host.querySelector('p[role="status"]')!
    expect(statusEl.textContent).toBe('内置浏览器配置文件正被占用，请稍后重试')
    expect(statusEl.className).toContain('break-words')
    expect(statusEl.className).toContain('line-clamp-3')

    await act(async () => { root.unmount() })
    host.remove()
  })

  it('formats non-main pill labels cleanly from activeTitle, hostname, or fallback label', () => {
    const views = [
      makeView({ scopeId: 'main', label: '主浏览器', activeTitle: 'Home', activeUrl: 'https://home.test' }),
      makeView({ scopeId: 'w1', label: '子任务 A', activeTitle: '登录页面', activeUrl: 'https://auth.example.com/login' }),
      makeView({ scopeId: 'w2', label: '子任务 B', activeTitle: 'about:blank', activeUrl: 'https://docs.example.org/guide' }),
      makeView({ scopeId: 'w3', label: '子任务 C', activeTitle: '', activeUrl: '' }),
    ]
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    act(() => {
      root.render(createElement(CloudDesktopPane, {
        desktop: true,
        screen: {
          opened: true,
          screen: { url: 'wss://gw/ws/browser?ticket=t', mode: 'view', leaseId: undefined, scopeId: 'main', revision: 1, transport: 'screencast' },
          busy: false,
          controlBusy: false,
          error: '',
          change: vi.fn(),
          focusView: vi.fn(),
          selectView: vi.fn(),
          requestTakeover: vi.fn(),
          cutoverRef: { current: null },
          views,
          waits: [],
          focusedScopeId: 'main',
          watchedScopeId: 'main',
          switchingScopeId: undefined,
          cdpConnected: true,
          leaseId: undefined,
          transport: 'screencast',
          toggle: vi.fn(),
          release: vi.fn(),
          releaseAndResume: vi.fn(),
          resumeWait: vi.fn(),
          cancelWait: vi.fn(),
          close: vi.fn(),
        },
      }))
    })
    const group = host.querySelector('[role="group"][aria-label="浏览器窗口"]')!
    const buttons = Array.from(group.querySelectorAll('button'))
    expect(buttons.map((b) => b.textContent)).toEqual(['主浏览器', '登录页面', 'docs.example.org', '子任务 C'])
    expect(buttons[1]!.title).toBe('登录页面 — https://auth.example.com/login')
    act(() => { root.unmount() })
    host.remove()
  })
})

describe('PairingDevicesSection & server-text audit fixes', () => {
  it('omits duplicate 当前设备 badge and uses neutral 网关地址 label', async () => {
    vi.doMock('../src/framework/sync/use-devices.ts', () => ({
      useDevices: () => ({
        devices: [
          { id: 'd1', name: '当前设备', role: 'owner', lastSeenAtMs: Date.now(), current: true },
          { id: 'd2', name: 'iPhone 15', role: 'device', lastSeenAtMs: Date.now(), current: true },
        ],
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
    const { PairingDevicesSection } = await import('../src/product/PairingDevicesSection.tsx')
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(PairingDevicesSection, {
        connection: { serverUrl: 'https://mac.local:8787', bearerToken: 'tok' },
        localGateway: { running: false, allowLan: false, lanOrigin: null, tailscaleOrigin: null, tailscale: null, agyPath: null, error: null },
        localMode: false,
        remoteOwner: true,
      }))
    })
    expect(host.textContent).toContain('网关地址')
    expect(host.textContent).not.toContain('VPS 地址')
    const items = Array.from(host.querySelectorAll('li'))
    expect(items[0]!.querySelectorAll('.settings-badge')).toHaveLength(0)
    expect(items[1]!.querySelectorAll('.settings-badge')).toHaveLength(1)
    await act(async () => { root.unmount() })
    host.remove()
    vi.doUnmock('../src/framework/sync/use-devices.ts')
  })

  it('translates 正在操作内置浏览器… to English', () => {
    expect(translateProgressLabel('正在操作内置浏览器…', 'en')).toBe('Using Built-in Browser…')
    expect(translateProgressLabel('正在操作内置浏览器…', 'zh-CN')).toBe('正在操作内置浏览器…')
  })

  it('renders compaction progress role="status" in SessionConversation during POST and active compactingTurn', async () => {
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const gateway = {
      ...emptyConversation,
      status: 'connected' as const,
      connection: { serverUrl: 'https://gateway.example', bearerToken: 'tok' },
      gatewayVersion: 2,
      primaryRoute: 0,
      threadRoute: 0,
      ambientRevision: 0,
      isDesktop: false,
      runtimeMode: 'remote' as const,
      threadViews: [],
      selectedThread: null,
      pushTarget: undefined,
      error: null,
      authRevoked: false,
      reconnectingNotice: false,
      localGateway: { running: false, allowLan: false, lanOrigin: null, tailscaleOrigin: null, tailscale: null, agyPath: null, error: null },
      agyAuth: { status: 'signed_in' as const },
      remoteProfile: null,
    } as unknown as Parameters<typeof SessionConversation>[0]['gateway']
    const baseEntry = {
      key: 'thread-1',
      sessionId: 'thread-1',
      error: null,
      thread: {
        sessionId: 'thread-1',
        anchorMessageId: 'a-1',
        title: '测试压缩',
        cwd: null,
        branchLabel: null,
        status: 'running' as const,
        statusLabel: null,
        launchState: 'started' as const,
        config: { routingMode: 'auto' as const, model: null, thoughtLevel: null },
        latestPreview: null,
        lastActiveAtMs: 1,
        createdAtMs: 1,
        updatedAtMs: 1,
        version: 1,
      },
      view: { ...emptySession, status: 'connected' as const },
    }
    const notices = {
      authRevoked: false,
      localError: null,
      agyLoginNeeded: false,
      agyUnavailable: false,
      onLogin: () => undefined,
      onOpenSettings: () => undefined,
    } as unknown as Parameters<typeof SessionConversation>[0]['notices']

    try {
      // Idle: no compaction status
      await act(async () => {
        root.render(createElement(SessionConversation, {
          gateway, state: baseEntry.view, visible: true, entry: baseEntry, notices,
        }))
      })
      expect(host.textContent).not.toContain('正在压缩上下文…')

      // During POST: state.compacting = true
      await act(async () => {
        root.render(createElement(SessionConversation, {
          gateway, state: { ...baseEntry.view, compacting: true }, visible: true, entry: baseEntry, notices,
        }))
      })
      const postStatus = Array.from(host.querySelectorAll('[role="status"]')).find((el) => el.textContent === '正在压缩上下文…')
      expect(postStatus).toBeDefined()

      // After POST while compact turn is queued/running: state.compactingTurn = true
      await act(async () => {
        root.render(createElement(SessionConversation, {
          gateway, state: { ...baseEntry.view, compacting: false, compactingTurn: true }, visible: true, entry: baseEntry, notices,
        }))
      })
      const turnStatus = Array.from(host.querySelectorAll('[role="status"]')).find((el) => el.textContent === '正在压缩上下文…')
      expect(turnStatus).toBeDefined()
    } finally {
      await act(async () => { root.unmount() })
      host.remove()
    }
  })
})
