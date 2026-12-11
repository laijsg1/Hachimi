import { useCallback, useEffect, useId, useLayoutEffect, useRef } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { X } from 'lucide-react'
import { useI18n } from '../i18n/index.ts'
import { useEdgeBack } from './use-edge-back.ts'
import { acquireKeyboardAccessoryBar, useAppViewport } from './viewport.ts'
import { Button } from '../vendor/ui/button.tsx'

const EDITABLE_SELECTOR =
  'input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]):not([type="button"]):not([type="submit"]), textarea, select, [contenteditable="true"]'
const INTERACTIVE_SELECTOR =
  'input, textarea, select, button, a, label, [contenteditable="true"], [role="button"], [role="textbox"], canvas[data-screencast-takeover]'

function isEligibleEditable(node: EventTarget | Element | null, content: HTMLElement): node is HTMLElement {
  if (!(node instanceof HTMLElement)) return false
  if (!content.contains(node)) return false
  if (!node.matches(EDITABLE_SELECTOR)) return false
  if (node.dataset.vncKeyboardProxy === 'true' || node.dataset.screencastKeyboard === 'true') return false
  if (node.getAttribute('aria-hidden') === 'true' || node.closest('[aria-hidden="true"]')) return false
  return true
}

function scrollEditableIntoView(content: HTMLElement, focused: HTMLElement) {
  const scrollPaddingTop = parseFloat(getComputedStyle(content).scrollPaddingTop) || 0
  const contentRect = content.getBoundingClientRect()
  const visibleTop = contentRect.top + scrollPaddingTop + 16
  const visibleBottom = contentRect.bottom - 16
  const visibleHeight = visibleBottom - visibleTop
  if (visibleHeight <= 0) return

  const field = focused.closest('.vault-field, label')
  const fieldRect = field instanceof HTMLElement && content.contains(field) ? field.getBoundingClientRect() : null
  const focusedRect = focused.getBoundingClientRect()
  const targetRect = fieldRect && fieldRect.height <= visibleHeight ? fieldRect : focusedRect

  if (targetRect.height > visibleHeight) {
    if (targetRect.top < visibleTop || targetRect.top > visibleBottom - 40) {
      content.scrollTop += targetRect.top - visibleTop
    }
    return
  }
  if (targetRect.bottom > visibleBottom) {
    content.scrollTop += targetRect.bottom - visibleBottom
  } else if (targetRect.top < visibleTop) {
    content.scrollTop -= visibleTop - targetRect.top
  }
}

export function Drawer({ title, side, full, inline, sidebar, contentKey, onClose, children, swipeToClose }: {
  title: string
  side: 'right' | 'center' | 'bottom'
  full?: boolean
  inline?: boolean
  sidebar?: ReactNode
  contentKey?: string
  swipeToClose?: boolean
  onClose: () => void
  children: ReactNode
}) {
  const { t } = useI18n()
  const { desktop, height, top, bottomInset, keyboardOpen } = useAppViewport()
  const dialog = useEdgeBack<HTMLDialogElement>(Boolean(swipeToClose && !desktop), onClose, 'close-right')
  const contentRef = useRef<HTMLDivElement>(null)
  const rafRef = useRef<number | null>(null)
  const backdropPointerIdRef = useRef<number | null>(null)
  const numericHeight = height ? parseFloat(height) : undefined
  const prevHeightRef = useRef<number | undefined>(numericHeight)
  const heading = useId()

  const cancelPendingScroll = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
  }, [])

  const scheduleScroll = useCallback((target: HTMLElement) => {
    cancelPendingScroll()
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null
      const content = contentRef.current
      if (!content || !target.isConnected || !content.contains(target)) return
      scrollEditableIntoView(content, target)
    })
  }, [cancelPendingScroll])

  useLayoutEffect(() => {
    const element = dialog.current
    const opener = document.activeElement
    if (inline) element?.show()
    else {
      element?.showModal()
      const initialFocus = element?.querySelector<HTMLElement>('[data-dialog-initial-focus]')
      if (initialFocus) initialFocus.focus({ preventScroll: true })
      else element?.focus({ preventScroll: true })
    }
    return () => {
      element?.close()
      if (!inline && opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true })
    }
  }, [dialog, inline])

  const hasSidebar = Boolean(sidebar)

  useEffect(() => {
    if (inline || !hasSidebar) return
    return acquireKeyboardAccessoryBar()
  }, [inline, hasSidebar])

  useEffect(() => {
    const content = contentRef.current
    if (!content) return
    const onFocusIn = (event: FocusEvent) => {
      if (isEligibleEditable(event.target, content)) scheduleScroll(event.target)
    }
    content.addEventListener('focusin', onFocusIn)
    return () => {
      content.removeEventListener('focusin', onFocusIn)
      cancelPendingScroll()
    }
  }, [contentKey, scheduleScroll, cancelPendingScroll])

  useEffect(() => {
    const prevHeight = prevHeightRef.current
    prevHeightRef.current = numericHeight
    if (prevHeight === undefined || numericHeight === undefined || numericHeight >= prevHeight) return
    const content = contentRef.current
    if (!content) return
    const active = document.activeElement
    if (isEligibleEditable(active, content)) scheduleScroll(active)
  }, [numericHeight, scheduleScroll])

  const style = !inline ? {
    '--drawer-viewport-top': `${top}px`,
    '--drawer-bottom-inset': `${bottomInset}px`,
    ...(height ? { '--drawer-viewport-height': height } : {}),
  } as CSSProperties : undefined

  return (
    <dialog
      className="dot-drawer"
      ref={dialog}
      tabIndex={-1}
      style={style}
      data-side={side}
      data-full={full || undefined}
      data-sidebar={sidebar ? true : undefined}
      data-inline={inline || undefined}
      data-swipe-to-close={swipeToClose || undefined}
      data-keyboard-open={(!inline && keyboardOpen) || undefined}
      aria-labelledby={heading}
      onCancel={(event) => { event.preventDefault(); onClose() }}
      onPointerDown={(event) => {
        backdropPointerIdRef.current = event.isPrimary && event.target === event.currentTarget ? event.pointerId : null
      }}
      onPointerCancel={(event) => {
        if (backdropPointerIdRef.current === event.pointerId) backdropPointerIdRef.current = null
      }}
      onClick={(event) => {
        const expected = backdropPointerIdRef.current
        backdropPointerIdRef.current = null
        if (event.target === event.currentTarget && expected !== null) onClose()
      }}
    >
      <section
        className="drawer-layout flex h-full flex-col"
        onClick={(event) => {
          const target = event.target
          if (!(target instanceof Element) || target.closest(INTERACTIVE_SELECTOR)) return
          const content = contentRef.current
          const active = document.activeElement
          if (content && isEligibleEditable(active, content)) active.blur()
        }}
      >
        {sidebar}
        <header className="drawer-header flex items-center justify-between gap-4 px-5 py-3">
          <h2 id={heading} className="text-base font-semibold">{title}</h2>
          <Button type="button" variant="ghost" size="icon" className="drawer-close size-11 rounded-full" aria-label={t('common.close')} onClick={onClose}>
            <X size={16} strokeWidth={1.75} aria-hidden="true" />
          </Button>
        </header>
        <div key={contentKey} ref={contentRef} className="drawer-content min-h-0 min-w-0 flex-1 overflow-y-auto">{children}</div>
      </section>
    </dialog>
  )
}
