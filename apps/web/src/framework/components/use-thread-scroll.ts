import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { nativeAppState, subscribeNativeConnection } from '../native/app-lifecycle.ts'

export type ThreadScrollPosition = { atBottom: boolean; id?: string; offset?: number; top?: number }
export type ThreadScrollTarget = { revision: number; turnId?: string; permissionId?: string }
export type ScrollMetrics = { scrollTop: number; scrollHeight: number; clientHeight: number }

export const NEAR_BOTTOM_THRESHOLD = 88

function rowOffset(row: Element, host: HTMLElement) {
  return row.getBoundingClientRect().top - host.getBoundingClientRect().top
}

function readMetrics(element: HTMLElement): ScrollMetrics {
  return {
    scrollTop: element.scrollTop,
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight,
  }
}

export function maxScrollTop(element: HTMLElement) {
  return Math.max(0, element.scrollHeight - element.clientHeight)
}

export function isNearBottom(metrics: ScrollMetrics, threshold = NEAR_BOTTOM_THRESHOLD) {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight < threshold
}

export function isLayoutInducedDetachment(previous: ScrollMetrics, current: ScrollMetrics, userScrolling = false) {
  if (userScrolling || previous.clientHeight <= 0 || current.clientHeight <= 0) return false
  const heightChanged = Math.abs(current.scrollHeight - previous.scrollHeight) > 1
  const viewportChanged = Math.abs(current.clientHeight - previous.clientHeight) > 1
  return heightChanged || viewportChanged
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
  covered = false,
  sendRevision = 0,
  tailSignature = '',
  anchorSteps = false,
) {
  const host = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const stage = useRef<HTMLElement>(null)
  const previous = useRef({
    first: 0, last: 0, pending: 0, route, viewingHistory: false, welcome: false, covered: false, sendRevision: 0, tailSignature: '',
  })
  const nearBottom = useRef(position?.current.atBottom ?? true)
  const metrics = useRef<ScrollMetrics>({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 })
  const userTouchActive = useRef(false)
  const userScrollUntil = useRef(0)
  const restored = useRef(false)
  const followedTarget = useRef<number | undefined>(undefined)
  const notifyBottom = useRef(onNearBottomChange)
  notifyBottom.current = onNearBottomChange
  const coveredRef = useRef(covered)
  coveredRef.current = covered
  const viewingHistoryRef = useRef(viewingHistory)
  viewingHistoryRef.current = viewingHistory
  const welcomeRef = useRef(welcome)
  welcomeRef.current = welcome
  const raf = useRef<number | null>(null)
  const [atBottom, setAtBottom] = useState(true)
  const liveAnchor = useRef<{ turnId: string; requestId?: string; offset: number } | null>(null)
  const anchor = useRef<{ seq: number; offset: number }>(null)

  const cancelSettle = useCallback(() => {
    if (raf.current !== null) {
      cancelAnimationFrame(raf.current)
      raf.current = null
    }
  }, [])

  useEffect(() => cancelSettle, [cancelSettle])

  function recordHistoryAnchor() {
    const element = host.current
    const row = element?.querySelector('[data-message-seq="' + first + '"] article')
    if (element && row) anchor.current = { seq: first, offset: row.getBoundingClientRect().top - element.getBoundingClientRect().top }
  }

  const isUserScrolling = useCallback(() => {
    return userTouchActive.current || performance.now() < userScrollUntil.current
  }, [])

  const syncPosition = useCallback((element: HTMLElement, allowLayoutPin: boolean) => {
    if (coveredRef.current || element.clientHeight <= 0) return
    const now = performance.now()
    const current = readMetrics(element)
    const previousMetrics = metrics.current
    const userScrolling = isUserScrolling()
    if (userScrolling && !userTouchActive.current && Math.abs(current.scrollTop - previousMetrics.scrollTop) > 1) {
      userScrollUntil.current = Math.max(userScrollUntil.current, now + 220)
    }
    let bottom = isNearBottom(current)
    if (!bottom && allowLayoutPin && nearBottom.current && !viewingHistoryRef.current
      && isLayoutInducedDetachment(previousMetrics, current, userScrolling)) {
      element.scrollTop = maxScrollTop(element)
      const pinned = readMetrics(element)
      metrics.current = pinned
      bottom = isNearBottom(pinned)
    } else {
      metrics.current = current
    }
    nearBottom.current = bottom
    if (bottom && !userTouchActive.current) userScrollUntil.current = 0
    if (position) {
      const top = element.getBoundingClientRect().top
      const row = bottom ? undefined : [...element.querySelectorAll<HTMLElement>('[data-message-id]')]
        .find((item) => item.getBoundingClientRect().bottom > top)
      position.current = {
        atBottom: bottom, id: row?.dataset.messageId,
        offset: row ? rowOffset(row, element) : undefined, top: element.scrollTop,
      }
    }
    if (anchorSteps) {
      const row = !bottom && element.querySelector<HTMLElement>('[data-live-turn]')
      liveAnchor.current = row && row.dataset.liveTurn ? {
        turnId: row.dataset.liveTurn, requestId: row.dataset.requestId, offset: rowOffset(row, element),
      } : null
    }
    notifyBottom.current?.(bottom)
    setAtBottom(bottom)
  }, [isUserScrolling, position, anchorSteps])

  const onScroll = useCallback(() => {
    const element = host.current
    if (!element) return
    syncPosition(element, true)
  }, [syncPosition])

  const scrollToBottom = useCallback(() => {
    const element = host.current
    if (!element) return
    element.scrollTop = maxScrollTop(element)
    syncPosition(element, false)
  }, [syncPosition])

  const scheduleBottomSettle = useCallback(() => {
    cancelSettle()
    if (typeof requestAnimationFrame !== 'function') return
    raf.current = requestAnimationFrame(() => {
      raf.current = null
      const element = host.current
      if (!element || coveredRef.current || viewingHistoryRef.current || !nearBottom.current) return
      element.scrollTop = maxScrollTop(element)
      syncPosition(element, false)
    })
  }, [cancelSettle, syncPosition])

  useLayoutEffect(() => {
    const element = host.current
    if (!element) return
    const before = previous.current
    const keeper = anchor.current
    let allowLayoutPin = true
    let settleBottom = false
    if ((!restored.current || (before.covered && !covered && sendRevision === before.sendRevision))
      && position && !position.current.atBottom) {
      const { id, offset, top } = position.current
      const row = id && element.querySelector('[data-message-id="' + CSS.escape(id) + '"]')
      if (row) element.scrollTop += rowOffset(row, element) - (offset ?? 0)
      else element.scrollTop = top ?? 0
      allowLayoutPin = false
    } else if (keeper && first < keeper.seq && route === before.route) {
      const row = element.querySelector('[data-message-seq="' + keeper.seq + '"] article')
      if (row) element.scrollTop += row.getBoundingClientRect().top - element.getBoundingClientRect().top - keeper.offset
      anchor.current = null
      allowLayoutPin = false
    } else if ((!before.last || route !== before.route || (before.viewingHistory && !viewingHistory)
      || (!before.welcome && welcome)
      || sendRevision !== before.sendRevision
      || ((before.welcome && !welcome || (before.covered && !covered) || last > before.last || pending > before.pending || tailSignature !== before.tailSignature) && nearBottom.current)) && !viewingHistory) {
      scrollToBottom()
      anchor.current = null
      allowLayoutPin = false
      settleBottom = !before.last || (before.covered && !covered) || sendRevision !== before.sendRevision
    }
    // When an expanded stream settles into chat-flow bubbles, preserve the reader's signed offset relative to the turn.
    const live = liveAnchor.current
    if (live && !nearBottom.current && !viewingHistory && sendRevision === before.sendRevision) {
      const finalRow = element.querySelector('[data-sealed-turn="' + CSS.escape(live.turnId) + '"]')
        ?? (live.requestId && element.querySelector('[data-sealed-turn][data-request-id="' + CSS.escape(live.requestId) + '"]'))
      if (finalRow) {
        const saved = position?.current
        const row = saved?.id && element.querySelector('[data-message-id="' + CSS.escape(saved.id) + '"]')
        element.scrollTop += row ? rowOffset(row, element) - (saved?.offset ?? 0)
          : rowOffset(finalRow, element) - live.offset
        allowLayoutPin = false
      }
    }
    if (target && target.revision !== followedTarget.current && !viewingHistory) {
      const lookup = target.permissionId ? '[data-permission-id="' + CSS.escape(target.permissionId) + '"]'
        : target.turnId ? '[data-reply-turn="' + CSS.escape(target.turnId) + '"]' : undefined
      const row = lookup && element.querySelector<HTMLElement>(lookup)
      if (row) {
        element.scrollTop += rowOffset(row, element) - 64
        row.focus({ preventScroll: true })
        allowLayoutPin = false
        settleBottom = false
      } else scrollToBottom()
      followedTarget.current = target.revision
    }
    restored.current = true
    previous.current = { first, last, pending, route, viewingHistory, welcome, covered, sendRevision, tailSignature }
    syncPosition(element, allowLayoutPin)
    if (settleBottom) scheduleBottomSettle()
  }, [first, last, pending, route, viewingHistory, welcome, covered, sendRevision, tailSignature, scrollToBottom, syncPosition, scheduleBottomSettle, position, target])

  useLayoutEffect(() => {
    if (viewingHistory || !host.current || !content.current) return
    const resize = new ResizeObserver(() => {
      if (coveredRef.current || !host.current || host.current.clientHeight <= 0) return
      if (nearBottom.current) scrollToBottom()
      else syncPosition(host.current, false)
    })
    resize.observe(host.current)
    resize.observe(content.current)
    if (stage.current) resize.observe(stage.current)
    return () => resize.disconnect()
  }, [viewingHistory, welcome, scrollToBottom, syncPosition])

  useEffect(() => {
    const element = host.current
    if (!element || typeof element.addEventListener !== 'function') return
    const life = new AbortController()
    const { signal } = life
    let touchStartY: number | null = null

    element.addEventListener('touchstart', (event) => {
      touchStartY = event.touches[0]?.clientY ?? null
    }, { passive: true, signal })

    element.addEventListener('touchmove', (event) => {
      const y = event.touches[0]?.clientY
      if (touchStartY !== null && y !== undefined && Math.abs(y - touchStartY) >= 6) {
        userTouchActive.current = true
        userScrollUntil.current = performance.now() + 900
      }
    }, { passive: true, signal })

    const endTouch = () => {
      if (userTouchActive.current) {
        userTouchActive.current = false
        userScrollUntil.current = Math.max(userScrollUntil.current, performance.now() + 700)
      }
      touchStartY = null
    }
    element.addEventListener('touchend', endTouch, { passive: true, signal })
    element.addEventListener('touchcancel', endTouch, { passive: true, signal })

    element.addEventListener('wheel', () => {
      userScrollUntil.current = performance.now() + 450
    }, { passive: true, signal })

    element.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'mouse' && event.offsetX >= element.clientWidth - 20) {
        userScrollUntil.current = performance.now() + 600
      }
    }, { passive: true, signal })

    element.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown' || event.key === 'PageUp' || event.key === 'PageDown' || event.key === 'Home' || event.key === 'End' || event.key === ' ') {
        userScrollUntil.current = performance.now() + 450
      }
    }, { passive: true, signal })

    return () => life.abort()
  }, [])

  useEffect(() => {
    const life = new AbortController()
    const { signal } = life
    const pinOnResume = () => {
      if (coveredRef.current || viewingHistoryRef.current || welcomeRef.current || !nearBottom.current) return
      const element = host.current
      if (!element || element.clientHeight <= 0) return
      element.scrollTop = maxScrollTop(element)
      syncPosition(element, false)
      scheduleBottomSettle()
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') pinOnResume()
    }, { signal })
    subscribeNativeConnection((reconnect) => {
      if (reconnect && nativeAppState() !== false) pinOnResume()
    }, signal)
    return () => life.abort()
  }, [scheduleBottomSettle, syncPosition])

  return { host, content, stage, onScroll, recordHistoryAnchor, atBottom, scrollToBottom }
}
