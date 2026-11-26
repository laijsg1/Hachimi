import { useCallback, useLayoutEffect, useRef, useState } from 'react'

export function useThreadScroll(first: number, last: number, pending: number, route: number, viewingHistory: boolean) {
  const host = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const previous = useRef({ first: 0, last: 0, pending: 0, route, viewingHistory: false })
  const nearBottom = useRef(true)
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
    setAtBottom(nearBottom.current)
  }, [])

  const scrollToBottom = useCallback(() => {
    const element = host.current
    if (!element) return
    element.scrollTop = element.scrollHeight
    onScroll()
  }, [onScroll])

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
      || ((last > before.last || pending > before.pending) && nearBottom.current)) && !viewingHistory) {
      scrollToBottom()
      anchor.current = null
    }
    previous.current = { first, last, pending, route, viewingHistory }
    onScroll()
  }, [first, last, pending, route, viewingHistory, onScroll, scrollToBottom])

  useLayoutEffect(() => {
    if (viewingHistory || !host.current || !content.current) return
    const resize = new ResizeObserver(() => {
      if (nearBottom.current) scrollToBottom()
      else onScroll()
    })
    resize.observe(host.current)
    resize.observe(content.current)
    return () => resize.disconnect()
  }, [viewingHistory, onScroll, scrollToBottom])

  return { host, content, onScroll, recordHistoryAnchor, atBottom, scrollToBottom }
}
