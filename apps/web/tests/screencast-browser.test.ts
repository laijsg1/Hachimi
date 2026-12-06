import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DesktopView, HumanInputAction } from '@hachimi/protocol'
import { syncI18nFromEnvironment } from '../src/framework/i18n/index.ts'
import {
  createScreencastInputController,
  mapCanvasPoint,
  normalizeBrowserUrl,
  screencastSubscribeParams,
  type SelectOverlayState,
} from '../src/framework/components/ScreencastCanvas.tsx'
import {
  fetchDesktopCapabilities,
  openDesktopV2,
  socketUrl,
  switchBrowserMode,
} from '../src/framework/sync/desktop-connection.ts'
import { TaskDrawer } from '../src/product/ActiveTasks.tsx'
import { CloudDesktopPane } from '../src/product/CloudDesktopPane.tsx'
import { ConnectionSettings } from '../src/product/ConnectionSettings.tsx'

beforeEach(() => {
  vi.stubGlobal('navigator', { languages: ['zh-CN'], language: 'zh-CN' })
  syncI18nFromEnvironment()
})

afterEach(() => {
  vi.doUnmock('react')
  vi.doUnmock('../src/framework/components/viewport.ts')
  vi.doUnmock('../src/framework/sync/use-conversation.ts')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  syncI18nFromEnvironment()
  vi.resetModules()
})

describe('Screencast browser capabilities and transport', () => {
  const connection = { serverUrl: 'https://gateway.example', bearerToken: 'token-1' }

  it('parses screencast capabilities and falls back to vnc on 404', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({
        transport: 'screencast',
        nativeWindowSupported: true,
        browserMode: 'headless',
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'not_found' }), { status: 404 }))
    vi.stubGlobal('fetch', fetchMock)

    expect(await fetchDesktopCapabilities(connection)).toEqual({
      transport: 'screencast',
      nativeWindowSupported: true,
      browserMode: 'headless',
    })
    expect(await fetchDesktopCapabilities(connection)).toEqual({
      transport: 'vnc',
      nativeWindowSupported: false,
      browserMode: 'external',
    })
    expect(new URL(String(fetchMock.mock.calls[0]?.[0])).pathname).toBe('/api/desktop/capabilities')
  })

  it('builds /ws/browser for screencast and /ws/vnc for vnc, and switches browser mode', async () => {
    expect(socketUrl(connection, 'tk-1', 'screencast')).toBe('wss://gateway.example/ws/browser?ticket=tk-1')
    expect(socketUrl(connection, 'tk-2', 'vnc')).toBe('wss://gateway.example/ws/vnc?ticket=tk-2')

    const fetchMock = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ ticket: 'tk-sc', expiresAtMs: 1000, scopeId: 'main', revision: 1 }))
      .mockResolvedValueOnce(Response.json({ mode: 'headed', browserEpoch: 2 }))
    vi.stubGlobal('fetch', fetchMock)

    expect(await openDesktopV2(connection, 'view', undefined, 'screencast')).toEqual({
      url: 'wss://gateway.example/ws/browser?ticket=tk-sc',
      mode: 'view',
      leaseId: undefined,
      scopeId: 'main',
      revision: 1,
      transport: 'screencast',
    })

    expect(await switchBrowserMode(connection, 'headed')).toEqual({
      mode: 'headed',
      browserEpoch: 2,
    })
    expect(new URL(String(fetchMock.mock.calls[1]?.[0])).pathname).toBe('/api/desktop/browser-mode')
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe('POST')
  })
})

