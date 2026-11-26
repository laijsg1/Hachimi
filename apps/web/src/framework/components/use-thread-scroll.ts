import { useLayoutEffect, useRef } from 'react'

export function useThreadScroll(first: number, last: number, pending: number, route: number, viewingHistory: boolean) {
  const host = useRef<HTMLDivElement>(null)
  const previous = useRef({ first: 0, last: 0, pending: 0, route, viewingHistory: false })
  const nearBottom = useRef(true)
  const anchor = useRef<{ seq: number; offset: number }>(null)

  function recordHistoryAnchor() {
    const element = host.current
    const row = element?.querySelector('[data-message-seq="' + first + '"]')
    if (element && row) anchor.current = { seq: first, offset: row.getBoundingClientRect().top - element.getBoundingClientRect().top }
  }

  function onScroll() {
    const element = host.current
    if (element) nearBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 64
  }

  useLayoutEffect(() => {
    const element = host.current
    if (!element) return
    const before = previous.current
    const keeper = anchor.current
    if (keeper && first < keeper.seq) {
      const row = element.querySelector('[data-message-seq="' + keeper.seq + '"]')
      if (row) element.scrollTop += row.getBoundingClientRect().top - element.getBoundingClientRect().top - keeper.offset
      anchor.current = null
    } else if ((!before.last || route !== before.route || (before.viewingHistory && !viewingHistory)
      || ((last > before.last || pending > before.pending) && nearBottom.current)) && !viewingHistory) {
      element.scrollTop = element.scrollHeight
      anchor.current = null
    }
    previous.current = { first, last, pending, route, viewingHistory }
  }, [first, last, pending, route, viewingHistory])

  return { host, onScroll, recordHistoryAnchor }
}
