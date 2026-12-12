import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'

interface TableScrollState {
  overflowX: boolean
  canScrollLeft: boolean
  canScrollRight: boolean
}

const INITIAL_SCROLL_STATE: TableScrollState = {
  overflowX: false,
  canScrollLeft: false,
  canScrollRight: false,
}

const SCROLL_EPSILON_PX = 2

function measureTableScroll(el: HTMLDivElement): TableScrollState {
  const maxScroll = el.scrollWidth - el.clientWidth
  if (maxScroll <= SCROLL_EPSILON_PX) return INITIAL_SCROLL_STATE
  const left = Math.max(0, el.scrollLeft)
  return {
    overflowX: true,
    canScrollLeft: left > SCROLL_EPSILON_PX,
    canScrollRight: left < maxScroll - SCROLL_EPSILON_PX,
  }
}

export function ScrollableTable({
  ariaLabel,
  children,
  className,
}: {
  ariaLabel: string
  children?: ReactNode
  className?: string
}) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const tableRef = useRef<HTMLTableElement>(null)
  const [scrollState, setScrollState] = useState<TableScrollState>(INITIAL_SCROLL_STATE)

  const syncScrollState = useCallback(() => {
    const el = scrollerRef.current
    if (!el) return
    const next = measureTableScroll(el)
    setScrollState((prev) => (
      prev.overflowX === next.overflowX
      && prev.canScrollLeft === next.canScrollLeft
      && prev.canScrollRight === next.canScrollRight
        ? prev
        : next
    ))
  }, [])

  useEffect(() => {
    const el = scrollerRef.current
    if (!el) return
    syncScrollState()
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(syncScrollState) : 0
    if (typeof ResizeObserver === 'undefined') {
      return () => {
        if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
      }
    }
    const observer = new ResizeObserver(syncScrollState)
    observer.observe(el)
    if (tableRef.current) observer.observe(tableRef.current)
    return () => {
      if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
      observer.disconnect()
    }
  }, [syncScrollState, children])

  const shellClassName = className ? `dot-markdown-table-shell ${className}` : 'dot-markdown-table-shell'
  const overflowAttr = scrollState.overflowX ? 'true' : undefined
  const leftAttr = scrollState.canScrollLeft ? 'true' : undefined
  const rightAttr = scrollState.canScrollRight ? 'true' : undefined

  return (
    <div
      className={shellClassName}
      data-overflow-x={overflowAttr}
      data-can-scroll-left={leftAttr}
      data-can-scroll-right={rightAttr}
    >
      <div
        ref={scrollerRef}
        className="dot-markdown-table-wrap"
        tabIndex={0}
        role="region"
        aria-label={ariaLabel}
        data-overflow-x={overflowAttr}
        data-can-scroll-left={leftAttr}
        data-can-scroll-right={rightAttr}
        onScroll={syncScrollState}
      >
        <table ref={tableRef}>{children}</table>
      </div>
    </div>
  )
}
