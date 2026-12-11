import type { AmbientSourceGrant } from '@hachimi/protocol'
import { useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import type { ScopedConnection } from '../framework/storage.ts'
import { useAmbient } from '../framework/sync/use-ambient.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

const statusKeys: Record<AmbientSourceGrant['lastStatus'], MessageKey> = {
  invited: 'automation.ambient.status.invited',
  ready: 'automation.ambient.status.ready',
  synced: 'automation.ambient.status.synced',
  error: 'automation.ambient.status.error',
  paused: 'automation.ambient.status.paused',
  revoked: 'automation.ambient.status.revoked',
  stale: 'automation.ambient.status.stale',
}

type BackfillStatus = NonNullable<AmbientSourceGrant['backfill']>['status']

const backfillStatusKeys: Record<BackfillStatus, MessageKey> = {
  running: 'automation.ambient.backfill.running',
  completed: 'automation.ambient.backfill.completed',
  budget_truncated: 'automation.ambient.backfill.budget_truncated',
  source_limited: 'automation.ambient.backfill.source_limited',
  error: 'automation.ambient.backfill.error',
}

type Model = ReturnType<typeof useAmbient>

function GrantEntry({ model, grant }: { model: Model; grant: AmbientSourceGrant }) {
  const { t, formatDate } = useI18n()
  const { label, id, grantGeneration, enabled, lastStatus, intervalMs, scopeHint } = grant
  const { backfill, upgradeAvailable } = grant
  const once = lastStatus === 'invited' || lastStatus === 'revoked'
  const canToggle = enabled || lastStatus === 'paused'
  return (
    <li className="space-y-2 rounded-md border p-3">
      <div className="flex items-center justify-between gap-3">
        <h4 className="min-w-0 break-words font-medium">{label}</h4>
        {canToggle && <input type="checkbox" role="switch" className="grant-switch shrink-0" aria-label={t('automation.ambient.switchAria', { label })}
          checked={enabled} disabled={model.busy} onChange={() => void model.run((api) =>
            api.ambientGrant(id, { grantGeneration, action: enabled ? 'pause' : 'enable' }))} />}
      </div>
      <p className="break-words text-sm text-muted-foreground">{t('automation.ambient.grantMeta', { status: t(statusKeys[lastStatus]), minutes: intervalMs / 60000 })}</p>
      <p className="break-words text-sm">{scopeHint}</p>
      {once && <Button type="button" size="sm" disabled={model.busy}
        onClick={() => void model.run((api) => api.ambientGrant(id, { grantGeneration, action: 'approve_with_backfill' }))}>{t('automation.ambient.approveWithBackfill')}</Button>}
      {backfill && <p role="status" className="text-sm text-muted-foreground">
        {t('automation.ambient.backfillSummary', {
          status: t(backfillStatusKeys[backfill.status]),
          newWatches: backfill.newWatches,
          updatedWatches: backfill.updatedWatches,
        })}
        {backfill.coveredFromMs !== null && backfill.coveredToMs !== null &&
          t('automation.ambient.dateRange', {
            from: formatDate(backfill.coveredFromMs, { preset: 'medium' }),
            to: formatDate(backfill.coveredToMs, { preset: 'medium' }),
          })}
      </p>}
      {enabled && <Button type="button" size="sm" variant="outline" disabled={model.busy || backfill?.status === 'running'}
        onClick={() => void model.run((api) => api.ambientGrant(id, { grantGeneration, action: 'backfill' }))}>{t('automation.ambient.backfill')}</Button>}
      {upgradeAvailable && <div className="space-y-1">
        <p className="text-sm">{upgradeAvailable.scopeHint}</p>
        <Button type="button" size="sm" variant="outline" disabled={model.busy}
          onClick={() => void model.run((api) => api.ambientGrant(id, { grantGeneration, action: 'upgrade' }))}>{t('automation.ambient.upgrade')}</Button>
      </div>}
      {canToggle && grant.canRestrict && <Button type="button" size="sm" variant="outline" disabled={model.busy}
        onClick={() => void model.run((api) => api.ambientGrant(id, { grantGeneration, action: 'restrict' }))}>{t('automation.ambient.restrictStarred')}</Button>}
      {canToggle && <Button type="button" size="sm" variant="outline" disabled={model.busy}
        onClick={() => void model.run((api) => api.ambientGrant(id, { grantGeneration, action: 'revoke' }))}>{t('automation.ambient.revoke')}</Button>}
    </li>
  )
}

export function AmbientAutomation({ connection, revision }: { connection: ScopedConnection; revision: number }) {
  const { t } = useI18n()
  const model = useAmbient(connection, revision)
  const { data, error, conflict, busy } = model
  return (
    <>
      <section className="settings-group space-y-3 p-4" aria-labelledby="ambient-sources">
        <h3 id="ambient-sources" className="font-semibold">{t('automation.ambient.sourcesTitle')}</h3>
        {data && <p className="text-sm text-muted-foreground">{t('automation.ambient.activeHours', { hours: data.activeHours })}</p>}
        {(error || conflict) && <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-destructive">{conflict ? t('automation.ambient.conflict') : t('automation.ambient.loadFailed')}</p>
          <Button type="button" size="sm" variant="outline" onClick={model.retry}>{t('common.refresh')}</Button>
        </div>}
        {!data && !error && <p role="status" className="text-sm text-muted-foreground">{t('automation.ambient.loading')}</p>}
        {data?.grants.length === 0 && <p className="text-sm text-muted-foreground">{t('automation.ambient.empty')}</p>}
        {Boolean(data?.grants.length) && <ul aria-label={t('automation.ambient.grantsAria')} className="space-y-2">
          {data?.grants.map((grant) => <GrantEntry key={grant.id} grant={grant} model={model} />)}
        </ul>}
      </section>
      <section className="settings-group space-y-3 p-4" aria-labelledby="ambient-watches">
        <h3 id="ambient-watches" className="font-semibold">{t('automation.ambient.radarTitle')}</h3>
        {data?.watches.length === 0 && <p className="text-sm text-muted-foreground">{t('automation.ambient.watchesEmpty')}</p>}
        {Boolean(data?.watches.length) && <ul aria-label={t('automation.ambient.watchesAria')} className="space-y-2">
          {data?.watches.map(({ id, title, approvalStatus, resolvedPublicQuery, status }) => (
            <li key={id} className="min-w-0 space-y-2 rounded-md border p-3">
              <h4 className="break-words font-medium">{title}</h4>
              <p className="text-sm text-muted-foreground">{approvalStatus === 'pending_approval' ? t('automation.ambient.watch.pendingApproval')
                : status === 'notified' ? t('automation.ambient.watch.notified') : t('automation.ambient.watch.watching')}</p>
              {approvalStatus === 'pending_approval' && <div className="space-y-2">
                <p className="text-sm">{t('automation.ambient.watch.approvalHint')}</p>
                <code className="block text-xs [overflow-wrap:anywhere]">{resolvedPublicQuery}</code>
                <Button type="button" size="sm" disabled={busy}
                  onClick={() => void model.run((api) => api.approveWatch(id, resolvedPublicQuery))}>{t('automation.ambient.watch.approve')}</Button>
              </div>}
              <Button type="button" size="sm" variant="outline" disabled={busy}
                onClick={() => void model.run((api) => api.dismissWatch(id))}>{t('automation.ambient.watch.dismiss')}</Button>
            </li>
          ))}
        </ul>}
      </section>
    </>
  )
}
