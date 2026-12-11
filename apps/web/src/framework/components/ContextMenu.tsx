import { useEffect, useLayoutEffect, useRef } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import { createPortal } from 'react-dom'

export type ContextMenuItem = {
  id: string
  label: string
  icon?: ReactNode
  onSelect: () => void
}

export function ContextMenu({
  anchor,
  ariaLabel,
  items,
  onClose,
}: {
  anchor: { x: number; y: number }
  ariaLabel: string
  items: readonly ContextMenuItem[]
  onClose: () => void
}) {
  const menuRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const menu = menuRef.current
    if (!menu) return
    const margin = 8
    const rect = menu.getBoundingClientRect()
    const left = Math.max(margin, Math.min(anchor.x, window.innerWidth - rect.width - margin))
    const top = Math.max(margin, Math.min(anchor.y, window.innerHeight - rect.height - margin))
    menu.style.left = Math.round(left) + 'px'
    menu.style.top = Math.round(top) + 'px'
    menu.focus({ preventScroll: true })
  }, [anchor.x, anchor.y])

  useEffect(() => {
    const life = new AbortController()
    const { signal } = life
    const dismissOutside = (event: Event) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return
      onClose()
    }
    const dismissOnKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    let armed = false
    const rafId = requestAnimationFrame(() => {
      armed = true
    })
    const dismissOnScroll = (event: Event) => {
      if (!armed) return
      const target = event.target
      if (target instanceof Element && target.scrollWidth > target.clientWidth && target.scrollHeight <= target.clientHeight) {
        return
      }
      onClose()
    }
    document.addEventListener('pointerdown', dismissOutside, { capture: true, signal })
    document.addEventListener('contextmenu', dismissOutside, { capture: true, signal })
    document.addEventListener('keydown', dismissOnKey, { signal })
    window.addEventListener('scroll', dismissOnScroll, { capture: true, passive: true, signal })
    window.addEventListener('resize', onClose, { signal })
    window.addEventListener('blur', onClose, { signal })
    return () => {
      cancelAnimationFrame(rafId)
      life.abort()
    }
  }, [onClose])

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const buttons = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])
    if (!buttons.length) return
    const current = buttons.findIndex((button) => button === document.activeElement)
    if (event.key === 'Home') {
      buttons[0]?.focus()
    } else if (event.key === 'End') {
      buttons.at(-1)?.focus()
    } else {
      const delta = event.key === 'ArrowDown' ? 1 : -1
      const next = current === -1 ? (delta > 0 ? 0 : buttons.length - 1) : (current + delta + buttons.length) % buttons.length
      buttons[next]?.focus()
    }
  }

  if (typeof document === 'undefined' || !items.length) return null

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={ariaLabel}
      tabIndex={-1}
      className="message-context-menu"
      style={{ left: Math.round(anchor.x) + 'px', top: Math.round(anchor.y) + 'px' }}
      onKeyDown={handleKeyDown}
      onContextMenu={(event) => event.preventDefault()}
    >
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="menuitem"
          className="message-context-item"
          onClick={() => {
            onClose()
            item.onSelect()
          }}
        >
          {item.icon}
          <span>{item.label}</span>
        </button>
      ))}
    </div>,
    document.body,
  )
}