describe('Screencast coordinate mapping, URL normalization, and subscribe params', () => {
  it('maps client coordinates accurately with letterboxing, pillarboxing, and clamping', () => {
    expect(mapCanvasPoint(640, 400, { left: 0, top: 0, width: 1280, height: 800 })).toEqual({ x: 640, y: 400 })
    expect(mapCanvasPoint(260, 150, { left: 100, top: 50, width: 640, height: 400 })).toEqual({ x: 320, y: 200 })

    // Tall container (letterboxed top/bottom by 100px each)
    const letterboxed = { left: 0, top: 0, width: 640, height: 600 }
    expect(mapCanvasPoint(320, 50, letterboxed)).toEqual({ x: 640, y: 0 })
    expect(mapCanvasPoint(320, 100, letterboxed)).toEqual({ x: 640, y: 0 })
    expect(mapCanvasPoint(320, 300, letterboxed)).toEqual({ x: 640, y: 400 })
    expect(mapCanvasPoint(320, 500, letterboxed)).toEqual({ x: 640, y: 800 })
    expect(mapCanvasPoint(320, 580, letterboxed)).toEqual({ x: 640, y: 800 })

    // Wide container (pillarboxed left/right by 100px each)
    const pillarboxed = { left: 0, top: 0, width: 1000, height: 500 }
    expect(mapCanvasPoint(50, 250, pillarboxed)).toEqual({ x: 0, y: 400 })
    expect(mapCanvasPoint(500, 250, pillarboxed)).toEqual({ x: 640, y: 400 })
    expect(mapCanvasPoint(950, 250, pillarboxed)).toEqual({ x: 1280, y: 400 })

    expect(mapCanvasPoint(100, 100, { left: 0, top: 0, width: 0, height: 0 })).toEqual({ x: 0, y: 0 })
  })

  it('normalizes URLs and produces valid screencast subscribe parameters', () => {
    expect(normalizeBrowserUrl('example.com/login')).toBe('https://example.com/login')
    expect(normalizeBrowserUrl('localhost:3000/app')).toBe('https://localhost:3000/app')
    expect(normalizeBrowserUrl('http://192.168.1.2:8080')).toBe('http://192.168.1.2:8080')
    expect(normalizeBrowserUrl('https://hachimi.test')).toBe('https://hachimi.test')
    expect(normalizeBrowserUrl('about:blank')).toBe('about:blank')
    expect(normalizeBrowserUrl('   ')).toBeNull()
    expect(normalizeBrowserUrl('javascript:alert(1)')).toBeNull()

    for (const preset of ['fluid', 'sharp'] as const) {
      for (const mobile of [false, true]) {
        const params = screencastSubscribeParams(preset, mobile)
        expect(params.maxWidth).toBeGreaterThanOrEqual(200)
        expect(params.maxWidth).toBeLessThanOrEqual(2560)
        expect(params.maxHeight).toBeGreaterThanOrEqual(200)
        expect(params.maxHeight).toBeLessThanOrEqual(2560)
        expect(params.quality).toBeGreaterThanOrEqual(10)
        expect(params.quality).toBeLessThanOrEqual(95)
      }
    }
  })
})

