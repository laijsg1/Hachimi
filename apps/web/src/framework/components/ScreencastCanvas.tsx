import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent } from 'react'
import { ArrowLeft, RotateCw } from 'lucide-react'
import type { HumanInputAction } from '@hachimi/protocol'
import { useI18n } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { Button } from '../vendor/ui/button.tsx'
import { copyText } from './clipboard.ts'
import {
  LOGICAL_CANVAS_HEIGHT,
  LOGICAL_CANVAS_WIDTH,
  createScreencastInputController,
  eventModifiers,
  mapCanvasPoint,
  normalizeBrowserUrl,
  parseScreencastServerMessage,
  pointerButtonName,
  screencastSubscribeParams,
} from './screencast-helpers.ts'
import type {
  ScreencastMeta,
  ScreencastQualityPreset,
  SelectOverlayState,
} from './screencast-helpers.ts'

export {
  LOGICAL_CANVAS_HEIGHT,
  LOGICAL_CANVAS_WIDTH,
  createScreencastInputController,
  mapCanvasPoint,
  normalizeBrowserUrl,
  screencastSubscribeParams,
}
export type { ScreencastQualityPreset, SelectOverlayState }

const wsErrorKeys: Readonly<Record<string, MessageKey>> = {
  browser_profile_locked: 'desktop.browser.error.profileLocked',
  browser_launch_failed: 'desktop.browser.error.launchFailed',
  cdp_disconnected: 'desktop.browser.error.cdpDisconnected',
  browser_restarted: 'desktop.browser.error.restarted',
  target_closed: 'desktop.browser.error.targetClosed',
  target_window_closed: 'desktop.browser.error.targetClosed',
  target_scope_not_found: 'desktop.browser.error.targetNotFound',
  focus_required: 'desktop.browser.error.focusRequired',
}

async function decodeJpegBitmap(base64: string): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === 'function' && typeof atob === 'function') {
    const raw = atob(base64)
    const bytes = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) {
      bytes[i] = raw.charCodeAt(i)
    }
    const blob = new Blob([bytes], { type: 'image/jpeg' })
    return createImageBitmap(blob)
  }
  const image = new Image()
  await new Promise<void>((resolve, reject) => {
    image.onload = () => resolve()
    image.onerror = () => reject(new Error('frame_decode_failed'))
    image.src = 'data:image/jpeg;base64,' + base64
  })
  return image
}

async function writeClipboardText(text: string) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return
    }
  } catch {
    // Fall back to execCommand copy helper if Permissions API blocks writeText.
  }
  await copyText(text).catch(() => undefined)
}

