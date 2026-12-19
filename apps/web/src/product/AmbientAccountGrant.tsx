import type { AmbientSourceGrant } from '@hachimi/protocol'
import { useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import type { useAmbient } from '../framework/sync/use-ambient.ts'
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

export type AmbientModel = ReturnType<typeof useAmbient>

export function AmbientAccountGrant({ model, grant }: { model: AmbientModel; grant: AmbientSourceGrant }) {
  const { t, formatDate } = useI18n()
  if (grant.connectorKind === 'chat') return null
  const { label, id, grantGeneration, enabled, lastStatus, intervalMs, scopeHint } = grant
  const { backfill, upgradeAvailable } = grant
  const once = lastStatus === 'invited' || lastStatus === 'revoked'
  const canToggle = enabled || lastStatus === 'paused'

  return (
    <div className="w-full min-w-0 space-y-2 border-t border-border pt-2.5" role="group" aria-label={t('automation.ambient.sourcesTitle')}>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-medium text-foreground">{t('automation.ambient.sourcesTitle')}</p>
          <p className="break-words text-xs text-muted-foreground">
            {t('automation.ambient.grantMeta', { status: t(statusKeys[lastStatus]), minutes: intervalMs / 60000 })}
          </p>
        </div>
        {canToggle && <input type="checkbox" role="switch" className="grant-switch shrink-0" aria-label={t('automation.ambient.switchAria', { label })}
          checked={enabled} disabled={model.busy} onChange={() => void model.run((api) =>
            api.ambientGrant(id, { grantGeneration, action: enabled ? 'pause' : 'enable' }), { surface: 'apps', targetId: id })} />}
      </div>
      {model.data?.activeHours && (
        <p className="break-words text-xs text-muted-foreground">{t('automation.ambient.activeHours', { hours: model.data.activeHours })}</p>
      )}
      <p className="break-words text-xs text-muted-foreground">{scopeHint}</p>
      {backfill && <p role="status" className="text-xs text-muted-foreground">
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
      {upgradeAvailable && <div className="space-y-1.5">
        <p className="break-words text-xs text-muted-foreground">{upgradeAvailable.scopeHint}</p>
        <Button type="button" size="sm" variant="outline" disabled={model.busy}
          onClick={() => void model.run((api) => api.ambientGrant(id, { grantGeneration, action: 'upgrade' }), { surface: 'apps', targetId: id })}>{t('automation.ambient.upgrade')}</Button>
      </div>}
      {(once || enabled || canToggle) && <div className="apps-actions">
        {once && <Button type="button" size="sm" disabled={model.busy}
          onClick={() => void model.run((api) => api.ambientGrant(id, { grantGeneration, action: 'approve_with_backfill' }), { surface: 'apps', targetId: id })}>{t('automation.ambient.approveWithBackfill')}</Button>}
        {enabled && <Button type="button" size="sm" variant="outline" disabled={model.busy || backfill?.status === 'running'}
          onClick={() => void model.run((api) => api.ambientGrant(id, { grantGeneration, action: 'backfill' }), { surface: 'apps', targetId: id })}>{t('automation.ambient.backfill')}</Button>}
        {canToggle && grant.canRestrict && <Button type="button" size="sm" variant="outline" disabled={model.busy}
          onClick={() => void model.run((api) => api.ambientGrant(id, { grantGeneration, action: 'restrict' }), { surface: 'apps', targetId: id })}>{t('automation.ambient.restrictStarred')}</Button>}
        {canToggle && <Button type="button" size="sm" variant="outline" disabled={model.busy}
          onClick={() => void model.run((api) => api.ambientGrant(id, { grantGeneration, action: 'revoke' }), { surface: 'apps', targetId: id })}>{t('automation.ambient.revoke')}</Button>}
      </div>}
    </div>
  )
}
