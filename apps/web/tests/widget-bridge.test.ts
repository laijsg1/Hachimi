import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  TAILWIND_MARKER,
  WIDGET_HOST_TAURI_URL,
  WIDGET_HOST_WEB_URL,
  WIDGET_POINTER_FOCUS_WINDOW_MS,
  attachWidgetPortBridge,
  clampWidgetHeight,
  clearWidgetHtmlCache,
  createWidgetPool,
  detectNeedsTailwind,
  getCachedWidgetHtml,
  isAllowedWidgetLink,
  parseWidgetNotification,
  readWidgetThemeAndTokens,
  resolveWidgetHostUrl,
  setCachedWidgetHtml,
} from '../src/product/widget-bridge.ts'
import {
  loadTailwindBrowserScript,
  resetTailwindScriptCacheForTest,
} from '../src/framework/components/widget-tailwind-loader.ts'

afterEach(() => {
  clearWidgetHtmlCache()
  resetTailwindScriptCacheForTest()
})

describe('widget host URL & runtime detection', () => {
  it('selects Tauri custom URI scheme when __TAURI_INTERNALS__ is present', () => {
    expect(resolveWidgetHostUrl({ __TAURI_INTERNALS__: {} })).toBe(WIDGET_HOST_TAURI_URL)
    expect(resolveWidgetHostUrl({})).toBe(WIDGET_HOST_WEB_URL)
    expect(resolveWidgetHostUrl(undefined)).toBe(WIDGET_HOST_WEB_URL)
  })
})

describe('Tailwind marker & cached loader', () => {
  it('detects the hachimi tailwind marker', () => {
    expect(detectNeedsTailwind(`<!doctype html>${TAILWIND_MARKER}<div>hi</div>`)).toBe(true)
    expect(detectNeedsTailwind('<!doctype html><div>plain</div>')).toBe(false)
  })

  it('fetches bundled Tailwind script once and caches across calls, retrying after failure', async () => {
    const failingFetcher = vi.fn(async () => new Response('missing', { status: 500 }))
    await expect(loadTailwindBrowserScript(failingFetcher)).rejects.toThrow(/500/u)
    expect(failingFetcher).toHaveBeenCalledTimes(1)

    const okFetcher = vi.fn(async () => new Response('/* tailwind runtime */', { status: 200 }))
    const [first, second] = await Promise.all([
      loadTailwindBrowserScript(okFetcher),
      loadTailwindBrowserScript(okFetcher),
    ])
    const third = await loadTailwindBrowserScript(okFetcher)
    expect(first).toBe('/* tailwind runtime */')
    expect(second).toBe('/* tailwind runtime */')
    expect(third).toBe('/* tailwind runtime */')
    expect(okFetcher).toHaveBeenCalledTimes(1)
  })
})

describe('theme tokens', () => {
  const requiredTokens = [
    '--background',
    '--content',
    '--card',
    '--sidebar',
    '--card-border',
    '--border',
    '--foreground',
    '--muted-foreground',
    '--placeholder',
    '--code-foreground',
    '--primary',
    '--primary-foreground',
    '--secondary',
    '--secondary-foreground',
    '--accent',
    '--link',
    '--success',
    '--warning',
    '--error',
    '--chart-1',
    '--chart-2',
    '--chart-3',
    '--chart-4',
    '--chart-5',
    '--chart-6',
  ]

  it('produces complete agy-compatible light and dark semantic token sets', () => {
    const lightRoot = { dataset: { theme: 'light' } } as unknown as HTMLElement
    const darkRoot = { dataset: { theme: 'dark' } } as unknown as HTMLElement

    const light = readWidgetThemeAndTokens(lightRoot)
    const dark = readWidgetThemeAndTokens(darkRoot)

    expect(light.theme).toBe('light')
    expect(dark.theme).toBe('dark')
    for (const token of requiredTokens) {
      expect(light.tokens[token]).toBeTruthy()
      expect(dark.tokens[token]).toBeTruthy()
    }
    expect(light.tokens['--background']).not.toBe(dark.tokens['--background'])
    expect(light.tokens['--foreground']).not.toBe(dark.tokens['--foreground'])
  })
})

