import { Download, Maximize2, RotateCw, X } from 'lucide-react'
import { memo, useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Attachment } from '@hachimi/protocol'
import {
  useAbortableResource,
  useDocumentThemeKey,
  useElementIntersecting,
  useIsNarrowViewport,
  useManagedEffect,
} from '../framework/components/use-widget-effects.ts'
import { useI18n } from '../framework/i18n/index.ts'
import { openExternalUrl } from '../framework/native/external-url.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import '../widget-frame.css'
import {
  WIDGET_INLINE_MAX_HEIGHT_DESKTOP,
  WIDGET_INLINE_MAX_HEIGHT_MOBILE,
  attachWidgetPortBridge,
  defaultWidgetPool,
  detectNeedsTailwind,
  getCachedWidgetHtml,
  loadTailwindBrowserScript,
  readWidgetThemeAndTokens,
  resolveWidgetHostUrl,
  setCachedWidgetHtml,
} from './widget-bridge.ts'
import type { WidgetBridgeHandle } from './widget-bridge.ts'

export interface WidgetFrameProps {
  attachment: Pick<Attachment, 'id' | 'name' | 'url'>
  version: number
  title?: string
  mode?: 'inline' | 'fullscreen'
  onDownload?: () => void | Promise<void>
  className?: string
  fetchHtml?: (signal: AbortSignal) => Promise<string>
}

export interface WidgetFullscreenModalProps {
  attachment: Pick<Attachment, 'id' | 'name' | 'url'>
  version: number
  title?: string
  onClose: () => void
  onDownload?: () => void | Promise<void>
  fetchHtml?: (signal: AbortSignal) => Promise<string>
}

interface LoadedWidgetAsset {
  html: string
  needsTailwind: boolean
  tailwindScript?: string
}

function widgetCopy(locale: string) {
  const isZh = locale.toLowerCase().startsWith('zh')
  return isZh
    ? {
      loading: '正在加载交互组件…',
      failed: '交互组件加载失败',
      retry: '重试',
      download: '下载原文件',
      expand: '全屏查看',
      close: '关闭全屏视图',
      paused: '交互视图已暂停以节省内存',
      restore: '点击恢复显示',
    }
    : {
      loading: 'Loading interactive widget…',
      failed: 'Failed to load interactive widget',
      retry: 'Retry',
      download: 'Download HTML',
      expand: 'Expand fullscreen',
      close: 'Close fullscreen view',
      paused: 'Interactive widget paused to save memory',
      restore: 'Tap to restore',
    }
}

export const WidgetFullscreenModal = memo(function WidgetFullscreenModal({
  attachment,
  version,
  title,
  onClose,
  onDownload,
  fetchHtml,
}: WidgetFullscreenModalProps) {
  const { locale } = useI18n()
  const copy = widgetCopy(locale)
  const displayTitle = title?.trim() || attachment.name
  const dialogRef = useRef<HTMLDialogElement>(null)

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (!dialog.open) dialog.showModal()
    return () => {
      if (dialog.open) dialog.close()
    }
  }, [])

  const modal = (
    <dialog
      ref={dialogRef}
      className="widget-fullscreen-modal"
      aria-label={displayTitle}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="widget-fullscreen-shell">
        <header className="widget-fullscreen-header">
          <span className="widget-fullscreen-title" title={displayTitle}>{displayTitle}</span>
          <div className="widget-fullscreen-actions">
            {onDownload && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="widget-fullscreen-action-btn"
                aria-label={copy.download}
                title={copy.download}
                onClick={() => void onDownload()}
              >
                <Download aria-hidden="true" className="size-4" />
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="widget-fullscreen-action-btn"
              aria-label={copy.close}
              title={copy.close}
              onClick={onClose}
            >
              <X aria-hidden="true" className="size-4" />
            </Button>
          </div>
        </header>
        <div className="widget-fullscreen-body">
          <WidgetFrame
            attachment={attachment}
            version={version}
            title={displayTitle}
            mode="fullscreen"
            onDownload={onDownload}
            fetchHtml={fetchHtml}
          />
        </div>
      </div>
    </dialog>
  )
  return typeof document !== 'undefined' && document.body ? createPortal(modal, document.body) : modal
})

