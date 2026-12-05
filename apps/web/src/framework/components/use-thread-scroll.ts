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

export function isNearBottom(metrics: ScrollMetrics, threshold = NEAR_BOTTOM_THRESHOLD) {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight < threshold
}

export function isLayoutInducedDetachment(previous: ScrollMetrics, current: ScrollMetrics) {
  if (previous.clientHeight <= 0 || current.clientHeight <= 0) return false
  const grewContent = current.scrollHeight > previous.scrollHeight + 1
  const shrankViewport = current.clientHeight < previous.clientHeight - 1
  if (!grewContent && !shrankViewport) return false
  return current.scrollTop >= previous.scrollTop - 2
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
) {
  const host = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const stage = useRef<HTMLElement>(null)
  const previous = useRef({
    first: 0, last: 0, pending: 0, route, viewingHistory: false, welcome: false, covered: false, sendRevision: 0,
  })
  const nearBottom = useRef(position?.current.atBottom ?? true)
  const metrics = useRef<ScrollMetrics>({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 })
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

  const syncPosition = useCallback((element: HTMLElement, allowLayoutPin: boolean) => {
    if (coveredRef.current || element.clientHeight <= 0) return
    const current = readMetrics(element)
    let bottom = isNearBottom(current)
    if (!bottom && allowLayoutPin && nearBottom.current && !viewingHistoryRef.current
      && isLayoutInducedDetachment(metrics.current, current)) {
      element.scrollTop = element.scrollHeight
      const pinned = readMetrics(element)
      metrics.current = pinned
      bottom = isNearBottom(pinned)
    } else {
      metrics.current = current
    }
    nearBottom.current = bottom
    if (position) {
      const top = element.getBoundingClientRect().top
      const row = bottom ? undefined : [...element.querySelectorAll<HTMLElement>('[data-message-id]')]
        .find((item) => item.getBoundingClientRect().bottom > top)
      position.current = {
        atBottom: bottom, id: row?.dataset.messageId,
        offset: row ? rowOffset(row, element) : undefined, top: element.scrollTop,
      }
    }
    notifyBottom.current?.(bottom)
    setAtBottom(bottom)
  }, [position])

  const onScroll = useCallback(() => {
    const element = host.current
    if (!element) return
    syncPosition(element, true)
  }, [syncPosition])

  const scrollToBottom = useCallback(() => {
    const element = host.current
    if (!element) return
    element.scrollTop = element.scrollHeight
    syncPosition(element, false)
  }, [syncPosition])

  const scheduleBottomSettle = useCallback(() => {
    cancelSettle()
    if (typeof requestAnimationFrame !== 'function') return
    raf.current = requestAnimationFrame(() => {
      raf.current = null
      const element = host.current
      if (!element || coveredRef.current || viewingHistoryRef.current || !nearBottom.current) return
      element.scrollTop = element.scrollHeight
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
    if (!restored.current && position && !position.current.atBottom) {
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
      || ((before.welcome && !welcome || (before.covered && !covered) || last > before.last || pending > before.pending) && nearBottom.current)) && !viewingHistory) {
      scrollToBottom()
      anchor.current = null
      allowLayoutPin = false
      settleBottom = !before.last || (before.covered && !covered) || sendRevision !== before.sendRevision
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
    previous.current = { first, last, pending, route, viewingHistory, welcome, covered, sendRevision }
    syncPosition(element, allowLayoutPin)
    if (settleBottom) scheduleBottomSettle()
  }, [first, last, pending, route, viewingHistory, welcome, covered, sendRevision, scrollToBottom, syncPosition, scheduleBottomSettle, position, target])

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
    const life = new AbortController()
    const { signal } = life
    const pinOnResume = () => {
      if (coveredRef.current || viewingHistoryRef.current || welcomeRef.current || !nearBottom.current) return
      const element = host.current
      if (!element || element.clientHeight <= 0) return
      element.scrollTop = element.scrollHeight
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
