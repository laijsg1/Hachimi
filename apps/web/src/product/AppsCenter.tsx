import { useState } from 'react'
import { useI18n } from '../framework/i18n/index.ts'
import type { ScopedConnection } from '../framework/storage.ts'
import { useApps } from '../framework/sync/use-apps.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { McpServersPanel } from './McpServersPanel.tsx'
import { ComposioAppsPanel } from './ComposioAppsPanel.tsx'

export function AppsCenter({ connection, connected, revision }: { connection: ScopedConnection; connected: boolean; revision: number }) {
  const { t, formatNumber } = useI18n()
  const model = useApps(connection, connected, revision)
  const [tab, setTab] = useState<'apps' | 'mcp'>('apps')
  const budget = model.data?.budget

  return (
    <div className="apps-panel">
      <div className="panel-segments" role="group" aria-label={t('apps.typesAria')}>
        <Button type="button" size="sm" variant={tab === 'apps' ? 'secondary' : 'ghost'} aria-pressed={tab === 'apps'}
          onClick={() => setTab('apps')}>{t('apps.tab.connected')}</Button>
        <Button type="button" size="sm" variant={tab === 'mcp' ? 'secondary' : 'ghost'} aria-pressed={tab === 'mcp'}
          onClick={() => setTab('mcp')}>{t('apps.tab.mcp')}</Button>
        {connected && tab === 'apps' && <Button type="button" size="sm" variant="ghost" disabled={model.busy}
          onClick={() => void model.reload()}>{t('common.refresh')}</Button>}
      </div>
      {!connected && <p className="text-sm text-muted-foreground">{t('apps.connectRequired')}</p>}
      {connected && model.locked && <p className="apps-alert" role="alert">{t('apps.vaultLocked')}</p>}
      {connected && model.error && <p className="apps-alert" role="alert">{model.error}</p>}
      {connected && !model.data && model.busy && <p role="status" className="text-sm text-muted-foreground">{t('apps.loading')}</p>}
      {connected && !model.locked && (tab === 'apps' ? (
        model.data && <ComposioAppsPanel model={model} />
      ) : <>
        <p className="settings-group p-4 text-sm">{t('apps.mcpHint')}</p>
        <McpServersPanel connection={connection} revision={revision} />
        {budget && <label className="settings-group settings-row grid! gap-1.5 text-xs text-muted-foreground">
          {t('apps.toolBudget', { bytes: formatNumber(budget.bytes), limit: formatNumber(budget.limit) })}
          <meter className="apps-budget-meter" max={budget.limit} value={budget.bytes} />
        </label>}
      </>)}
      {connected && !model.data && !model.busy && !model.locked && tab === 'apps' && (
        <Button type="button" variant="outline" size="sm" onClick={() => void model.reload()}>{t('common.retry')}</Button>
      )}
    </div>
  )
}