describe('notification parsing & link validation', () => {
  it('validates allowed external http/https widget links strictly', () => {
    expect(isAllowedWidgetLink('https://example.com/path?a=1')).toBe(true)
    expect(isAllowedWidgetLink('http://localhost:8080/test')).toBe(true)
    expect(isAllowedWidgetLink('javascript:alert(1)')).toBe(false)
    expect(isAllowedWidgetLink('data:text/html,<script>alert(1)</script>')).toBe(false)
    expect(isAllowedWidgetLink('file:///etc/passwd')).toBe(false)
    expect(isAllowedWidgetLink('https://user:pass@example.com/')).toBe(false)
    expect(isAllowedWidgetLink('https://example.com/has space')).toBe(false)
  })

  it('parses valid JSON-RPC notifications and rejects malformed inputs', () => {
    expect(parseWidgetNotification({
      jsonrpc: '2.0',
      method: 'ui/notifications/size-changed',
      params: { height: 245.2 },
    })).toEqual({
      method: 'ui/notifications/size-changed',
      params: { height: 246 },
    })
    expect(parseWidgetNotification({
      jsonrpc: '2.0',
      method: 'ui/notifications/size-changed',
      params: { height: -10 },
    })).toBeNull()
    expect(parseWidgetNotification({
      jsonrpc: '2.0',
      method: 'ui/open-link',
      params: { url: 'https://example.com/docs' },
    })).toEqual({
      method: 'ui/open-link',
      params: { url: 'https://example.com/docs' },
    })
    expect(parseWidgetNotification({
      jsonrpc: '2.0',
      method: 'ui/open-link',
      params: { url: 'javascript:void(0)' },
    })).toBeNull()
    expect(clampWidgetHeight(12)).toBe(32)
    expect(clampWidgetHeight(99999)).toBe(8000)
    expect(clampWidgetHeight(Number.NaN)).toBeNull()
  })
})

describe('HTML cache & LRU iframe pool', () => {
  it('caches HTML per connection version and URL', () => {
    setCachedWidgetHtml(1, '/api/attachments/a', '<div>v1</div>')
    expect(getCachedWidgetHtml(1, '/api/attachments/a')).toBe('<div>v1</div>')
    expect(getCachedWidgetHtml(2, '/api/attachments/a')).toBeUndefined()
  })

  it('evicts oldest unpinned widgets when pool exceeds mobile/desktop cap', () => {
    let limit = 3
    const pool = createWidgetPool(() => limit)
    const evicted: string[] = []

    pool.acquire('w1', { onEvict: () => evicted.push('w1') })
    pool.acquire('w2', { onEvict: () => evicted.push('w2') })
    pool.acquire('w3', { onEvict: () => evicted.push('w3') })
    pool.touch('w1')
    pool.acquire('w4', { onEvict: () => evicted.push('w4') })

    expect(evicted).toEqual(['w2'])
    expect(pool.has('w1')).toBe(true)
    expect(pool.has('w2')).toBe(false)
    expect(pool.has('w3')).toBe(true)
    expect(pool.has('w4')).toBe(true)

    pool.acquire('modal', { pinned: true, onEvict: () => evicted.push('modal') })
    expect(evicted).toEqual(['w2'])
    expect(pool.has('modal')).toBe(true)

    limit = 2
    pool.enforceLimit()
    expect(evicted).toEqual(['w2', 'w3'])
    expect(pool.has('modal')).toBe(true)
    expect(pool.has('w1')).toBe(true)
    expect(pool.has('w4')).toBe(true)
  })
})

