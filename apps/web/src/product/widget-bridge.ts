import {
  TAILWIND_MARKER,
  detectNeedsTailwind,
  loadTailwindBrowserScript,
} from '../framework/components/widget-tailwind-loader.ts'

export { TAILWIND_MARKER, detectNeedsTailwind, loadTailwindBrowserScript }

export const WIDGET_HOST_TAURI_URL = 'hachimi-widget://localhost/widget-host.html'
export const WIDGET_HOST_WEB_URL = '/widget-host.html'
export const WIDGET_INLINE_MAX_HEIGHT_MOBILE = 450
export const WIDGET_INLINE_MAX_HEIGHT_DESKTOP = 800
export const WIDGET_POOL_LIMIT_MOBILE = 3
export const WIDGET_POOL_LIMIT_DESKTOP = 6
export const WIDGET_MIN_HEIGHT = 32
export const WIDGET_MAX_REPORTED_HEIGHT = 8000
export const WIDGET_POINTER_FOCUS_WINDOW_MS = 2500

export type WidgetTheme = 'light' | 'dark'
export type WidgetTokens = Record<string, string>

export interface WidgetRenderPayload {
  html: string
  needsTailwind: boolean
  tailwindScript?: string
  theme: WidgetTheme
  tokens: WidgetTokens
}

export interface WidgetHostContextPayload {
  theme: WidgetTheme
  tokens: WidgetTokens
}

export type WidgetIncomingNotification =
  | { method: 'ui/notifications/size-changed'; params: { height: number } }
  | { method: 'ui/open-link'; params: { url: string } }

interface TauriWindowLike {
  __TAURI_INTERNALS__?: unknown
}

export function isTauriRuntime(win: unknown = typeof window !== 'undefined' ? window : undefined): boolean {
  return Boolean(win && typeof win === 'object' && '__TAURI_INTERNALS__' in (win as TauriWindowLike))
}

export function resolveWidgetHostUrl(win?: unknown): string {
  return isTauriRuntime(win) ? WIDGET_HOST_TAURI_URL : WIDGET_HOST_WEB_URL
}

const LIGHT_DEFAULT_TOKENS: WidgetTokens = {
  '--background': '#ffffff',
  '--content': '#f7f7f9',
  '--card': '#ffffff',
  '--sidebar': '#f6f6f8',
  '--card-border': 'rgba(17, 17, 19, 0.09)',
  '--border': 'rgba(17, 17, 19, 0.075)',
  '--foreground': '#111113',
  '--muted-foreground': '#626268',
  '--placeholder': '#7a7a82',
  '--code-foreground': '#1c1c1e',
  '--primary': '#1c1c1e',
  '--primary-foreground': '#ffffff',
  '--secondary': '#f3f3f5',
  '--secondary-foreground': '#111113',
  '--accent': '#eaeaef',
  '--link': '#0a66e6',
  '--success': '#268a4d',
  '--warning': '#b7791f',
  '--error': '#c1323f',
  '--chart-1': '#4f56d9',
  '--chart-2': '#169870',
  '--chart-3': '#d18426',
  '--chart-4': '#d64c68',
  '--chart-5': '#0d8fa6',
  '--chart-6': '#7c5cd6',
}

const DARK_DEFAULT_TOKENS: WidgetTokens = {
  '--background': '#111113',
  '--content': '#151518',
  '--card': '#1b1b1e',
  '--sidebar': '#161619',
  '--card-border': 'rgba(255, 255, 255, 0.11)',
  '--border': 'rgba(255, 255, 255, 0.085)',
  '--foreground': '#f4f4f5',
  '--muted-foreground': '#a8a8b0',
  '--placeholder': '#8e8e96',
  '--code-foreground': '#e4e4e7',
  '--primary': '#f4f4f5',
  '--primary-foreground': '#141416',
  '--secondary': '#222226',
  '--secondary-foreground': '#f4f4f5',
  '--accent': '#2a2a30',
  '--link': '#6aa9ff',
  '--success': '#5cc47b',
  '--warning': '#e3b056',
  '--error': '#f8868f',
  '--chart-1': '#818cf8',
  '--chart-2': '#34d399',
  '--chart-3': '#f5b855',
  '--chart-4': '#fb7185',
  '--chart-5': '#38bdf8',
  '--chart-6': '#a78bfa',
}

