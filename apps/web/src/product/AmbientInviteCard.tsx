import type { AmbientGrantChange } from '@hachimi/protocol'
import { X } from 'lucide-react'
import { useI18n } from '../framework/i18n/index.ts'
import type { ScopedConnection } from '../framework/storage.ts'
import { ambientFeedbackKey } from '../framework/sync/ambient-store.ts'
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
  const pendingKeys = new Set(pending.map(({ id, grantGeneration }) => ambientFeedbackKey({ surface: 'invite', targetId: id, grantGeneration })))
  const orphanedNotices = Object.values(model.feedbackByKey).filter((entry) => entry.surface === 'invite' && !pendingKeys.has(entry.key))
  if (!pending.length && !orphanedNotices.length) return null
  if (viewingHistory) {
    if (!pending.length) return null
    return <p className="dot-column px-2 py-1 text-xs text-muted-foreground" role="status">
      {t('automation.ambient.invite.viewingHistory', { count: pending.length })}
    </p>
  }
  return <div className="dot-column max-h-[min(34dvh,18rem)] space-y-2 overflow-y-auto px-2 py-1">
    {orphanedNotices.map((entry) => (
      <div key={entry.key} role="alert" className="settings-group flex items-center justify-between gap-2 px-3 py-2 text-xs text-destructive">
        <span className="min-w-0 break-words">
          {entry.label ? `${entry.label} · ${t('automation.ambient.invite.error')}` : t('automation.ambient.invite.error')}
        </span>
        <Button type="button" variant="ghost" size="icon" className="size-6 shrink-0 rounded-full" aria-label={t('common.close')}
          onClick={() => model.dismissFeedback(entry.key)}>
          <X size={14} aria-hidden="true" />
        </Button>
      </div>
    ))}
    {pending.map(({ id, label, scopeHint, grantGeneration, canRestrict }, index) => {
      const scope = { surface: 'invite' as const, targetId: id, grantGeneration, label }
      const entryKey = ambientFeedbackKey(scope)
      const change = (action: AmbientGrantChange['action']) =>
        void model.run((api) => api.ambientGrant(id, { grantGeneration, action }), scope)
      const cardFailed = Boolean(model.feedbackByKey[entryKey])
      return <section key={id} aria-label={t('automation.ambient.invite.cardAria', { label })}
        className={`approval-card settings-group px-4 py-3 text-sm${index > 0 ? ' max-sm:hidden' : ''}`} aria-busy={model.busy}>
        <div className="flex items-start justify-between gap-2">
          <p className="font-semibold">{t('automation.ambient.invite.title', { label })}</p>
          {index === 0 && pending.length > 1 && (
            <span className="shrink-0 rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground sm:hidden">
              1 / {pending.length}
            </span>
          )}
        </div>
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
