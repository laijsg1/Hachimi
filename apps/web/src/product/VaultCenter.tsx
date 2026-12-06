import { useState } from 'react'
import { useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import type { Connection } from '../framework/storage.ts'
import { useVault } from '../framework/sync/use-vault.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { VaultEntriesPanel } from './VaultEntriesPanel.tsx'
import { VaultTemplatesPanel } from './VaultTemplatesPanel.tsx'

const stateKeys: Record<'locked' | 'unconfigured', MessageKey> = {
  locked: 'vault.status.locked',
  unconfigured: 'vault.status.unconfigured',
}

export function VaultCenter({ connection, connected }: { connection: Connection; connected: boolean }) {
  const { t } = useI18n()
  const model = useVault(connection, connected)
  const [tab, setTab] = useState<'login' | 'api_credential'>('login')
  const data = model.data
  const status = data?.status
  const credentials = data?.entries?.filter(({ kind }) => kind === tab) ?? []

  return (
    <div className="apps-panel">
      {!connected ? <p className="text-sm text-muted-foreground">{t('vault.connectRequired')}</p> : <>
        {status?.status !== 'ready' && <div className="apps-card vault-status">
          <div role="status" className="grid min-w-0 gap-1 text-sm">
            {status ? <span className="font-semibold">{t(stateKeys[status.status])}</span>
              : <span>{model.busy ? t('vault.status.loading') : t('vault.status.unavailable')}</span>}
          </div>
          <Button type="button" variant="outline" size="sm" disabled={model.busy} onClick={() => void model.run()}>{t('vault.refresh')}</Button>
        </div>}
        {status?.status === 'locked' && <p role="alert" className="apps-alert">{t('vault.lockedNotice')}</p>}
        {status?.status === 'unconfigured' && <p className="text-sm text-muted-foreground">{t('vault.unconfiguredNotice')}</p>}
        {model.error && <p role="alert" className="apps-alert">{model.error}</p>}
        {status?.status === 'ready' && <>
          <div className="panel-segments" role="group" aria-label={t('vault.typesAria')}>
            <Button type="button" size="sm" variant={tab === 'login' ? 'secondary' : 'ghost'} aria-pressed={tab === 'login'}
              onClick={() => setTab('login')}>{t('vault.tab.login')}</Button>
            <Button type="button" size="sm" variant={tab === 'api_credential' ? 'secondary' : 'ghost'} aria-pressed={tab === 'api_credential'}
              onClick={() => setTab('api_credential')}>{t('vault.tab.api')}</Button>
          </div>
          <VaultEntriesPanel key={tab} kind={tab} entries={credentials} model={model} />
          {tab === 'api_credential' && data?.templates && (
            <VaultTemplatesPanel entries={credentials} templates={data.templates} model={model} />
          )}
        </>}
      </>}
    </div>
  )
}