function readCssVar(style: CSSStyleDeclaration | null, name: string, fallback: string): string {
  const value = style?.getPropertyValue(name)?.trim()
  return value || fallback
}

export function readWidgetThemeAndTokens(
  root: HTMLElement | null = typeof document !== 'undefined' ? document.documentElement : null,
): WidgetHostContextPayload {
  const theme: WidgetTheme = root?.dataset.theme === 'dark' ? 'dark' : 'light'
  const defaults = theme === 'dark' ? DARK_DEFAULT_TOKENS : LIGHT_DEFAULT_TOKENS
  const style = root && typeof getComputedStyle === 'function' ? getComputedStyle(root) : null

  const background = readCssVar(style, '--background', defaults['--background']!)
  const border = readCssVar(style, '--border', defaults['--border']!)
  const foreground = readCssVar(style, '--foreground', defaults['--foreground']!)
  const primary = readCssVar(style, '--primary', defaults['--primary']!)

  const tokens: WidgetTokens = {
    '--background': background,
    '--content': readCssVar(style, '--content', defaults['--content']!),
    '--card': readCssVar(style, '--card', defaults['--card']!),
    '--sidebar': readCssVar(style, '--dot-sidebar', defaults['--sidebar']!),
    '--card-border': readCssVar(style, '--card-border', defaults['--card-border']!),
    '--border': border,
    '--foreground': foreground,
    '--muted-foreground': readCssVar(style, '--muted-foreground', defaults['--muted-foreground']!),
    '--placeholder': readCssVar(style, '--timestamp', defaults['--placeholder']!),
    '--code-foreground': readCssVar(style, '--code-foreground', theme === 'dark' ? defaults['--code-foreground']! : primary),
    '--primary': primary,
    '--primary-foreground': readCssVar(style, '--primary-foreground', defaults['--primary-foreground']!),
    '--secondary': readCssVar(style, '--secondary', defaults['--secondary']!),
    '--secondary-foreground': readCssVar(style, '--secondary-foreground', foreground),
    '--accent': readCssVar(style, '--accent', defaults['--accent']!),
    '--link': readCssVar(style, '--link', theme === 'dark' ? defaults['--link']! : readCssVar(style, '--dot-glow', defaults['--link']!)),
    '--success': readCssVar(style, '--dot-connected', defaults['--success']!),
    '--warning': readCssVar(style, '--dot-reconnecting', defaults['--warning']!),
    '--error': readCssVar(style, '--destructive', defaults['--error']!),
    '--chart-1': defaults['--chart-1']!,
    '--chart-2': defaults['--chart-2']!,
    '--chart-3': defaults['--chart-3']!,
    '--chart-4': defaults['--chart-4']!,
    '--chart-5': defaults['--chart-5']!,
    '--chart-6': defaults['--chart-6']!,
  }

  return { theme, tokens }
}

export function clampWidgetHeight(height: number): number | null {
  if (!Number.isFinite(height) || height <= 0) return null
  return Math.max(WIDGET_MIN_HEIGHT, Math.min(WIDGET_MAX_REPORTED_HEIGHT, Math.ceil(height)))
}

export function isAllowedWidgetLink(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl || /[\s\p{Cc}\\]/u.test(rawUrl)) return false
  try {
    const parsed = new URL(rawUrl)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && Boolean(parsed.hostname)
      && !parsed.username
      && !parsed.password
  } catch {
    return false
  }
}