export function ScreencastCanvas({
  url,
  scopeId,
  viewOnly,
  inputLocked = false,
  softKeyboard,
  quality = 'fluid',
}: {
  url: string
  scopeId: string
  viewOnly: boolean
  inputLocked?: boolean
  softKeyboard: boolean
  quality?: ScreencastQualityPreset
}) {
  const { t } = useI18n()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const seqRef = useRef(0)
  const scopeRef = useRef(scopeId)
  scopeRef.current = scopeId
  const viewOnlyRef = useRef(viewOnly)
  viewOnlyRef.current = viewOnly
  const inputLockedRef = useRef(inputLocked)
  inputLockedRef.current = inputLocked
  const inputGenRef = useRef(0)
  const prevInputLockedRef = useRef(inputLocked)
  if (inputLocked && !prevInputLockedRef.current) {
    inputGenRef.current += 1
  }
  prevInputLockedRef.current = inputLocked
  const subscribeRef = useRef(screencastSubscribeParams(quality, softKeyboard))
  subscribeRef.current = screencastSubscribeParams(quality, softKeyboard)

  const [connected, setConnected] = useState(false)
  const [status, setStatus] = useState<{ key: MessageKey } | { raw: string } | null>({ key: 'desktop.browser.connecting' })
  const [meta, setMeta] = useState<ScreencastMeta>({
    scopeId,
    targetId: '',
    browserEpoch: 0,
    url: '',
    title: '',
    canGoBack: false,
  })
  const [urlEditing, setUrlEditing] = useState(false)
  const [urlDraft, setUrlDraft] = useState('')
  const [pendingUrl, setPendingUrl] = useState<string | null>(null)
  const [keyboardOpen, setKeyboardOpen] = useState(false)
  const keyboardOpenRef = useRef(keyboardOpen)
  keyboardOpenRef.current = keyboardOpen
  const [selectMenu, setSelectMenu] = useState<SelectOverlayState | null>(null)
  const pendingNavigateSeqRef = useRef<number | null>(null)

  const pendingMoveRef = useRef<{ x: number; y: number; modifiers: number; buttons: number } | null>(null)
  const moveRafRef = useRef<number | null>(null)
  const pendingWheelRef = useRef<{ x: number; y: number; deltaX: number; deltaY: number; modifiers: number } | null>(null)
  const wheelRafRef = useRef<number | null>(null)

  function sendAction(action: HumanInputAction): number {
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN || viewOnlyRef.current || inputLockedRef.current) return -1
    const seq = ++seqRef.current
    ws.send(JSON.stringify({ type: 'input', seq, action }))
    return seq
  }

  const controllerRef = useRef<ReturnType<typeof createScreencastInputController> | null>(null)
  if (!controllerRef.current) {
    controllerRef.current = createScreencastInputController({
      sendAction,
      onCopyText: (text) => {
        void writeClipboardText(text)
      },
      onSelectMenu: (menu) => {
        setSelectMenu(menu)
      },
    })
  }

  useEffect(() => {
    if (!inputLocked) return
    keyboardOpenRef.current = false
    setKeyboardOpen(false)
    textareaRef.current?.blur()
    controllerRef.current?.reset()
  }, [inputLocked])

  useEffect(() => {
    if (viewOnly) {
      setKeyboardOpen(false)
      setSelectMenu(null)
      setPendingUrl(null)
      pendingNavigateSeqRef.current = null
      controllerRef.current?.reset()
    }
  }, [viewOnly])

  useEffect(() => {
    setSelectMenu(null)
    setPendingUrl(null)
    pendingNavigateSeqRef.current = null
  }, [scopeId])

  useEffect(() => {
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    const params = screencastSubscribeParams(quality, softKeyboard)
    ws.send(JSON.stringify({ type: 'subscribe', scopeId, ...params }))
  }, [scopeId, quality, softKeyboard])

  useEffect(() => {
    let disposed = false
    let decoding = false
    let pendingBase64: string | null = null

    setConnected(false)
    setPendingUrl(null)
    pendingNavigateSeqRef.current = null
    setStatus({ key: 'desktop.browser.connecting' })
    const ws = new WebSocket(url)
    wsRef.current = ws

    async function pumpFrames() {
      if (decoding || disposed) return
      decoding = true
      try {
        while (!disposed && pendingBase64 !== null) {
          const next = pendingBase64
          pendingBase64 = null
          try {
            const bitmap = await decodeJpegBitmap(next)
            if (disposed) {
              if ('close' in bitmap) bitmap.close()
              break
            }
            const canvas = canvasRef.current
            const ctx = canvas?.getContext('2d')
            if (canvas && ctx) {
              ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
            }
            if ('close' in bitmap) bitmap.close()
          } catch {
            // Skip corrupted frame and wait for next live frame.
          }
        }
      } finally {
        decoding = false
        if (!disposed && pendingBase64 !== null) {
          void pumpFrames()
        }
      }
    }

    ws.onopen = () => {
      if (disposed) return
      setConnected(true)
      setStatus(null)
      ws.send(JSON.stringify({ type: 'subscribe', scopeId: scopeRef.current, ...subscribeRef.current }))
    }

    ws.onmessage = (event) => {
      if (disposed || typeof event.data !== 'string') return
      const msg = parseScreencastServerMessage(event.data)
      if (!msg) return
      if (msg.type === 'meta') {
        if (msg.scopeId !== scopeRef.current) return
        setMeta(msg)
        setPendingUrl(null)
        pendingNavigateSeqRef.current = null
        return
      }
      if (msg.type === 'frame') {
        if (msg.scopeId && msg.scopeId !== scopeRef.current) return
        pendingBase64 = msg.data
        void pumpFrames()
        return
      }
      if (msg.type === 'input_result') {
        if (pendingNavigateSeqRef.current === msg.seq) {
          pendingNavigateSeqRef.current = null
          if (!msg.ok) setPendingUrl(null)
        }
        controllerRef.current?.handleInputResult(msg)
        return
      }
      if (msg.type === 'error') {
        const mappedKey = msg.code ? wsErrorKeys[msg.code] : undefined
        setStatus(mappedKey ? { key: mappedKey } : (msg.message ? { raw: msg.message } : { key: 'desktop.browser.frameError' }))
      }
    }

    ws.onerror = () => {
      if (!disposed) {
        setConnected(false)
        setPendingUrl(null)
        pendingNavigateSeqRef.current = null
        setStatus({ key: 'desktop.browser.connectError' })
      }
    }

    ws.onclose = () => {
      if (!disposed) {
        setConnected(false)
        setPendingUrl(null)
        pendingNavigateSeqRef.current = null
        setStatus({ key: 'desktop.browser.disconnected' })
      }
    }

    return () => {
      disposed = true
      if (wsRef.current === ws) wsRef.current = null
      if (moveRafRef.current !== null) {
        cancelAnimationFrame(moveRafRef.current)
        moveRafRef.current = null
      }
      if (wheelRafRef.current !== null) {
        cancelAnimationFrame(wheelRafRef.current)
        wheelRafRef.current = null
      }
      ws.close()
    }
  }, [url])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    function onWheel(event: WheelEvent) {
      if (viewOnlyRef.current) return
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) return
      event.preventDefault()
      const rect = canvas!.getBoundingClientRect()
      const point = mapCanvasPoint(event.clientX, event.clientY, rect, LOGICAL_CANVAS_WIDTH, LOGICAL_CANVAS_HEIGHT)
      const modifiers = eventModifiers(event)
      if (pendingWheelRef.current) {
        pendingWheelRef.current.x = point.x
        pendingWheelRef.current.y = point.y
        pendingWheelRef.current.deltaX += event.deltaX
        pendingWheelRef.current.deltaY += event.deltaY
        pendingWheelRef.current.modifiers = modifiers
      } else {
        pendingWheelRef.current = {
          x: point.x,
          y: point.y,
          deltaX: event.deltaX,
          deltaY: event.deltaY,
          modifiers,
        }
      }
      if (wheelRafRef.current === null) {
        wheelRafRef.current = requestAnimationFrame(() => {
          wheelRafRef.current = null
          const queued = pendingWheelRef.current
          pendingWheelRef.current = null
          if (!queued) return
          sendAction({
            kind: 'wheel',
            x: queued.x,
            y: queued.y,
            deltaX: queued.deltaX,
            deltaY: queued.deltaY,
            modifiers: queued.modifiers,
          })
        })
      }
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      canvas.removeEventListener('wheel', onWheel)
    }
  }, [])

  function focusInput() {
    const target = textareaRef.current
    if (target && !viewOnlyRef.current && document.activeElement !== target) {
      target.focus({ preventScroll: true })
    }
  }

  function flushPendingMove() {
    if (moveRafRef.current !== null) {
      cancelAnimationFrame(moveRafRef.current)
      moveRafRef.current = null
    }
    const move = pendingMoveRef.current
    pendingMoveRef.current = null
    if (!move) return
    sendAction({
      kind: 'mouse',
      type: 'mouseMoved',
      x: move.x,
      y: move.y,
      button: 'none',
      modifiers: move.modifiers,
      buttons: move.buttons,
    })
  }

  function handlePointerDown(event: PointerEvent<HTMLCanvasElement>) {
    if (viewOnly || !connected) return
    const button = pointerButtonName(event.button)
    if (button === 'none') return
    const point = mapCanvasPoint(
      event.clientX,
      event.clientY,
      event.currentTarget.getBoundingClientRect(),
      LOGICAL_CANVAS_WIDTH,
      LOGICAL_CANVAS_HEIGHT,
    )
    flushPendingMove()
    sendAction({
      kind: 'mouse',
      type: 'mousePressed',
      x: point.x,
      y: point.y,
      button,
      clickCount: Math.max(1, event.detail || 1),
      modifiers: eventModifiers(event),
      buttons: event.buttons,
    })
    if (button === 'left') {
      setSelectMenu(null)
      controllerRef.current?.inspectSelectAt(point.x, point.y)
    }
  }

  function handlePointerMove(event: PointerEvent<HTMLCanvasElement>) {
    if (viewOnly || !connected) return
    const point = mapCanvasPoint(
      event.clientX,
      event.clientY,
      event.currentTarget.getBoundingClientRect(),
      LOGICAL_CANVAS_WIDTH,
      LOGICAL_CANVAS_HEIGHT,
    )
    pendingMoveRef.current = {
      x: point.x,
      y: point.y,
      modifiers: eventModifiers(event),
      buttons: event.buttons,
    }
    if (moveRafRef.current === null) {
      moveRafRef.current = requestAnimationFrame(() => {
        moveRafRef.current = null
        const move = pendingMoveRef.current
        pendingMoveRef.current = null
        if (!move) return
        sendAction({
          kind: 'mouse',
          type: 'mouseMoved',
          x: move.x,
          y: move.y,
          button: 'none',
          modifiers: move.modifiers,
          buttons: move.buttons,
        })
      })
    }
  }

  function handlePointerUp(event: PointerEvent<HTMLCanvasElement>) {
    if (viewOnly || !connected) return
    const button = pointerButtonName(event.button)
    if (button === 'none') return
    const point = mapCanvasPoint(
      event.clientX,
      event.clientY,
      event.currentTarget.getBoundingClientRect(),
      LOGICAL_CANVAS_WIDTH,
      LOGICAL_CANVAS_HEIGHT,
    )
    flushPendingMove()
    sendAction({
      kind: 'mouse',
      type: 'mouseReleased',
      x: point.x,
      y: point.y,
      button,
      clickCount: Math.max(1, event.detail || 1),
      modifiers: eventModifiers(event),
      buttons: event.buttons,
    })
    focusInput()
  }

  function handleUrlKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (viewOnly) return
    if (event.key === 'Escape') {
      event.preventDefault()
      setUrlEditing(false)
      event.currentTarget.blur()
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const normalized = normalizeBrowserUrl(urlDraft)
      setUrlEditing(false)
      event.currentTarget.blur()
      if (normalized) {
        const seq = sendAction({ kind: 'navigate', url: normalized })
        if (seq >= 0) {
          pendingNavigateSeqRef.current = seq
          setPendingUrl(normalized)
        }
      }
    }
  }

  async function pasteFromClipboard() {
    if (viewOnlyRef.current || !connected || inputLockedRef.current) return
    const gen = inputGenRef.current
    const input = textareaRef.current
    const readText = navigator.clipboard?.readText?.bind(navigator.clipboard)
    if (!readText) {
      if (gen === inputGenRef.current && !inputLockedRef.current && !viewOnlyRef.current && keyboardOpenRef.current && input === textareaRef.current) {
        focusInput()
      }
      return
    }
    try {
      const text = await readText()
      if (gen !== inputGenRef.current || inputLockedRef.current || viewOnlyRef.current) return
      if (text) controllerRef.current?.handlePaste(text)
    } catch {
      // Ignore clipboard permission denial.
    } finally {
      if (gen === inputGenRef.current && !inputLockedRef.current && !viewOnlyRef.current && keyboardOpenRef.current && input === textareaRef.current) {
        focusInput()
      }
    }
  }

  const statusText = status ? ('key' in status ? t(status.key) : status.raw) : ''

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1.5 border-b border-border/60 px-3 pb-2">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-8 shrink-0 rounded-full"
          aria-label={t('desktop.browser.backAria')}
          disabled={viewOnly || inputLocked || !connected || !meta.canGoBack}
          onClick={() => { sendAction({ kind: 'back' }) }}
        >
          <ArrowLeft size={15} aria-hidden="true" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-8 shrink-0 rounded-full"
          aria-label={t('desktop.browser.reloadAria')}
          disabled={viewOnly || inputLocked || !connected}
          onClick={() => { sendAction({ kind: 'reload' }) }}
        >
          <RotateCw size={14} aria-hidden="true" />
        </Button>
        <input
          type="text"
          aria-label={t('desktop.browser.urlAria')}
          className="h-8 min-w-0 flex-1 rounded-full border border-border bg-secondary/60 px-3 text-xs text-foreground outline-none focus:border-ring"
          value={urlEditing ? urlDraft : (pendingUrl ?? meta.url)}
          readOnly={viewOnly || inputLocked}
          placeholder={viewOnly ? t('desktop.browser.urlReadOnly') : t('desktop.browser.urlPlaceholder')}
          onFocus={(event) => {
            if (viewOnly || inputLocked) return
            setUrlEditing(true)
            setUrlDraft(pendingUrl ?? meta.url)
            event.currentTarget.select()
          }}
          onBlur={() => setUrlEditing(false)}
          onChange={(event) => setUrlDraft(event.currentTarget.value)}
          onKeyDown={handleUrlKeyDown}
        />
      </div>

      {softKeyboard && !viewOnly && (
        <div className="flex flex-wrap items-center gap-2 px-3 py-2" data-screencast-takeover>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={!connected || inputLocked}
            aria-pressed={keyboardOpen}
            onPointerDown={(event) => event.preventDefault()}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              if (keyboardOpen) {
                setKeyboardOpen(false)
                textareaRef.current?.blur()
              } else {
                setKeyboardOpen(true)
                focusInput()
              }
            }}
          >
            {keyboardOpen ? t('desktop.keyboard.hide') : t('desktop.keyboard.show')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!connected || inputLocked}
            onPointerDown={(event) => event.preventDefault()}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => { sendAction({ kind: 'key', type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }) }}
          >
            Tab
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!connected || inputLocked}
            onPointerDown={(event) => event.preventDefault()}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => void pasteFromClipboard()}
          >
            {t('common.paste')}
          </Button>
          {keyboardOpen && <span role="status" className="text-xs text-muted-foreground">{t('desktop.keyboard.openStatus')}</span>}
        </div>
      )}

      {statusText && <p role="status" className="px-4 py-2 text-sm text-muted-foreground break-words line-clamp-3">{statusText}</p>}

      <div
        ref={containerRef}
        className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-(--screen-background)"
      >
        {!viewOnly && (
          <textarea
            ref={textareaRef}
            aria-label={t('desktop.browser.keyboardAria')}
            data-screencast-keyboard="true"
            tabIndex={-1}
            disabled={!connected || inputLocked}
            autoCapitalize="none"
            autoCorrect="off"
            autoComplete="off"
            spellCheck={false}
            className="pointer-events-none absolute left-2 top-2 size-px resize-none opacity-0"
            onFocus={() => {
              if (softKeyboard) setKeyboardOpen(true)
            }}
            onBlur={() => {
              if (softKeyboard) setKeyboardOpen(false)
            }}
            onCompositionStart={(event) => {
              controllerRef.current?.handleCompositionStart(event.data ?? '')
            }}
            onCompositionUpdate={(event) => {
              controllerRef.current?.handleCompositionUpdate(event.data ?? event.currentTarget.value)
            }}
            onCompositionEnd={(event) => {
              controllerRef.current?.handleCompositionEnd(event.data ?? '', event.currentTarget)
            }}
            onInput={(event) => {
              const native = event.nativeEvent as InputEvent
              controllerRef.current?.handleInput(native.inputType, event.currentTarget)
            }}
            onKeyDown={(event) => {
              if (controllerRef.current?.handleKeyDown({
                key: event.key,
                code: event.code,
                altKey: event.altKey,
                ctrlKey: event.ctrlKey,
                metaKey: event.metaKey,
                shiftKey: event.shiftKey,
                repeat: event.repeat,
                isComposing: event.nativeEvent.isComposing,
                keyCode: event.keyCode,
              })) {
                event.preventDefault()
              }
            }}
            onKeyUp={(event) => {
              if (controllerRef.current?.handleKeyUp({
                key: event.key,
                code: event.code,
                altKey: event.altKey,
                ctrlKey: event.ctrlKey,
                metaKey: event.metaKey,
                shiftKey: event.shiftKey,
                isComposing: event.nativeEvent.isComposing,
                keyCode: event.keyCode,
              })) {
                event.preventDefault()
              }
            }}
            onPaste={(event) => {
              event.preventDefault()
              const text = event.clipboardData?.getData('text/plain') ?? ''
              controllerRef.current?.handlePaste(text)
            }}
          />
        )}

        <canvas
          ref={canvasRef}
          width={LOGICAL_CANVAS_WIDTH}
          height={LOGICAL_CANVAS_HEIGHT}
          aria-label={t('desktop.browser.screenAria')}
          data-screencast-takeover={!viewOnly || undefined}
          className="h-full w-full touch-none select-none object-contain"
          onClick={() => {
            if (!viewOnly) focusInput()
          }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onContextMenu={(event) => {
            if (!viewOnly) event.preventDefault()
          }}
        />

        {selectMenu && !viewOnly && (
          <div
            className="absolute inset-0 z-20 flex items-center justify-center bg-black/25 p-3"
            onClick={() => setSelectMenu(null)}
          >
            <div
              role="listbox"
              aria-label={t('desktop.browser.selectAria')}
              aria-multiselectable={selectMenu.multiple || undefined}
              className="flex max-h-64 w-full max-w-64 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-lg"
              onClick={(event) => event.stopPropagation()}
            >
              <div className="overflow-y-auto p-1">
                {selectMenu.options.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={opt.selected}
                    disabled={opt.disabled}
                    className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs text-foreground hover:bg-secondary disabled:opacity-50 aria-selected:bg-secondary aria-selected:font-medium"
                    onClick={() => {
                      if (selectMenu.multiple) {
                        setSelectMenu((prev) => prev ? {
                          ...prev,
                          options: prev.options.map((item) =>
                            item.value === opt.value ? { ...item, selected: !item.selected } : item),
                        } : null)
                        return
                      }
                      sendAction({
                        kind: 'select_set',
                        x: selectMenu.x,
                        y: selectMenu.y,
                        values: [opt.value],
                      })
                      setSelectMenu(null)
                    }}
                  >
                    <span className="truncate">{opt.label || opt.value}</span>
                    {opt.selected && <span aria-hidden="true">✓</span>}
                  </button>
                ))}
              </div>
              {selectMenu.multiple && (
                <div className="flex justify-end gap-1.5 border-t border-border px-2.5 py-2">
                  <Button type="button" variant="ghost" size="sm" onClick={() => setSelectMenu(null)}>{t('common.cancel')}</Button>
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => {
                      const values = selectMenu.options.filter((opt) => opt.selected).map((opt) => opt.value)
                      sendAction({ kind: 'select_set', x: selectMenu.x, y: selectMenu.y, values })
                      setSelectMenu(null)
                    }}
                  >
                    {t('common.confirm')}
                  </Button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
