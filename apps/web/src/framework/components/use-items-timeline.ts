import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { isNearBottom, maxScrollTop } from './use-thread-scroll.ts'

export type ThreadViewTab = 'chat' | 'items'

export type ItemsScrollPosition = { atBottom: boolean; top: number; seq?: number; offset?: number }

export function useItemsScroll({
  active,
  itemCount,
  firstSeq = 0,
  lastSeq,
  activeRunning,
  position,
  onNearBottomChange,
}: {
  active: boolean
  itemCount: number
  firstSeq?: number
  lastSeq: number
  activeRunning: boolean
  position?: RefObject<ItemsScrollPosition>
  onNearBottomChange?: (atBottom: boolean) => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const nearBottom = useRef(position?.current.atBottom ?? true)
  const initialized = useRef(false)
  const wasActive = useRef(active)
  const prevFirstSeq = useRef(firstSeq)
  const savedAnchor = useRef<ItemsScrollPosition>(position?.current ?? { atBottom: true, top: 0 })
  const [atBottom, setAtBottom] = useState(position?.current.atBottom ?? true)
  const notifyBottom = useRef(onNearBottomChange)
  notifyBottom.current = onNearBottomChange
  const activeRef = useRef(active)
  activeRef.current = active

  const syncPosition = useCallback((element: HTMLElement) => {
    if (!activeRef.current || element.clientHeight <= 0) return
    const bottom = isNearBottom({
      scrollTop: element.scrollTop,
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
    })
    nearBottom.current = bottom
    let nextAnchor: ItemsScrollPosition
    if (bottom) {
      nextAnchor = { atBottom: true, top: element.scrollTop }
    } else {
      const hostTop = element.getBoundingClientRect().top
      const row = [...element.querySelectorAll<HTMLElement>('[data-item-seq]')]
        .find((item) => item.getBoundingClientRect().bottom > hostTop)
      const seq = row?.dataset.itemSeq ? Number(row.dataset.itemSeq) : undefined
      nextAnchor = {
        atBottom: false,
        top: element.scrollTop,
        seq: Number.isFinite(seq) ? seq : undefined,
        offset: row ? row.getBoundingClientRect().top - hostTop : undefined,
      }
    }
    savedAnchor.current = nextAnchor
    if (position) position.current = nextAnchor
    setAtBottom(bottom)
    notifyBottom.current?.(bottom)
  }, [position])

  const onScroll = useCallback(() => {
    const element = host.current
    if (!element) return
    syncPosition(element)
  }, [syncPosition])

  const scrollToBottom = useCallback(() => {
    const element = host.current
    if (!element) return
    element.scrollTop = maxScrollTop(element)
    syncPosition(element)
  }, [syncPosition])

  const restoreAnchor = useCallback((element: HTMLElement) => {
    const anchor = position?.current ?? savedAnchor.current
    const row = anchor.seq !== undefined ? element.querySelector<HTMLElement>(`[data-item-seq="${anchor.seq}"]`) : null
    if (row) {
      element.scrollTop += (row.getBoundingClientRect().top - element.getBoundingClientRect().top) - (anchor.offset ?? 0)
    } else {
      element.scrollTop = anchor.top
    }
  }, [position])

  useLayoutEffect(() => {
    if (!active) {
      wasActive.current = false
      return
    }
    const element = host.current
    if (!element) return
    const becameActive = !wasActive.current
    const prependedOlder = prevFirstSeq.current > 0 && firstSeq > 0 && firstSeq < prevFirstSeq.current
    if (!initialized.current) {
      if (nearBottom.current) {
        element.scrollTop = maxScrollTop(element)
      } else {
        restoreAnchor(element)
      }
      initialized.current = true
    } else if (nearBottom.current) {
      element.scrollTop = maxScrollTop(element)
    } else if (becameActive || prependedOlder) {
      restoreAnchor(element)
    }
    wasActive.current = true
    prevFirstSeq.current = firstSeq
    syncPosition(element)
  }, [active, itemCount, firstSeq, lastSeq, activeRunning, restoreAnchor, syncPosition])

  useLayoutEffect(() => {
    if (!active || !host.current || typeof ResizeObserver !== 'function') return
    const element = host.current
    const observer = new ResizeObserver(() => {
      if (!activeRef.current || element.clientHeight <= 0) return
      if (nearBottom.current) {
        element.scrollTop = maxScrollTop(element)
      }
      syncPosition(element)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [active, syncPosition])

  return { host, onScroll, atBottom, scrollToBottom }
}

export function useThreadTabUnread({
  activeTab,
  interactive,
  chatNearBottom,
  itemsNearBottom,
  itemsFilterAll,
  latestIncomingChatSeq,
  latestItemSeq,
  chatReady,
  itemsReady,
}: {
  activeTab: ThreadViewTab
  interactive: boolean
  chatNearBottom: boolean
  itemsNearBottom: boolean
  itemsFilterAll: boolean
  latestIncomingChatSeq: number
  latestItemSeq: number
  chatReady: boolean
  itemsReady: boolean
}) {
  const chatSeeded = useRef(false)
  const itemsSeeded = useRef(false)
  const [readChatSeq, setReadChatSeq] = useState(0)
  const [readItemSeq, setReadItemSeq] = useState(0)

  useEffect(() => {
    if (!chatReady) return
    if (!chatSeeded.current) {
      chatSeeded.current = true
      setReadChatSeq(latestIncomingChatSeq)
      return
    }
    if (interactive && activeTab === 'chat' && chatNearBottom) {
      setReadChatSeq((current) => Math.max(current, latestIncomingChatSeq))
    }
  }, [activeTab, chatNearBottom, chatReady, interactive, latestIncomingChatSeq])

  useEffect(() => {
    if (!itemsReady) return
    if (!itemsSeeded.current) {
      itemsSeeded.current = true
      setReadItemSeq(latestItemSeq)
      return
    }
    if (interactive && activeTab === 'items' && itemsNearBottom && itemsFilterAll) {
      setReadItemSeq((current) => Math.max(current, latestItemSeq))
    }
  }, [activeTab, interactive, itemsFilterAll, itemsNearBottom, itemsReady, latestItemSeq])

  const unreadChat = chatSeeded.current && latestIncomingChatSeq > readChatSeq
  const unreadItems = itemsSeeded.current && latestItemSeq > readItemSeq

  return { unreadChat, unreadItems }
}
