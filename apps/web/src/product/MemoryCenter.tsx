import { useState } from 'react'
import type { MemoryItem } from '@hachimi/protocol'
import { useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import type { ScopedConnection } from '../framework/storage.ts'
import { useMemory } from '../framework/sync/use-memory.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { AmbientWatchesSection } from './AmbientWatchesSection.tsx'

const buckets = ['user', 'memory'] as const
const filters = ['all', ...buckets] as const
type MemoryFilter = typeof filters[number]
type MemoryTab = 'items' | 'expectedFocus'

function bucketOf(item: MemoryItem) {
  return item.bucket ?? (item.category === 'ongoing_fact' ? 'memory' : 'user')
}

const sourceKeys: Partial<Record<NonNullable<MemoryItem['authorKind']>, MessageKey>> = {
  router: 'memory.source.chat', thread: 'memory.source.chat', reviewer: 'memory.source.review', dream: 'memory.source.dream',
}

export function MemoryCenter({ enabled, connection, connected, ambientRevision }: {
  enabled: boolean
  connection: ScopedConnection
  connected: boolean
  ambientRevision: number
}) {
  const { t } = useI18n()
  const [tab, setTab] = useState<MemoryTab>('items')

  return (
    <div className="flex min-h-full min-w-0 flex-col items-start gap-4">
      <div className="panel-segments" role="group" aria-label={t('memory.viewsAria')}>
        <Button type="button" size="sm" variant={tab === 'items' ? 'secondary' : 'ghost'} aria-pressed={tab === 'items'}
          onClick={() => setTab('items')}>{t('memory.tab.items')}</Button>
        <Button type="button" size="sm" variant={tab === 'expectedFocus' ? 'secondary' : 'ghost'} aria-pressed={tab === 'expectedFocus'}
          onClick={() => setTab('expectedFocus')}>{t('memory.tab.expectedFocus')}</Button>
      </div>
      {tab === 'items'
        ? (enabled ? <MemoryItems /> : <p className="text-sm text-muted-foreground">{t('memory.connectSupported')}</p>)
        : <AmbientWatchesSection connection={connection} connected={connected} revision={ambientRevision} />}
    </div>
  )
}

function MemoryItems() {
  const { t, formatDateTime } = useI18n()
  const [filter, setFilter] = useState<MemoryFilter>('all')
  const { items, budgets, lastDreamAtMs, canConsolidate, consolidating, consolidateNotice, consolidate,
    error, connected, retry, forgetting, forgetError, forget } = useMemory()
  const visible = items?.filter(item => filter === 'all' || bucketOf(item) === filter)
  return (
    <div className="flex w-full min-w-0 flex-1 flex-col items-start gap-4">
      {budgets && <>
        <div className="grid w-full min-w-0 grid-cols-2 gap-3 text-xs">
          {buckets.map(bucket => {
            const { usedBytes, limitBytes } = budgets[bucket]
            const usage = t('memory.usage', { used: usedBytes, limit: limitBytes, percent: Math.round(100 * usedBytes / limitBytes) })
            return <div key={bucket} className="grid min-w-0 gap-1">
              <span>{t(`memory.filter.${bucket}`)}</span>
              <progress className="h-1 w-full" aria-label={t(`memory.filter.${bucket}`)} aria-valuetext={usage} value={usedBytes} max={limitBytes} />
              <span className="text-muted-foreground tabular-nums">{usage}</span>
            </div>
          })}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" disabled={!connected || consolidating || !canConsolidate} onClick={() => void consolidate()}>
            {t(consolidating ? 'memory.consolidating' : 'memory.consolidate')}
          </Button>
          {lastDreamAtMs !== undefined && <span className="text-xs text-muted-foreground">
            {t('memory.lastDream', { time: formatDateTime(lastDreamAtMs) })}
          </span>}
        </div>
        {connected && !canConsolidate && (
          <p className="text-xs text-muted-foreground">{t('memory.consolidateUnavailable')}</p>
        )}
      </>}
      {consolidateNotice && <p role="alert" className="text-sm text-muted-foreground">{consolidateNotice}</p>}
      <div className="panel-segments flex-wrap" role="group" aria-label={t('memory.categoriesAria')}>
        {filters.map((value) => (
          <Button type="button" variant="ghost" aria-pressed={value === filter} key={value} onClick={() => setFilter(value)}>
            {t(`memory.filter.${value}`)}
          </Button>
        ))}
      </div>
      {error && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-destructive">{error}</p>
          <Button type="button" variant="outline" disabled={!connected} onClick={retry}>{t('common.retry')}</Button>
        </div>
      )}
      {forgetError && <p role="alert" className="text-sm text-destructive">{forgetError}</p>}
      {visible?.length ? (
        <ul className="grid w-full gap-2" aria-label={t('memory.itemsAria')}>
          {visible.map(item => {
            const { id, content, handle, authorKind } = item
            const source = authorKind && sourceKeys[authorKind]
            return (
              <li key={handle ?? id} className="settings-group min-w-0 p-3">
                <div className="flex items-center justify-between">
                  <p className="text-xs text-muted-foreground">{t(`memory.filter.${bucketOf(item)}`)}{source && ' · ' + t(source)}</p>
                  <Button type="button" variant="ghost" size="sm" disabled={!connected || Boolean(forgetting)}
                    onClick={() => void forget(id)}>{forgetting === id ? t('memory.forgetting') : t('memory.forget')}</Button>
                </div>
                <p className="mt-1 whitespace-pre-wrap break-words text-sm" dir="auto">{content}</p>
              </li>
            )
          })}
        </ul>
      ) : !error && <p role="status" className="text-sm text-muted-foreground">
        {items ? t('memory.empty') : connected ? t('memory.loading') : t('memory.connectRequired')}
      </p>}
      <p className="mt-auto text-xs text-muted-foreground">{t('memory.hint')}</p>
    </div>
  )
}