describe('Screencast input controller (IME, clipboard, keys, and select menu)', () => {
  it('commits Chinese IME once on compositionend without duplicating on trailing input', () => {
    const actions: Array<{ seq: number; action: HumanInputAction }> = []
    let nextSeq = 0
    const controller = createScreencastInputController({
      sendAction: (action) => {
        const seq = ++nextSeq
        actions.push({ seq, action })
        return seq
      },
      onCopyText: () => undefined,
      onSelectMenu: () => undefined,
    })

    const textarea = { value: '' }
    controller.handleCompositionStart('')
    controller.handleCompositionUpdate('ni')
    // Keydown while composing must be ignored
    expect(controller.handleKeyDown({ key: 'Enter', isComposing: true })).toBe(false)

    // Input event during composition must be ignored
    textarea.value = 'ni'
    controller.handleInput('insertCompositionText', textarea)

    // compositionend commits once and clears textarea
    textarea.value = '你好'
    controller.handleCompositionEnd('你好', textarea)
    expect(textarea.value).toBe('')

    // Browser trailing input after compositionend must NOT re-submit
    textarea.value = '你好'
    controller.handleInput('insertFromComposition', textarea)
    expect(textarea.value).toBe('')

    textarea.value = '你好'
    controller.handleInput('insertText', textarea)
    expect(textarea.value).toBe('')

    // Subsequent non-IME typing works normally
    textarea.value = '!'
    controller.handleInput('insertText', textarea)
    expect(textarea.value).toBe('')

    expect(actions.map(item => item.action)).toEqual([
      { kind: 'ime_composition', text: '' },
      { kind: 'ime_composition', text: 'ni' },
      { kind: 'insert_text', text: '你好' },
      { kind: 'insert_text', text: '!' },
    ])
  })

  it('handles paste, functional keys, Cmd/Ctrl+C clipboard write, and select overlay flow', () => {
    const actions: Array<{ seq: number; action: HumanInputAction }> = []
    const copied: string[] = []
    let menuState: SelectOverlayState | null = null
    let nextSeq = 0

    const controller = createScreencastInputController({
      sendAction: (action) => {
        const seq = ++nextSeq
        actions.push({ seq, action })
        return seq
      },
      onCopyText: (text) => copied.push(text),
      onSelectMenu: (menu) => { menuState = menu },
    })

    controller.handlePaste('粘贴中文文本')
    expect(controller.handleKeyDown({ key: 'Enter', code: 'Enter' })).toBe(true)
    expect(controller.handleKeyDown({ key: 'Backspace', code: 'Backspace' })).toBe(true)
    expect(controller.handleKeyDown({ key: 'c', metaKey: true })).toBe(true)
    const copySeq = actions.at(-1)!.seq

    controller.handleInputResult({ seq: copySeq, ok: true, data: { text: '选中的文字' } })
    expect(copied).toEqual(['选中的文字'])

    controller.inspectSelectAt(320, 240)
    const inspectSeq = actions.at(-1)!.seq
    controller.handleInputResult({
      seq: inspectSeq,
      ok: true,
      data: {
        found: true,
        multiple: false,
        options: [
          { value: 'a', label: '选项 A', selected: true, disabled: false },
          { value: 'b', label: '选项 B', selected: false, disabled: false },
        ],
      },
    })
    expect(menuState).toEqual({
      x: 320,
      y: 240,
      multiple: false,
      options: [
        { value: 'a', label: '选项 A', selected: true, disabled: false },
        { value: 'b', label: '选项 B', selected: false, disabled: false },
      ],
    })

    expect(actions.map(item => item.action)).toEqual([
      { kind: 'insert_text', text: '粘贴中文文本' },
      { kind: 'key', type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r', modifiers: 0 },
      { kind: 'key', type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, modifiers: 0 },
      { kind: 'copy' },
      { kind: 'select_inspect', x: 320, y: 240 },
    ])
  })
})

describe('useDesktopScreen screencast multi-device view & browserMode switch', () => {
  it('switches watchedScopeId locally in view mode without takeover, and handles switchBrowserMode', async () => {
    const mainView: DesktopView = {
      scopeId: 'main', label: '主浏览器', kind: 'main', ownerId: 'main', incarnation: 0,
      tabCount: 1, activeUrl: 'https://example.com', activeTitle: 'Example', needsAttention: false, windowAlive: true, lastActiveAtMs: 1,
    }
    const workerView: DesktopView = {
      scopeId: 'worker-1', label: '调研任务', kind: 'worker', ownerId: 'turn-1', incarnation: 1,
      tabCount: 1, activeUrl: 'https://news.test', activeTitle: 'News', needsAttention: false, windowAlive: true, lastActiveAtMs: 2,
    }
    const viewsSnapshot = {
      views: [mainView, workerView],
      focusedScopeId: 'main',
      leaseId: null,
      controlledByDeviceId: null,
      state: 'none' as const,
      cdpConnected: true,
      browserEpoch: 1,
      revision: 1,
    }

    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const pathname = new URL(String(input)).pathname
      if (pathname === '/api/desktop/capabilities') {
        return Response.json({ transport: 'screencast', nativeWindowSupported: true, browserMode: 'headless' })
      }
      if (pathname === '/api/desktop/views') {
        return Response.json(viewsSnapshot)
      }
      if (pathname === '/api/desktop/ticket') {
        const body = JSON.parse(String(init?.body)) as { mode: string; scopeId?: string }
        if (body.mode === 'view') {
          return Response.json({ ticket: 'view-tk', expiresAtMs: 99999, scopeId: body.scopeId ?? 'main', revision: 1 })
        }
        return Response.json({ ticket: 'take-tk', expiresAtMs: 99999, leaseId: 42, scopeId: body.scopeId ?? 'main', revision: 2 })
      }
      if (pathname === '/api/desktop/focus') {
        const body = JSON.parse(String(init?.body)) as { scopeId: string }
        return Response.json({ ok: true, scopeId: body.scopeId, revision: 3 })
      }
      if (pathname === '/api/desktop/release') {
        return new Response(null, { status: 204 })
      }
      if (pathname === '/api/desktop/browser-mode') {
        return Response.json({ mode: 'headed', browserEpoch: 2 })
      }
      throw new Error('Unexpected fetch: ' + pathname)
    })
    vi.stubGlobal('fetch', fetchMock)

    const states: unknown[] = []
    const refs: Array<{ current: unknown }> = []
    const effects: Array<{ deps?: unknown[]; cleanup?: (() => void) | void; fn: () => void | (() => void) }> = []
    let pendingEffects: Array<() => void> = []
    let stateIdx = 0
    let refIdx = 0
    let effectIdx = 0

    let latestHook!: ReturnType<typeof import('../src/framework/sync/use-desktop-screen.ts').useDesktopScreen>
    const connection = { serverUrl: 'https://gateway.example', bearerToken: 'tok' }

    vi.doMock('react', () => ({
      useState: (initial: unknown) => {
        const idx = stateIdx++
        if (!(idx in states)) states[idx] = typeof initial === 'function' ? (initial as () => unknown)() : initial
        const setState = (next: unknown) => {
          states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[idx]) : next
        }
        return [states[idx], setState]
      },
      useRef: (initial: unknown) => {
        const idx = refIdx++
        if (!(idx in refs)) refs[idx] = { current: initial }
        return refs[idx]
      },
      useCallback: (fn: unknown) => fn,
      useLayoutEffect: () => undefined,
      useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
      useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
        const idx = effectIdx++
        const prev = effects[idx]
        const changed = !prev || !deps || !prev.deps || deps.some((d, i) => d !== prev.deps![i])
        if (changed) {
          effects[idx] = { deps, fn, cleanup: prev?.cleanup }
          pendingEffects.push(() => {
            effects[idx]?.cleanup?.()
            effects[idx]!.cleanup = fn()
          })
        }
      },
    }))

    const { useDesktopScreen } = await import('../src/framework/sync/use-desktop-screen.ts')

    function render(updates = 0) {
      stateIdx = 0
      refIdx = 0
      effectIdx = 0
      pendingEffects = []
      latestHook = useDesktopScreen(connection, true, updates)
      const toRun = pendingEffects.splice(0)
      for (const run of toRun) run()
      return latestHook
    }

    render(0)
    await vi.waitFor(() => {
      render(0)
      expect(latestHook.transport).toBe('screencast')
      expect(latestHook.nativeWindowSupported).toBe(true)
      expect(latestHook.browserMode).toBe('headless')
    })

    // Open view mode
    await latestHook.toggle()
    render(0)
    await vi.waitFor(() => {
      render(0)
      expect(latestHook.opened).toBe(true)
      expect(latestHook.views).toHaveLength(2)
    })
    expect(latestHook.screen?.url).toBe('wss://gateway.example/ws/browser?ticket=view-tk')
    expect(latestHook.watchedScopeId).toBe('main')

    const callsBeforeSelect = fetchMock.mock.calls.length
    // Switching to worker-1 in view mode ONLY changes local watchedScopeId; zero network calls!
    await latestHook.selectView(workerView)
    render(0)
    expect(latestHook.watchedScopeId).toBe('worker-1')
    expect(latestHook.screen?.mode).toBe('view')
    expect(fetchMock.mock.calls.length).toBe(callsBeforeSelect)

    // Clicking canvas requests takeover on currently watched worker-1
    await latestHook.requestTakeover()
    render(0)
    expect(latestHook.screen?.mode).toBe('takeover')
    expect(latestHook.screen?.scopeId).toBe('worker-1')
    expect(latestHook.leaseId).toBe(42)

    // Switching back to main in takeover mode calls /api/desktop/focus without cutoverSeq
    await latestHook.selectView(mainView)
    render(0)
    expect(latestHook.watchedScopeId).toBe('main')
    expect(latestHook.focusedScopeId).toBe('main')
    const focusCall = fetchMock.mock.calls.find(([url]) => new URL(String(url)).pathname === '/api/desktop/focus')
    expect(focusCall).toBeDefined()
    const focusBody = JSON.parse(String(focusCall![1]?.body)) as Record<string, unknown>
    expect(focusBody.cutoverSeq).toBeUndefined()
    expect(focusBody.scopeId).toBe('main')

    // Switching to native headed mode releases takeover lease, posts browser-mode, refreshes views, and reconnects in view mode
    await latestHook.switchBrowserMode('headed')
    render(0)
    expect(latestHook.browserMode).toBe('headed')
    expect(latestHook.screen?.mode).toBe('view')
    expect(latestHook.watchedScopeId).toBe('main')
    expect(fetchMock.mock.calls.some(([url]) => new URL(String(url)).pathname === '/api/desktop/release')).toBe(true)
    expect(fetchMock.mock.calls.some(([url]) => new URL(String(url)).pathname === '/api/desktop/browser-mode')).toBe(true)
  })
})