describe('MessagePort bridge security & lifecycle', () => {
  it('verifies iframe source, queues render until handshake, and gates ui/open-link on focus/interaction', async () => {
    let transferredPort: MessagePort | null = null
    const postToIframe = vi.fn((_msg: unknown, _origin: string, transfer?: Transferable[]) => {
      transferredPort = (transfer?.[0] as MessagePort | undefined) ?? null
    })
    const fakeContentWindow = { postMessage: postToIframe } as unknown as Window
    const fakeIframe = { contentWindow: fakeContentWindow } as unknown as HTMLIFrameElement

    let currentTime = 10_000
    let activeEl: Element | null = null
    const sizes: number[] = []
    const openedUrls: string[] = []
    const receivedByWidget: unknown[] = []

    let resolveSize!: () => void
    const gotSize = new Promise<void>((r) => { resolveSize = r })
    let resolveWidgetMsgs!: () => void
    const gotTwoWidgetMsgs = new Promise<void>((r) => { resolveWidgetMsgs = r })
    let resolveLinks!: () => void
    const gotTwoLinks = new Promise<void>((r) => { resolveLinks = r })

    const bridge = attachWidgetPortBridge({
      iframe: fakeIframe,
      onSizeChanged: (height) => {
        sizes.push(height)
        resolveSize()
      },
      onOpenLink: (url) => {
        openedUrls.push(url)
        if (openedUrls.length >= 2) resolveLinks()
      },
      now: () => currentTime,
      getActiveElement: () => activeEl,
    })

    // Queue render before handshake completes
    bridge.sendRender({
      html: '<div>hello</div>',
      needsTailwind: false,
      theme: 'light',
      tokens: { '--foreground': '#111113' },
    })

    // Handshake via init()
    bridge.init()
    expect(postToIframe).toHaveBeenCalledTimes(1)
    expect(transferredPort).not.toBeNull()

    // Duplicate init() must be ignored
    bridge.init()
    expect(postToIframe).toHaveBeenCalledTimes(1)

    const widgetPort = transferredPort!
    widgetPort.onmessage = (event) => {
      receivedByWidget.push(event.data)
      if (receivedByWidget.length >= 2) resolveWidgetMsgs()
    }
    widgetPort.start()

    // Send host-context update
    bridge.sendHostContext({ theme: 'dark', tokens: { '--foreground': '#f4f4f5' } })

    // Unfocused background open-link attempt (ordered before size-changed) must be ignored
    widgetPort.postMessage({
      jsonrpc: '2.0',
      method: 'ui/open-link',
      params: { url: 'https://blocked.example.com' },
    })

    // Send size-changed from widget
    widgetPort.postMessage({
      jsonrpc: '2.0',
      method: 'ui/notifications/size-changed',
      params: { height: 320 },
    })

    await Promise.all([gotSize, gotTwoWidgetMsgs])

    expect(sizes).toEqual([320])
    expect(openedUrls).toEqual([])
    expect(receivedByWidget[0]).toMatchObject({
      jsonrpc: '2.0',
      method: 'ui/notifications/render',
    })
    expect(receivedByWidget[1]).toMatchObject({
      jsonrpc: '2.0',
      method: 'ui/notifications/host-context-changed',
    })

    // Pointer interaction inside focus window allows open-link
    bridge.markPointerInteraction()
    currentTime += WIDGET_POINTER_FOCUS_WINDOW_MS - 100
    widgetPort.postMessage({
      jsonrpc: '2.0',
      method: 'ui/open-link',
      params: { url: 'https://allowed-pointer.example.com' },
    })

    // Active element focus also allows open-link after pointer window expires
    currentTime += WIDGET_POINTER_FOCUS_WINDOW_MS + 1000
    activeEl = fakeIframe
    widgetPort.postMessage({
      jsonrpc: '2.0',
      method: 'ui/open-link',
      params: { url: 'https://allowed-focus.example.com' },
    })

    await gotTwoLinks

    expect(openedUrls).toEqual([
      'https://allowed-pointer.example.com',
      'https://allowed-focus.example.com',
    ])
    bridge.destroy()
    widgetPort.close()
  })

  it('supports ping() before handshake and stops pinging once port is initialized', () => {
    const postToIframe = vi.fn()
    const fakeContentWindow = { postMessage: postToIframe } as unknown as Window
    const fakeIframe = { contentWindow: fakeContentWindow } as unknown as HTMLIFrameElement

    const bridge = attachWidgetPortBridge({
      iframe: fakeIframe,
      onSizeChanged: () => {},
      onOpenLink: () => {},
    })

    bridge.ping()
    expect(postToIframe).toHaveBeenCalledTimes(1)
    expect(postToIframe).toHaveBeenLastCalledWith({ type: 'hachimi:widget-ping' }, '*')

    bridge.init()
    expect(postToIframe).toHaveBeenCalledTimes(2)
    expect(postToIframe).toHaveBeenLastCalledWith(
      { type: 'hachimi:widget-init' },
      '*',
      expect.any(Array),
    )

    // Subsequent ping after port is established must be a no-op
    bridge.ping()
    expect(postToIframe).toHaveBeenCalledTimes(2)

    bridge.destroy()
  })
})

describe('static CSP & sandbox host invariants', () => {
  it('enforces zero-network CSP and prelude hardening in public/widget-host.html', () => {
    const hostHtml = readFileSync(
      fileURLToPath(new URL('../public/widget-host.html', import.meta.url)),
      'utf8',
    )
    expect(hostHtml).toContain(
      `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none';`,
    )
    expect(hostHtml).toContain('x-dns-prefetch-control')
    for (const api of [
      'RTCPeerConnection',
      'webkitRTCPeerConnection',
      'mozRTCPeerConnection',
      'WebSocket',
      'EventSource',
      'Worker',
      'SharedWorker',
      'WebTransport',
      'fetch',
      'XMLHttpRequest',
      'sendBeacon',
    ]) {
      expect(hostHtml).toContain(api)
    }
    expect(hostHtml).toContain('MutationObserver')
    expect(hostHtml).toContain('hachimi:widget-init')
    expect(hostHtml).toContain('hachimi:widget-ping')
    expect(hostHtml).toContain('hachimi:widget-ready')
    expect(hostHtml).toContain('DOMContentLoaded')
    expect(hostHtml).toContain('pendingRenderParams')
    expect(hostHtml).toContain('ui/notifications/render')
    expect(hostHtml).toContain('ui/notifications/host-context-changed')
    expect(hostHtml).toContain('themechange')
    expect(hostHtml).toContain('ui/notifications/size-changed')
    expect(hostHtml).toContain('ui/open-link')
    expect(hostHtml).toContain('event.isTrusted')
  })

  it('constrains frame-src in web index.html and Tauri tauri.conf.json', () => {
    const indexHtml = readFileSync(
      fileURLToPath(new URL('../index.html', import.meta.url)),
      'utf8',
    )
    expect(indexHtml).toContain("frame-src 'self' hachimi-widget:")

    const tauriConf = JSON.parse(
      readFileSync(
        fileURLToPath(new URL('../../desktop/src-tauri/tauri.conf.json', import.meta.url)),
        'utf8',
      ),
    ) as { app?: { security?: { csp?: string } } }
    expect(tauriConf.app?.security?.csp).toContain("frame-src 'self' hachimi-widget:")
  })
})
