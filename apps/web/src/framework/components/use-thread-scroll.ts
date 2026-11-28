import { useCallback, useLayoutEffect, useRef, useState } from 'react'

export function useThreadScroll(
  first: number,
  last: number,
  pending: number,
  route: number,
  viewingHistory: boolean,
  welcome = false,
  onNearBottomChange?: (atBottom: boolean) => void,
) {
  const host = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const stage = useRef<HTMLElement>(null)
  const previous = useRef({ first: 0, last: 0, pending: 0, route, viewingHistory: false, welcome: false })
  const nearBottom = useRef(true)
  const notifyBottom = useRef(onNearBottomChange)
  notifyBottom.current = onNearBottomChange
  const [atBottom, setAtBottom] = useState(true)
  const anchor = useRef<{ seq: number; offset: number }>(null)

  function recordHistoryAnchor() {
    const element = host.current
    const row = element?.querySelector('[data-message-seq="' + first + '"] article')
    if (element && row) anchor.current = { seq: first, offset: row.getBoundingClientRect().top - element.getBoundingClientRect().top }
  }

  const onScroll = useCallback(() => {
    const element = host.current
    if (!element) return
    nearBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 64
    notifyBottom.current?.(nearBottom.current)
    setAtBottom(nearBottom.current)
  }, [])

  const scrollToBottom = useCallback(() => {
    const element = host.current
    if (!element) return
    element.scrollTop = element.scrollHeight
    onScroll()
  }, [onScroll])

  const revealHistory = useCallback(() => {
    const element = host.current
    const canvas = stage.current
    if (!element || !canvas) return
    const target = Math.max(0, element.scrollTop + (canvas.getBoundingClientRect().top - element.getBoundingClientRect().top) - element.clientHeight)
    const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (typeof element.scrollTo === 'function') element.scrollTo({ top: target, behavior: reduced ? 'auto' : 'smooth' })
    else element.scrollTop = target
  }, [])

  useLayoutEffect(() => {
    const element = host.current
    if (!element) return
    const before = previous.current
    const keeper = anchor.current
    if (keeper && first < keeper.seq && route === before.route) {
      const row = element.querySelector('[data-message-seq="' + keeper.seq + '"] article')
      if (row) element.scrollTop += row.getBoundingClientRect().top - element.getBoundingClientRect().top - keeper.offset
      anchor.current = null
    } else if ((!before.last || route !== before.route || (before.viewingHistory && !viewingHistory)
      || (!before.welcome && welcome)
      || ((before.welcome && !welcome || last > before.last || pending > before.pending) && nearBottom.current)) && !viewingHistory) {
      scrollToBottom()
      anchor.current = null
    }
    previous.current = { first, last, pending, route, viewingHistory, welcome }
    onScroll()
  }, [first, last, pending, route, viewingHistory, welcome, onScroll, scrollToBottom])

  useLayoutEffect(() => {
    if (viewingHistory || !host.current || !content.current) return
    const resize = new ResizeObserver(() => {
      if (nearBottom.current) scrollToBottom()
      else onScroll()
    })
    resize.observe(host.current)
    resize.observe(content.current)
    if (stage.current) resize.observe(stage.current)
    return () => resize.disconnect()
  }, [viewingHistory, welcome, onScroll, scrollToBottom])

  return { host, content, stage, onScroll, recordHistoryAnchor, atBottom, scrollToBottom, revealHistory }
}