describe('Screencast product UI labels and controls', () => {
  it('renders 内置浏览器 labels for screencast and preserves 云电脑 labels for vnc', async () => {
    vi.stubGlobal('navigator', { languages: ['zh-CN'], language: 'zh-CN', maxTouchPoints: 0 })
    const { syncI18nFromEnvironment: syncModuleLocale } = await import('../src/framework/i18n/index.ts')
    syncModuleLocale()
    let desktopViewport = true
    vi.doMock('../src/framework/components/viewport.ts', () => ({
      useAppViewport: () => ({ height: '800px', desktop: desktopViewport, narrowDesktop: false, finePointer: desktopViewport }),
    }))
    vi.doMock('../src/framework/sync/use-conversation.ts', () => ({
      conversationActions: { switchMode: vi.fn(), setTheme: vi.fn(), installAgy: vi.fn(), openThread: vi.fn() },
      useConversation: () => ({
        status: 'unconfigured',
        preferences: { theme: 'system', serverUrl: 'https://gateway.example', bearerToken: 'tok' },
        connection: { serverUrl: 'https://gateway.example', bearerToken: 'tok' },
        isDesktop: true,
        runtimeMode: 'local',
        localGateway: { running: true, agyPath: '/usr/local/bin/agy' },
        agyInstall: { pending: false },
        remoteProfile: null,
      }),
    }))
    const { CloudDesktopPane: Pane } = await import('../src/product/CloudDesktopPane.tsx')
    const { ConnectionSettings: Settings } = await import('../src/product/ConnectionSettings.tsx')
    const { TaskDrawer: DrawerView } = await import('../src/product/ActiveTasks.tsx')

    const baseScreen = {
      opened: true,
      screen: {
        url: 'wss://gateway.example/ws/browser?ticket=abc',
        mode: 'view' as const,
        leaseId: undefined,
        scopeId: 'main',
        revision: 1,
        transport: 'screencast' as const,
      },
      busy: false,
      error: '',
      change: vi.fn(),
      focusView: vi.fn(),
      selectView: vi.fn(),
      requestTakeover: vi.fn(),
      switchBrowserMode: vi.fn(),
      cutoverRef: { current: null },
      views: [],
      waits: [],
      focusedScopeId: 'main',
      watchedScopeId: 'main',
      switchingScopeId: undefined,
      modeSwitching: false,
      cdpConnected: true,
      leaseId: undefined,
      transport: 'screencast' as const,
      nativeWindowSupported: true,
      browserMode: 'headless' as const,
      toggle: vi.fn(),
      release: vi.fn(),
      releaseAndResume: vi.fn(),
      resumeWait: vi.fn(),
      cancelWait: vi.fn(),
      close: vi.fn(),
    }

    const screencastPaneHtml = renderToStaticMarkup(createElement(Pane, {
      desktop: true,
      screen: baseScreen,
    }))
    expect(screencastPaneHtml).toContain('内置浏览器')
    expect(screencastPaneHtml).toContain('原生窗口')
    expect(screencastPaneHtml).toContain('aria-label="内置浏览器画面"')
    expect(screencastPaneHtml).toContain('aria-label="网址"')

    const headedPaneHtml = renderToStaticMarkup(createElement(Pane, {
      desktop: true,
      screen: { ...baseScreen, browserMode: 'headed' },
    }))
    expect(headedPaneHtml).toContain('切回内置')

    const vncPaneHtml = renderToStaticMarkup(createElement(Pane, {
      desktop: true,
      screen: {
        ...baseScreen,
        transport: 'vnc',
        nativeWindowSupported: false,
        browserMode: 'external',
        screen: { ...baseScreen.screen, transport: 'vnc' },
      },
    }))
    expect(vncPaneHtml).toContain('云电脑')
    expect(vncPaneHtml).not.toContain('原生窗口')
    expect(vncPaneHtml).toContain('aria-label="云电脑画面"')

    const screencastSettingsHtml = renderToStaticMarkup(createElement<{ desktopScreen?: { opened: boolean; busy: boolean; transport?: 'vnc' | 'screencast'; onOpen: () => void } }>(Settings, {
      desktopScreen: { opened: false, busy: false, transport: 'screencast', onOpen: () => undefined },
    }))
    expect(screencastSettingsHtml).toContain('内置浏览器')
    expect(screencastSettingsHtml).toContain('aria-label="打开内置浏览器"')

    const vncSettingsHtml = renderToStaticMarkup(createElement<{ desktopScreen?: { opened: boolean; busy: boolean; transport?: 'vnc' | 'screencast'; onOpen: () => void } }>(Settings, {
      desktopScreen: { opened: false, busy: false, transport: 'vnc', onOpen: () => undefined },
    }))
    expect(vncSettingsHtml).toContain('云电脑')
    expect(vncSettingsHtml).toContain('aria-label="打开云电脑"')

    desktopViewport = false
    const screencastDrawerHtml = renderToStaticMarkup(createElement(DrawerView, {
      page: {
        tasks: [],
        total: 0,
        currentPage: 0,
        lastPage: 0,
        connected: true,
        error: null,
        retry: () => undefined,
        previous: () => undefined,
        next: () => undefined,
        reset: () => undefined,
      } as unknown as Parameters<typeof TaskDrawer>[0]['page'],
      onClose: () => undefined,
      interaction: { connected: true, dots: {}, onAction: async () => true },
      messages: new Map(),
      desktopScreen: { opened: false, busy: false, transport: 'screencast', onOpen: () => undefined },
    }))
    expect(screencastDrawerHtml).toContain('内置浏览器')
    expect(screencastDrawerHtml).toContain('查看或接管内置浏览器')

    const vncDrawerHtml = renderToStaticMarkup(createElement(DrawerView, {
      page: {
        tasks: [],
        total: 0,
        currentPage: 0,
        lastPage: 0,
        connected: true,
        error: null,
        retry: () => undefined,
        previous: () => undefined,
        next: () => undefined,
        reset: () => undefined,
      } as unknown as Parameters<typeof TaskDrawer>[0]['page'],
      onClose: () => undefined,
      interaction: { connected: true, dots: {}, onAction: async () => true },
      messages: new Map(),
      desktopScreen: { opened: false, busy: false, transport: 'vnc', onOpen: () => undefined },
    }))
    expect(vncDrawerHtml).toContain('云电脑')
    expect(vncDrawerHtml).toContain('查看或接管远程桌面')
  })
})
