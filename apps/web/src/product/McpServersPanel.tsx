import { useI18n } from '../framework/i18n/index.ts'
import type { ScopedConnection } from '../framework/storage.ts'
import { useMcpServers } from '../framework/sync/use-mcp-servers.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { AppOAuth, AppStatus } from './AppConnectorControls.tsx'

export function McpServersPanel({ connection, revision }: {
  connection: ScopedConnection
  revision: number
}) {
  const { t } = useI18n()
  const model = useMcpServers(connection, revision)
  const servers = model.data?.servers
  return <section className="space-y-2" aria-label={t('apps.mcp.title')}>
    <h3 className="text-sm font-semibold">{t('apps.mcp.title')}</h3>
    {model.error && <div className="apps-actions">
      <p role="alert" className="apps-alert">{t('apps.mcp.loadFailed')}</p>
      <Button type="button" size="sm" variant="outline" onClick={model.retry}>{t('common.retry')}</Button>
    </div>}
    {model.failure && <p role="alert" className="apps-alert">{t('apps.mcp.updateFailed')}</p>}
    {!model.data && !model.error && <p role="status" className="text-sm text-muted-foreground">{t('apps.mcp.loading')}</p>}
    {servers?.length === 0 && <p className="text-sm text-muted-foreground">{t('apps.mcp.empty')}</p>}
    {servers?.map(({ id, label, endpoint, enabled, status, tools }) => <section key={id} className="apps-card" aria-label={label}>
      <header className="apps-card-heading">
        <h4 className="min-w-0 break-words text-sm font-semibold">{label}</h4>
        <AppStatus status={status} />
      </header>
      <p className="break-all text-xs text-muted-foreground">{endpoint}</p>
      <label className="flex items-center justify-between text-sm">{t('apps.mcp.enableServer')}
        <input type="checkbox" role="switch" className="grant-switch" checked={enabled} disabled={model.busy}
          onChange={(event) => {
            const checked = event.currentTarget.checked
            void model.setEnabled(id, checked)
          }} />
      </label>
      <div className="apps-actions">
        <Button type="button" variant="outline" size="sm" disabled={model.busy}
          onClick={() => void model.test(id)}>{t('apps.mcp.testConnection')}</Button>
        <Button type="button" variant="ghost" size="sm" className="text-destructive" disabled={model.busy}
          onClick={() => void model.remove(id)}>{t('apps.mcp.remove')}</Button>
      </div>
      {status !== 'ready' && <AppOAuth busy={model.busy} start={() => model.startOauth(id)} complete={model.completeOauth} />}
      {tools.length > 0 && (
        <details className="mcp-tools-details">
          <summary className="cursor-pointer select-none text-xs text-muted-foreground">{t('apps.mcp.toolsCount', { count: tools.length })}</summary>
          <ul className="mcp-tool-chips" aria-label={t('apps.mcp.toolsListAria')}>
            {tools.map(({ name }) => (
              <li key={name} className="mcp-tool-chip">{name}</li>
            ))}
          </ul>
        </details>
      )}
    </section>)}
  </section>
}
