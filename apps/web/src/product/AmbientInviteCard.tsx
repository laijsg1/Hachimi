import type { AmbientGrantChange } from '@hachimi/protocol'
import { useI18n } from '../framework/i18n/index.ts'
import type { ScopedConnection } from '../framework/storage.ts'
import { useAmbient } from '../framework/sync/use-ambient.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

export function AmbientInviteCard({ connection, revision, connected, viewingHistory }: {
  connection: ScopedConnection
  revision: number
  connected: boolean
  viewingHistory: boolean
}) {
  const { t } = useI18n()
  const model = useAmbient(connection, revision, connected)
  const pending = model.data?.grants.filter(({ lastStatus }) => lastStatus === 'invited') ?? []
  if (!pending.length) return null
  if (viewingHistory) return <p className="dot-column px-2 py-1 text-xs text-muted-foreground" role="status">
    {t('automation.ambient.invite.viewingHistory', { count: pending.length })}
  </p>
  return <div className="dot-column max-h-[min(34dvh,18rem)] space-y-2 overflow-y-auto px-2 py-1">
    {pending.map(({ id, label, scopeHint, grantGeneration, canRestrict }) => {
      const change = (action: AmbientGrantChange['action']) =>
        void model.run((api) => api.ambientGrant(id, { grantGeneration, action }), { surface: 'invite', targetId: id })
      const cardFailed = model.feedback?.surface === 'invite' && model.feedback.targetId === id
      return <section key={id} aria-label={t('automation.ambient.invite.cardAria', { label })} className="approval-card settings-group px-4 py-3 text-sm" aria-busy={model.busy}>
        <p className="font-semibold">{t('automation.ambient.invite.title', { label })}</p>
        <p className="mt-1 break-words text-xs text-muted-foreground">{scopeHint}</p>
        <div className="mt-3 flex flex-wrap gap-1.5">
          <Button type="button" className="h-8 rounded-full" disabled={model.busy}
            onClick={() => change('approve_with_backfill')}>{t('automation.ambient.approveWithBackfill')}</Button>
          {canRestrict && <Button type="button" variant="secondary" className="h-8 rounded-full" disabled={model.busy}
            onClick={() => change('approve_restricted')}>{t('automation.ambient.approveRestricted')}</Button>}
          <Button type="button" variant="ghost" className="h-8 rounded-full" disabled={model.busy}
            onClick={() => change('revoke')}>{t('automation.ambient.invite.skip')}</Button>
        </div>
        {cardFailed && <p role="alert" className="mt-1 text-xs text-destructive">{t('automation.ambient.invite.error')}</p>}
      </section>
    })}
  </div>
}
