import { useEffect, useRef } from 'react'

type Swipe = 'back' | 'open-right' | 'close-right'

function isHorizontallyScrollable(target: Element, surface: HTMLElement) {
  for (let node: Element | null = target; node && node !== surface; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth && ['auto', 'scroll'].includes(getComputedStyle(node).overflowX)) return true
  }
  return false
}

export function useEdgeBack<T extends HTMLElement = HTMLElement>(enabled: boolean, onBack: () => void, swipe: Swipe = 'back') {
  const pane = useRef<T>(null)

  useEffect(() => {
    const element = pane.current
    if (!enabled || !element) return
    let tracking: { x: number; y: number; moved: boolean; offset: number } | undefined

    function reset() {
      tracking = undefined
      element?.removeAttribute('data-swiping')
      element?.style.removeProperty('--edge-offset')
    }

    function start(event: TouchEvent) {
      reset()
      const touch = event.touches[0]
      const target = event.target
      if (event.touches.length !== 1 || !touch || !(target instanceof Element)
        || (swipe === 'back' && touch.clientX > 24)
        || target.closest('pre, textarea, input, select, button, a, canvas, [contenteditable], [role="separator"], table')
        || (swipe === 'close-right' ? target.closest('dialog') !== element : document.querySelector('dialog[open]'))
        || document.querySelector('[role="listbox"]:not([hidden]), .task-thread-recents[open]')
        || isHorizontallyScrollable(target, element!)
        || (window.getSelection()?.toString() ?? '').length) return
      tracking = { x: touch.clientX, y: touch.clientY, moved: false, offset: 0 }
    }

    function move(event: TouchEvent) {
      const touch = event.touches[0]
      if (!tracking || !touch || event.touches.length !== 1) { reset(); return }
      const x = (touch.clientX - tracking.x) * (swipe === 'open-right' ? -1 : 1)
      const y = Math.abs(touch.clientY - tracking.y)
      if (!tracking.moved) {
        if ((y > 10 && y >= Math.abs(x)) || x < -10) { reset(); return }
        if (x < 12 || x < y * 1.5) return
        if (!event.cancelable) { reset(); return }
        tracking.moved = true
        if (swipe === 'back') element?.setAttribute('data-swiping', '')
      }
      if (event.cancelable) event.preventDefault()
      tracking.offset = Math.max(0, x)
      if (swipe === 'back') element?.style.setProperty('--edge-offset', tracking.offset + 'px')
    }

    function finish() {
      const limit = swipe === 'open-right'
        ? Math.min(90, (element?.clientWidth ?? 385) * 0.22)
        : Math.min(110, (element?.clientWidth ?? 385) * 0.28)
      const complete = tracking?.moved && tracking.offset >= limit
      reset()
      if (complete) onBack()
    }

    element.addEventListener('touchstart', start, { passive: true })
    element.addEventListener('touchmove', move, { passive: false })
    element.addEventListener('touchend', finish)
    element.addEventListener('touchcancel', reset)
    return () => {
      reset()
      element.removeEventListener('touchstart', start)
      element.removeEventListener('touchmove', move)
      element.removeEventListener('touchend', finish)
      element.removeEventListener('touchcancel', reset)
    }
  }, [enabled, onBack, swipe])

  return pane
}