export const WidgetFrame = memo(function WidgetFrame({
  attachment,
  version,
  title,
  mode = 'inline',
  onDownload,
  className,
  fetchHtml,
}: WidgetFrameProps) {
  const { locale } = useI18n()
  const copy = widgetCopy(locale)
  const displayTitle = title?.trim() || attachment.name
  const instanceId = useId()
  const isFullscreen = mode === 'fullscreen'
  const isNarrow = useIsNarrowViewport(640)
  const themeKey = useDocumentThemeKey()
  const containerRef = useRef<HTMLDivElement>(null)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const iframeLoadedRef = useRef(false)
  const bridgeRef = useRef<WidgetBridgeHandle | null>(null)
  const [measuredHeight, setMeasuredHeight] = useState<number>(160)
  const [hasMeasured, setHasMeasured] = useState(false)
  const [evicted, setEvicted] = useState(false)
  const [reloadToken, setReloadToken] = useState(0)
  const [fullscreenOpen, setFullscreenOpen] = useState(false)

  const intersecting = useElementIntersecting(containerRef, !isFullscreen, '200px')
  const shouldActivate = isFullscreen || (intersecting && !evicted)

  // Reset eviction once scrolled out of view so returning to viewport auto-restores
  useManagedEffect(() => {
    if (!isFullscreen && !intersecting && evicted) {
      setEvicted(false)
    }
  }, [isFullscreen, intersecting, evicted])

  // Enforce mobile/desktop pool cap whenever viewport width crosses 640px
  useManagedEffect(() => {
    defaultWidgetPool.enforceLimit()
  }, [isNarrow])

  const loadWidgetAsset = useCallback(async (signal: AbortSignal): Promise<LoadedWidgetAsset> => {
    let html = getCachedWidgetHtml(version, attachment.url)
    if (html === undefined) {
      if (fetchHtml) {
        html = await fetchHtml(signal)
      } else {
        const blob = await conversationActions.attachment(version, attachment.url, signal)
        html = await blob.text()
      }
      signal.throwIfAborted()
      setCachedWidgetHtml(version, attachment.url, html)
    }
    const needsTailwind = detectNeedsTailwind(html)
    const tailwindScript = needsTailwind ? await loadTailwindBrowserScript() : undefined
    signal.throwIfAborted()
    return { html, needsTailwind, tailwindScript }
  }, [version, attachment.url, fetchHtml])

  const resourceKey = `${version}:${attachment.id}:${attachment.url}`
  const asset = useAbortableResource<LoadedWidgetAsset>(
    resourceKey,
    shouldActivate,
    reloadToken,
    loadWidgetAsset,
    null,
  )

  const poolActive = shouldActivate && asset.status === 'ready' && asset.data !== null

  useManagedEffect(() => {
    if (!poolActive) {
      defaultWidgetPool.release(instanceId)
      return
    }
    defaultWidgetPool.acquire(instanceId, {
      pinned: isFullscreen,
      onEvict: () => setEvicted(true),
    })
    return () => defaultWidgetPool.release(instanceId)
  }, [poolActive, instanceId, isFullscreen])

  const mountIframe = poolActive && !evicted

  // Attach MessagePort bridge whenever iframe mounts
  useManagedEffect(() => {
    if (!mountIframe) {
      iframeLoadedRef.current = false
      return
    }
    const iframe = iframeRef.current
    if (!iframe) return
    const bridge = attachWidgetPortBridge({
      iframe,
      onSizeChanged: (height) => {
        setMeasuredHeight(height)
        setHasMeasured(true)
      },
      onOpenLink: (url) => {
        void openExternalUrl(url).catch(() => undefined)
      },
    })
    bridgeRef.current = bridge
    if (iframeLoadedRef.current) {
      bridge.init()
    } else {
      bridge.ping()
    }
    return () => {
      iframeLoadedRef.current = false
      bridge.destroy()
      if (bridgeRef.current === bridge) bridgeRef.current = null
    }
  }, [mountIframe, resourceKey, reloadToken])

  // Send render payload whenever widget HTML/assets become ready for an active iframe
  useManagedEffect(() => {
    if (!mountIframe || !bridgeRef.current || !asset.data) return
    const { theme, tokens } = readWidgetThemeAndTokens()
    bridgeRef.current.sendRender({
      html: asset.data.html,
      needsTailwind: asset.data.needsTailwind,
      tailwindScript: asset.data.tailwindScript,
      theme,
      tokens,
    })
  }, [mountIframe, asset.data, resourceKey, reloadToken])

  // Sync live light/dark theme switches without recreating the iframe
  useManagedEffect(() => {
    if (!mountIframe || !bridgeRef.current) return
    const { theme, tokens } = readWidgetThemeAndTokens()
    bridgeRef.current.sendHostContext({ theme, tokens })
  }, [mountIframe, themeKey])

  const hostUrl = useMemo(() => resolveWidgetHostUrl(), [])
  const maxInlineHeight = isNarrow ? WIDGET_INLINE_MAX_HEIGHT_MOBILE : WIDGET_INLINE_MAX_HEIGHT_DESKTOP
  const effectiveHeight = isFullscreen ? undefined : Math.min(measuredHeight, maxInlineHeight)
  const isClipped = !isFullscreen && hasMeasured && measuredHeight > maxInlineHeight

  const markInteraction = useCallback(() => {
    defaultWidgetPool.touch(instanceId)
    bridgeRef.current?.markPointerInteraction()
  }, [instanceId])

  const rootClassName = [
    'widget-frame',
    isFullscreen ? 'widget-frame--fullscreen' : 'widget-frame--inline',
    className,
  ].filter(Boolean).join(' ')

  return (
    <div
      ref={containerRef}
      className={rootClassName}
      data-widget-mode={mode}
      data-widget-id={attachment.id}
      onPointerDown={markInteraction}
      onMouseDown={markInteraction}
      onTouchStart={markInteraction}
      onFocus={markInteraction}
    >
      {!isFullscreen && mountIframe && (
        <div className={`widget-frame-toolbar${isClipped ? ' widget-frame-toolbar--visible' : ''}`}>
          <span className="widget-frame-title" title={displayTitle}>{displayTitle}</span>
          <button
            type="button"
            className="widget-frame-expand-btn"
            aria-label={copy.expand}
            title={copy.expand}
            onClick={() => setFullscreenOpen(true)}
          >
            <Maximize2 aria-hidden="true" className="size-3.5" />
          </button>
        </div>
      )}

      {evicted && !isFullscreen ? (
        <button
          type="button"
          className="widget-frame-placeholder"
          style={{ height: effectiveHeight }}
          onClick={() => {
            setEvicted(false)
            defaultWidgetPool.touch(instanceId)
          }}
        >
          <span>{copy.paused}</span>
          <span className="inline-flex items-center gap-1 text-xs font-medium text-foreground">
            <RotateCw aria-hidden="true" className="size-3.5" />
            {copy.restore}
          </span>
        </button>
      ) : asset.status === 'error' ? (
        <div className="widget-frame-error" role="alert">
          <span>{copy.failed}</span>
          <div className="widget-frame-error-actions">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setReloadToken((n) => n + 1)}
            >
              <RotateCw aria-hidden="true" className="size-3.5" />
              {copy.retry}
            </Button>
            {onDownload && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => void onDownload()}
              >
                <Download aria-hidden="true" className="size-3.5" />
                {copy.download}
              </Button>
            )}
          </div>
        </div>
      ) : mountIframe ? (
        <div
          className={`widget-frame-viewport${isClipped ? ' widget-frame-viewport--clipped' : ''}`}
          style={isFullscreen ? undefined : { maxHeight: maxInlineHeight }}
        >
          <iframe
            key={`${resourceKey}:${reloadToken}`}
            ref={iframeRef}
            className="widget-frame-iframe"
            aria-label={displayTitle}
            src={hostUrl}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            style={isFullscreen ? undefined : { height: `${measuredHeight}px` }}
            onLoad={() => {
              iframeLoadedRef.current = true
              bridgeRef.current?.init()
            }}
          />
        </div>
      ) : (
        <div
          className="widget-frame-skeleton"
          role="status"
          aria-label={copy.loading}
          style={isFullscreen ? undefined : { height: effectiveHeight }}
        >
          <div className="widget-frame-skeleton-lines" aria-hidden="true">
            <div className="widget-frame-skeleton-bar widget-frame-skeleton-bar--title" />
            <div className="widget-frame-skeleton-bar widget-frame-skeleton-bar--wide" />
            <div className="widget-frame-skeleton-bar widget-frame-skeleton-bar--short" />
          </div>
          <span className="widget-frame-skeleton-label">{copy.loading}</span>
        </div>
      )}

      {!isFullscreen && fullscreenOpen && (
        <WidgetFullscreenModal
          attachment={attachment}
          version={version}
          title={displayTitle}
          onClose={() => setFullscreenOpen(false)}
          onDownload={onDownload}
          fetchHtml={fetchHtml}
        />
      )}
    </div>
  )
})
