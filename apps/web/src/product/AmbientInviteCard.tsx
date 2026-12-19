import { useState } from 'react'
import type { AmbientGrantChange } from '@hachimi/protocol'
import { ChevronLeft, ChevronRight, X } from 'lucide-react'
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
  const [mobileActiveId, setMobileActiveId] = useState<string | null>(null)
  const pending = model.data?.grants.filter(({ lastStatus, connectorKind }) => lastStatus === 'invited' && connectorKind !== 'chat') ?? []
  const rawActiveIndex = mobileActiveId ? pending.findIndex(({ id }) => id === mobileActiveId) : 0
  const activeIndex = rawActiveIndex >= 0 ? rawActiveIndex : 0
  const pendingKeys = new Set(pending.map(({ id, grantGeneration }) => ambientFeedbackKey({ surface: 'invite', targetId: id, grantGeneration })))
  const orphanedNotices = Object.values(model.feedbackByKey).filter((entry) => entry.surface === 'invite' && !pendingKeys.has(entry.key))
  if (!pending.length && !orphanedNotices.length) return null
  if (viewingHistory) {
    if (!pending.length) return null
    return <p className="dot-column px-2 py-1 text-xs text-muted-foreground" role="status">
      {t('automation.ambient.invite.viewingHistory', { count: pending.length })}
    </p>
  }
  const stepMobile = (delta: number) => {
    if (pending.length < 2) return
    const next = pending[(activeIndex + delta + pending.length) % pending.length]
    if (next) setMobileActiveId(next.id)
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
        className={`approval-card settings-group px-4 py-3 text-sm${index !== activeIndex ? ' max-sm:hidden' : ''}`} aria-busy={model.busy}>
        <div className="flex items-start justify-between gap-2">
          <p className="font-semibold">{t('automation.ambient.invite.title', { label })}</p>
          {index === activeIndex && pending.length > 1 && (
            <div className="flex shrink-0 items-center gap-0.5 sm:hidden">
              <Button type="button" variant="ghost" size="icon" className="size-6 rounded-full" aria-label={t('common.previousPage')}
                onClick={() => stepMobile(-1)}>
                <ChevronLeft size={14} aria-hidden="true" />
              </Button>
              <span aria-live="polite" className="rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium tabular-nums text-muted-foreground">
                {activeIndex + 1} / {pending.length}
              </span>
              <Button type="button" variant="ghost" size="icon" className="size-6 rounded-full" aria-label={t('common.nextPage')}
                onClick={() => stepMobile(1)}>
                <ChevronRight size={14} aria-hidden="true" />
              </Button>
            </div>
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