export function parseWidgetNotification(data: unknown): WidgetIncomingNotification | null {
  if (!data || typeof data !== 'object') return null
  const record = data as Record<string, unknown>
  if (record.jsonrpc !== '2.0' || typeof record.method !== 'string') return null
  const params = record.params
  if (!params || typeof params !== 'object') return null
  const paramRecord = params as Record<string, unknown>

  if (record.method === 'ui/notifications/size-changed') {
    const height = typeof paramRecord.height === 'number' ? clampWidgetHeight(paramRecord.height) : null
    if (height === null) return null
    return { method: 'ui/notifications/size-changed', params: { height } }
  }

  if (record.method === 'ui/open-link') {
    const url = typeof paramRecord.url === 'string' ? paramRecord.url : ''
    if (!isAllowedWidgetLink(url)) return null
    return { method: 'ui/open-link', params: { url } }
  }

  return null
}

const MAX_HTML_CACHE_ENTRIES = 24
const widgetHtmlCache = new Map<string, string>()

function htmlCacheKey(version: number, url: string): string {
  return `${version}:${url}`
}

export function getCachedWidgetHtml(version: number, url: string): string | undefined {
  const key = htmlCacheKey(version, url)
  const hit = widgetHtmlCache.get(key)
  if (hit !== undefined) {
    widgetHtmlCache.delete(key)
    widgetHtmlCache.set(key, hit)
  }
  return hit
}

export function setCachedWidgetHtml(version: number, url: string, html: string): void {
  const key = htmlCacheKey(version, url)
  widgetHtmlCache.delete(key)
  while (widgetHtmlCache.size >= MAX_HTML_CACHE_ENTRIES) {
    const oldest = widgetHtmlCache.keys().next().value
    if (oldest === undefined) break
    widgetHtmlCache.delete(oldest)
  }
  widgetHtmlCache.set(key, html)
}

export function clearWidgetHtmlCache(): void {
  widgetHtmlCache.clear()
}

interface PoolEntry {
  id: string
  pinned: boolean
  onEvict: () => void
}

export interface WidgetPool {
  acquire: (id: string, options: { pinned?: boolean; onEvict: () => void }) => void
  touch: (id: string) => void
  release: (id: string) => void
  enforceLimit: () => void
  size: () => number
  has: (id: string) => boolean
}

export function createWidgetPool(getLimit: () => number): WidgetPool {
  const entries = new Map<string, PoolEntry>()

  function evictOverflow(): void {
    const limit = Math.max(1, getLimit())
    let nonPinnedCount = 0
    for (const entry of entries.values()) {
      if (!entry.pinned) nonPinnedCount += 1
    }
    if (nonPinnedCount <= limit) return

    const toEvict: PoolEntry[] = []
    for (const entry of entries.values()) {
      if (nonPinnedCount <= limit) break
      if (entry.pinned) continue
      toEvict.push(entry)
      nonPinnedCount -= 1
    }
    for (const entry of toEvict) {
      entries.delete(entry.id)
      entry.onEvict()
    }
  }

  return {
    acquire(id, { pinned = false, onEvict }) {
      entries.delete(id)
      entries.set(id, { id, pinned, onEvict })
      evictOverflow()
    },
    touch(id) {
      const existing = entries.get(id)
      if (!existing) return
      entries.delete(id)
      entries.set(id, existing)
    },
    release(id) {
      entries.delete(id)
    },
    enforceLimit() {
      evictOverflow()
    },
    size() {
      return entries.size
    },
    has(id) {
      return entries.has(id)
    },
  }
}

export function currentWidgetPoolLimit(): number {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return WIDGET_POOL_LIMIT_DESKTOP
  }
  return window.matchMedia('(max-width: 639px)').matches
    ? WIDGET_POOL_LIMIT_MOBILE
    : WIDGET_POOL_LIMIT_DESKTOP
}

export const defaultWidgetPool: WidgetPool = createWidgetPool(currentWidgetPoolLimit)

export interface WidgetPortBridgeOptions {
  iframe: HTMLIFrameElement
  onSizeChanged: (height: number) => void
  onOpenLink: (url: string) => void
  onConnected?: () => void
  now?: () => number
  getActiveElement?: () => Element | null
  createChannel?: () => MessageChannel
}

