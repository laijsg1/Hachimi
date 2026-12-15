import { useState } from 'react'
import { useI18n } from '../framework/i18n/index.ts'
import type { ScopedConnection } from '../framework/storage.ts'
import { useAmbient } from '../framework/sync/use-ambient.ts'
import { useApps } from '../framework/sync/use-apps.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { McpServersPanel } from './McpServersPanel.tsx'
import { ComposioAppsPanel } from './ComposioAppsPanel.tsx'

export function AppsCenter({ connection, connected, revision, ambientRevision }: {
  connection: ScopedConnection
  connected: boolean
  revision: number
  ambientRevision: number
}) {
  const { t } = useI18n()
  const model = useApps(connection, connected, revision)
  const ambient = useAmbient(connection, ambientRevision, connected, { clearStaleFeedbackOnMount: 'apps' })
  const [tab, setTab] = useState<'apps' | 'mcp'>('apps')

  return (
    <div className="apps-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="panel-segments" role="group" aria-label={t('apps.typesAria')}>
          <Button type="button" size="sm" variant={tab === 'apps' ? 'secondary' : 'ghost'} aria-pressed={tab === 'apps'}
            onClick={() => setTab('apps')}>{t('apps.tab.connected')}</Button>
          <Button type="button" size="sm" variant={tab === 'mcp' ? 'secondary' : 'ghost'} aria-pressed={tab === 'mcp'}
            onClick={() => setTab('mcp')}>{t('apps.tab.mcp')}</Button>
        </div>
        {connected && tab === 'apps' && <Button type="button" size="sm" variant="outline" disabled={model.busy}
          onClick={() => { void model.reload(); ambient.retry('apps') }}>{t('common.refresh')}</Button>}
      </div>
      {!connected && <p className="text-sm text-muted-foreground">{t('apps.connectRequired')}</p>}
      {connected && model.locked && <p className="apps-alert" role="alert">{t('apps.vaultLocked')}</p>}
      {connected && tab === 'apps' && model.error && <p className="apps-alert" role="alert">{model.error}</p>}
      {connected && tab === 'apps' && !model.data && model.busy && <p role="status" className="text-sm text-muted-foreground">{t('apps.loading')}</p>}
      {connected && !model.locked && (tab === 'apps' ? (
        model.data && <ComposioAppsPanel model={model} ambient={ambient} />
      ) : <>
        <p className="settings-group p-4 text-sm">{t('apps.mcpHint')}</p>
        <McpServersPanel connection={connection} revision={revision} />
      </>)}
      {connected && !model.data && !model.busy && !model.locked && tab === 'apps' && (
        <Button type="button" variant="outline" size="sm" onClick={() => void model.reload()}>{t('common.retry')}</Button>
      )}
    </div>
  )
}
