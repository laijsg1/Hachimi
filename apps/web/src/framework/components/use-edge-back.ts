import { useEffect, useRef } from 'react'

export function useEdgeBack(enabled: boolean, onBack: () => void) {
  const pane = useRef<HTMLElement>(null)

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
      if (event.touches.length !== 1 || !touch || touch.clientX > 24 || !(target instanceof Element)
        || target.closest('pre, textarea, input, select, button, a, canvas, [contenteditable], [role="separator"], dialog')
        || document.querySelector('dialog:modal, [role="listbox"]:not([hidden]), .task-thread-recents[open]')
        || (window.getSelection()?.toString() ?? '').length) return
      tracking = { x: touch.clientX, y: touch.clientY, moved: false, offset: 0 }
    }

    function move(event: TouchEvent) {
      const touch = event.touches[0]
      if (!tracking || !touch || event.touches.length !== 1) { reset(); return }
      const x = touch.clientX - tracking.x
      const y = Math.abs(touch.clientY - tracking.y)
      if (!tracking.moved) {
        if ((y > 10 && y >= Math.abs(x)) || x < -10) { reset(); return }
        if (x < 12 || x < y * 1.5) return
        if (!event.cancelable) { reset(); return }
        tracking.moved = true
        element?.setAttribute('data-swiping', '')
      }
      if (event.cancelable) event.preventDefault()
      tracking.offset = Math.max(0, x)
      element?.style.setProperty('--edge-offset', tracking.offset + 'px')
    }

    function finish() {
      const complete = tracking?.moved && tracking.offset >= Math.min(110, (element?.clientWidth ?? 385) * 0.28)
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
  }, [enabled, onBack])

  return pane
}