export interface WidgetBridgeHandle {
  init: () => void
  ping: () => void
  sendRender: (payload: WidgetRenderPayload) => void
  sendHostContext: (payload: WidgetHostContextPayload) => void
  markPointerInteraction: () => void
  destroy: () => void
}

export function attachWidgetPortBridge(options: WidgetPortBridgeOptions): WidgetBridgeHandle {
  const {
    iframe,
    onSizeChanged,
    onOpenLink,
    onConnected,
    now = () => Date.now(),
    getActiveElement = () => (typeof document !== 'undefined' ? document.activeElement : null),
    createChannel = () => new MessageChannel(),
  } = options

  let port: MessagePort | null = null
  let pendingRender: WidgetRenderPayload | null = null
  let pendingContext: WidgetHostContextPayload | null = null
  let destroyed = false
  let lastPointerInteractionAt = 0

  function canOpenLinkNow(): boolean {
    if (getActiveElement() === iframe) return true
    return lastPointerInteractionAt > 0 && (now() - lastPointerInteractionAt) <= WIDGET_POINTER_FOCUS_WINDOW_MS
  }

  function postOnPort(message: unknown): void {
    if (!port || destroyed) return
    try {
      port.postMessage(message)
    } catch {
      // Ignore post errors if iframe detached concurrently
    }
  }

  function flushPending(): void {
    if (!port || destroyed) return
    if (pendingRender) {
      const payload = pendingRender
      pendingRender = null
      postOnPort({
        jsonrpc: '2.0',
        method: 'ui/notifications/render',
        params: payload,
      })
    }
    if (pendingContext) {
      const payload = pendingContext
      pendingContext = null
      postOnPort({
        jsonrpc: '2.0',
        method: 'ui/notifications/host-context-changed',
        params: payload,
      })
    }
  }

  function init(): void {
    if (destroyed || port) return
    const targetWindow = iframe.contentWindow
    if (!targetWindow) return
    const channel = createChannel()
    port = channel.port1
    port.onmessage = (event: MessageEvent) => {
      if (destroyed) return
      const notification = parseWidgetNotification(event.data)
      if (!notification) return
      if (notification.method === 'ui/notifications/size-changed') {
        onSizeChanged(notification.params.height)
      } else if (notification.method === 'ui/open-link') {
        if (canOpenLinkNow()) {
          onOpenLink(notification.params.url)
        }
      }
    }
    if (typeof port.start === 'function') port.start()
    try {
      targetWindow.postMessage({ type: 'hachimi:widget-init' }, '*', [channel.port2])
    } catch {
      port.close()
      port = null
      return
    }
    onConnected?.()
    flushPending()
  }

  function ping(): void {
    if (destroyed || port) return
    const targetWindow = iframe.contentWindow
    if (!targetWindow) return
    try {
      targetWindow.postMessage({ type: 'hachimi:widget-ping' }, '*')
    } catch {
      // Ignore post errors if iframe detached concurrently
    }
  }

  function handleWindowMessage(event: MessageEvent): void {
    if (destroyed) return
    if (!iframe.contentWindow || event.source !== iframe.contentWindow) return
    const data = event.data as { type?: unknown } | null
    if (data && typeof data === 'object' && data.type === 'hachimi:widget-ready') {
      init()
    }
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('message', handleWindowMessage)
  }

  return {
    init,
    ping,
    sendRender(payload) {
      if (destroyed) return
      pendingRender = payload
      pendingContext = null
      if (port) flushPending()
    },
    sendHostContext(payload) {
      if (destroyed) return
      if (pendingRender) {
        pendingRender = { ...pendingRender, theme: payload.theme, tokens: payload.tokens }
        return
      }
      pendingContext = payload
      if (port) flushPending()
    },
    markPointerInteraction() {
      lastPointerInteractionAt = now()
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      if (typeof window !== 'undefined') {
        window.removeEventListener('message', handleWindowMessage)
      }
      if (port) {
        port.onmessage = null
        try {
          port.close()
        } catch {
          // Ignore close errors
        }
        port = null
      }
      pendingRender = null
      pendingContext = null
    },
  }
}
