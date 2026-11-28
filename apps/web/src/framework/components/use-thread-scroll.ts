import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'

export type ThreadScrollPosition = { atBottom: boolean; id?: string; offset?: number; top?: number }
export type ThreadScrollTarget = { revision: number; turnId?: string; permissionId?: string }

function rowOffset(row: Element, host: HTMLElement) {
  return row.getBoundingClientRect().top - host.getBoundingClientRect().top
}

export function useThreadScroll(
  first: number,
  last: number,
  pending: number,
  route: number,
  viewingHistory: boolean,
  welcome = false,
  onNearBottomChange?: (atBottom: boolean) => void,
  position?: RefObject<ThreadScrollPosition>,
  target?: ThreadScrollTarget,
) {
  const host = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const stage = useRef<HTMLElement>(null)
  const previous = useRef({ first: 0, last: 0, pending: 0, route, viewingHistory: false, welcome: false })
  const nearBottom = useRef(position?.current.atBottom ?? true)
  const restored = useRef(false)
  const followedTarget = useRef<number | undefined>(undefined)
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
    if (position) {
      const top = element.getBoundingClientRect().top
      const row = nearBottom.current ? undefined : [...element.querySelectorAll<HTMLElement>('[data-message-id]')]
        .find((item) => item.getBoundingClientRect().bottom > top)
      position.current = {
        atBottom: nearBottom.current, id: row?.dataset.messageId,
        offset: row ? rowOffset(row, element) : undefined, top: element.scrollTop,
      }
    }
    notifyBottom.current?.(nearBottom.current)
    setAtBottom(nearBottom.current)
  }, [position])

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
    if (!restored.current && position && !position.current.atBottom) {
      const { id, offset, top } = position.current
      const row = id && element.querySelector('[data-message-id="' + CSS.escape(id) + '"]')
      if (row) element.scrollTop += rowOffset(row, element) - (offset ?? 0)
      else element.scrollTop = top ?? 0
    } else if (keeper && first < keeper.seq && route === before.route) {
      const row = element.querySelector('[data-message-seq="' + keeper.seq + '"] article')
      if (row) element.scrollTop += row.getBoundingClientRect().top - element.getBoundingClientRect().top - keeper.offset
      anchor.current = null
    } else if ((!before.last || route !== before.route || (before.viewingHistory && !viewingHistory)
      || (!before.welcome && welcome)
      || ((before.welcome && !welcome || last > before.last || pending > before.pending) && nearBottom.current)) && !viewingHistory) {
      scrollToBottom()
      anchor.current = null
    }
    if (target && target.revision !== followedTarget.current && !viewingHistory) {
      const lookup = target.permissionId ? '[data-permission-id="' + CSS.escape(target.permissionId) + '"]'
        : target.turnId ? '[data-reply-turn="' + CSS.escape(target.turnId) + '"]' : undefined
      const row = lookup && element.querySelector<HTMLElement>(lookup)
      if (row) {
        element.scrollTop += rowOffset(row, element) - 64
        row.focus({ preventScroll: true })
      } else scrollToBottom()
      followedTarget.current = target.revision
    }
    restored.current = true
    previous.current = { first, last, pending, route, viewingHistory, welcome }
    onScroll()
  }, [first, last, pending, route, viewingHistory, welcome, onScroll, scrollToBottom, position, target])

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
