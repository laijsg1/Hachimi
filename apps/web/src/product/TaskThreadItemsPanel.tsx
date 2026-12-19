import { useMemo, useState } from 'react'
import type { RefObject } from 'react'
import { AlertTriangle, ArrowDown, ArrowUp, CornerDownRight, GitBranch, RefreshCw } from 'lucide-react'
import type { TaskThreadItem, TaskThreadItemKind, TaskThreadItemQuote } from '@hachimi/protocol'
import { useItemsScroll } from '../framework/components/use-items-timeline.ts'
import type { ItemsScrollPosition } from '../framework/components/use-items-timeline.ts'
import { useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

export const itemKindLabelKeys: Record<TaskThreadItemKind, MessageKey> = {
  progress: 'tasks.items.kind.progress',
  decision: 'tasks.items.kind.decision',
  blocker: 'tasks.items.kind.blocker',
}

export type TaskThreadItemsFilter = 'all' | 'decision' | 'blocker'

export function TaskThreadItemsPanel({
  active,
  items,
  oldestLoadedSeq,
  supported,
  loaded,
  error,
  paging,
  connected,
  activeRunning,
  liveLabel,
  disabledQuote,
  filter: controlledFilter,
  position,
  onFilterChange,
  onLoadOlder,
  onRetry,
  onQuoteItem,
  onNearBottomChange,
}: {
  active: boolean
  items: readonly TaskThreadItem[]
  oldestLoadedSeq: number
  supported: boolean
  loaded: boolean
  error: string | null
  paging: boolean
  connected: boolean
  activeRunning: boolean
  liveLabel?: string
  disabledQuote: boolean
  filter?: TaskThreadItemsFilter
  position?: RefObject<ItemsScrollPosition>
  onFilterChange?: (next: TaskThreadItemsFilter) => void
  onLoadOlder: () => void
  onRetry: () => void
  onQuoteItem: (quote: TaskThreadItemQuote) => void
  onNearBottomChange: (atBottom: boolean) => void
}) {
  const { t, formatDate, formatTime } = useI18n()
  const [localFilter, setLocalFilter] = useState<TaskThreadItemsFilter>('all')
  const filter = controlledFilter ?? localFilter
  const setFilter = onFilterChange ?? setLocalFilter
  const showFilters = items.length >= 4
  const activeFilter: TaskThreadItemsFilter = showFilters ? filter : 'all'

  const counts = useMemo(() => {
    let decision = 0
    let blocker = 0
    for (const item of items) {
      if (item.kind === 'decision') decision++
      else if (item.kind === 'blocker') blocker++
    }
    return { all: items.length, decision, blocker }
  }, [items])

  const visibleItems = useMemo(
    () => activeFilter === 'all' ? items : items.filter((item) => item.kind === activeFilter),
    [activeFilter, items],
  )

  const scroll = useItemsScroll({
    active,
    itemCount: visibleItems.length,
    firstSeq: visibleItems[0]?.seq ?? 0,
    lastSeq: visibleItems.at(-1)?.seq ?? 0,
    activeRunning,
    position,
    onNearBottomChange,
  })

  const today = formatDate(Date.now(), { preset: 'medium' })
  function itemTimestamp(createdAtMs: number) {
    const instant = new Date(createdAtMs)
    if (!Number.isFinite(instant.getTime())) return ''
    const date = formatDate(instant, { preset: 'medium' })
    const hm = formatTime(instant, { preset: 'hm-24h' })
    return date === today ? hm : `${date} ${hm}`
  }

  return (
    <div className="task-items-panel flex min-h-0 flex-1 flex-col" aria-label={t('tasks.items.panelAria')}>
      {showFilters && (
        <div className="task-items-filters dot-column" role="group" aria-label={t('tasks.items.filterAria')}>
          {([
            ['all', t('tasks.items.filterAll'), counts.all],
            ['decision', t('tasks.items.filterDecision'), counts.decision],
            ['blocker', t('tasks.items.filterBlocker'), counts.blocker],
          ] as const).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              className="task-items-filter-pill"
              aria-pressed={activeFilter === key}
              onClick={() => setFilter(key)}
            >
              <span>{label}</span>
              <span className="task-items-filter-count tabular-nums">{count}</span>
            </button>
          ))}
        </div>
      )}
      {error && (
        <div role="alert" className="task-items-error dot-column">
          <span className="min-w-0 flex-1">{error}</span>
          <Button type="button" variant="outline" size="sm" className="h-7 shrink-0 rounded-full px-3 text-xs"
            disabled={!connected || paging} onClick={onRetry}>
            <RefreshCw size={12} aria-hidden="true" />
            <span>{t('tasks.items.retry')}</span>
          </Button>
        </div>
      )}
      <div className="task-items-scroll min-h-0 flex-1 overflow-y-auto" ref={scroll.host} onScroll={scroll.onScroll}>
        <div className="dot-column task-items-column">
          {oldestLoadedSeq > 1 && (
            <div className="mb-3 text-center">
              <Button type="button" variant="ghost" size="sm" disabled={!connected || paging} onClick={onLoadOlder}>
                <ArrowUp size={14} aria-hidden="true" />
                <span>{paging ? t('tasks.items.loadingOlder') : t('tasks.items.loadOlder')}</span>
              </Button>
            </div>
          )}
          {!supported && loaded === false && !items.length && !error && connected ? (
            <div className="task-items-empty" role="status">
              <p>{t('tasks.items.unsupported')}</p>
            </div>
          ) : visibleItems.length > 0 ? (
            <ol className="task-items-timeline" aria-label={t('tasks.items.panelAria')}>
              {visibleItems.map((item) => (
                <li key={item.id} className="task-item-row" data-item-id={item.id} data-item-seq={item.seq} data-item-kind={item.kind}>
                  <span className="task-item-rail" aria-hidden="true">
                    <span className="task-item-dot" data-item-kind={item.kind} />
                  </span>
                  <article className="task-item-card" data-item-kind={item.kind}>
                    <header className="task-item-header">
                      <span className="task-item-badge" data-item-kind={item.kind}>
                        {item.kind === 'decision' && <GitBranch size={11} aria-hidden="true" />}
                        {item.kind === 'blocker' && <AlertTriangle size={11} aria-hidden="true" />}
                        <span>{t(itemKindLabelKeys[item.kind])}</span>
                      </span>
                      <span className="task-item-seq tabular-nums">#{item.seq}</span>
                      <time className="task-item-time tabular-nums" dateTime={new Date(item.createdAtMs).toISOString()}>
                        {itemTimestamp(item.createdAtMs)}
                      </time>
                      {!disabledQuote && supported && (
                        <button
                          type="button"
                          className="task-item-quote-btn"
                          aria-label={t('tasks.items.quoteActionAria', { seq: item.seq })}
                          onClick={() => onQuoteItem({
                            id: item.id,
                            seq: item.seq,
                            kind: item.kind,
                            title: item.title,
                          })}
                        >
                          <CornerDownRight size={12} aria-hidden="true" />
                          <span>{t('tasks.items.quoteAction')}</span>
                        </button>
                      )}
                    </header>
                    <h4 className="task-item-title">{item.title}</h4>
                    {item.detail && <p className="task-item-detail">{item.detail}</p>}
                  </article>
                </li>
              ))}
            </ol>
          ) : items.length > 0 ? (
            <div className="task-items-empty" role="status">
              <p>{oldestLoadedSeq > 1 ? t('tasks.items.emptyFilteredOlder') : t('tasks.items.emptyFiltered')}</p>
              <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
                {oldestLoadedSeq > 1 && (
                  <Button type="button" variant="outline" size="sm" className="rounded-full"
                    disabled={!connected || paging} onClick={onLoadOlder}>
                    <ArrowUp size={14} aria-hidden="true" />
                    <span>{paging ? t('tasks.items.loadingOlder') : t('tasks.items.loadOlder')}</span>
                  </Button>
                )}
                <Button type="button" variant="outline" size="sm" className="rounded-full" onClick={() => setFilter('all')}>
                  {t('tasks.items.showAll')}
                </Button>
              </div>
            </div>
          ) : !error ? (
            <div className="task-items-empty" role="status">
              <p>{activeRunning ? t('tasks.items.emptyRunning') : t('tasks.items.emptyIdle')}</p>
            </div>
          ) : null}
          {activeRunning && (
            <div className="task-items-live-row" role="status" aria-live="polite">
              <span className="task-items-live-pulse" aria-hidden="true" />
              <span className="min-w-0 truncate">{liveLabel || t('tasks.items.liveRunning')}</span>
            </div>
          )}
        </div>
      </div>
      {!scroll.atBottom && visibleItems.length > 0 && (
        <div className="thread-scroll-dock">
          <Button type="button" variant="outline" size="icon" className="thread-scroll-bottom"
            aria-label={t('chat.scrollToBottom')} onClick={scroll.scrollToBottom}>
            <ArrowDown aria-hidden="true" />
          </Button>
        </div>
      )}
    </div>
  )
}
