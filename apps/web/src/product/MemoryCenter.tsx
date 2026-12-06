import { useState } from 'react'
import type { MemoryCategory } from '@hachimi/protocol'
import { useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import { useMemory } from '../framework/sync/use-memory.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

type MemoryFilter = 'all' | 'response_style' | 'preference' | 'background'

const filterKeys: Record<MemoryFilter, MessageKey> = {
  all: 'memory.filter.all',
  response_style: 'memory.filter.responseStyle',
  preference: 'memory.filter.preference',
  background: 'memory.filter.background',
}

const filters = ['all', 'response_style', 'preference', 'background'] as const satisfies readonly MemoryFilter[]
const group: Record<MemoryCategory, Exclude<MemoryFilter, 'all'>> = {
  response_style: 'response_style',
  preference: 'preference',
  user_profile: 'background',
  ongoing_fact: 'background',
}

export function MemoryCenter({ enabled }: { enabled: boolean }) {
  const { t } = useI18n()
  return enabled ? <MemoryItems /> : <p className="text-sm text-muted-foreground">{t('memory.connectSupported')}</p>
}

function MemoryItems() {
  const { t } = useI18n()
  const [filter, setFilter] = useState<MemoryFilter>('all')
  const { items, error, connected, retry, forgetting, forgetError, forget } = useMemory()
  const visible = items?.filter(({ category }) => filter === 'all' || group[category] === filter)
  return (
    <div className="flex min-h-full flex-col items-start gap-4">
      <div className="panel-segments flex-wrap" role="group" aria-label={t('memory.categoriesAria')}>
        {filters.map((value) => (
          <Button type="button" variant="ghost" aria-pressed={value === filter} key={value} onClick={() => setFilter(value)}>
            {t(filterKeys[value])}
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
          {visible.map(({ id, category, content }) => (
            <li key={id} className="settings-group p-3">
              <div className="flex items-center justify-between">
                <p className="text-xs text-muted-foreground">{t(filterKeys[group[category]])}</p>
                <Button type="button" variant="ghost" size="sm" disabled={!connected || Boolean(forgetting)}
                  onClick={() => void forget(id)}>{forgetting === id ? t('memory.forgetting') : t('memory.forget')}</Button>
              </div>
              <p className="mt-1 whitespace-pre-wrap break-words text-sm" dir="auto">{content}</p>
            </li>
          ))}
        </ul>
      ) : !error && <p role="status" className="text-sm text-muted-foreground">
        {items ? t('memory.empty') : connected ? t('memory.loading') : t('memory.connectRequired')}
      </p>}
      <p className="mt-auto text-xs text-muted-foreground">{t('memory.hint')}</p>
    </div>
  )
}
