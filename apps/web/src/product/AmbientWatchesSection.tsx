import { useI18n } from '../framework/i18n/index.ts'
import type { ScopedConnection } from '../framework/storage.ts'
import { useAmbient } from '../framework/sync/use-ambient.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

export function AmbientWatchesSection({ connection, connected, revision }: {
  connection: ScopedConnection
  connected: boolean
  revision: number
}) {
  const { t } = useI18n()
  const model = useAmbient(connection, revision, connected, { clearStaleFeedbackOnMount: 'watches' })
  const { data, error, feedbackByKey, busy } = model
  const watchesFeedbackEntries = Object.values(feedbackByKey).filter((entry) => entry.surface === 'watches' || entry.surface === 'global')
  const watchesHasConflict = watchesFeedbackEntries.some((entry) => entry.kind === 'conflict')

  if (!connected) {
    return <p className="text-sm text-muted-foreground">{t('memory.expectedFocus.connectRequired')}</p>
  }

  return (
    <section className="settings-group w-full min-w-0 space-y-3 p-4" aria-labelledby="ambient-watches">
      <h3 id="ambient-watches" className="font-semibold">{t('memory.expectedFocus.title')}</h3>
      {(error || watchesFeedbackEntries.length > 0) && <div className="flex flex-wrap items-center gap-2">
        <p role="alert" className="text-sm text-destructive">{watchesHasConflict ? t('automation.ambient.conflict') : t('memory.expectedFocus.loadFailed')}</p>
        <Button type="button" size="sm" variant="outline" onClick={() => model.retry('watches')}>{t('common.refresh')}</Button>
      </div>}
      {!data && !error && <p role="status" className="text-sm text-muted-foreground">{t('memory.expectedFocus.loading')}</p>}
      {data?.watches.length === 0 && <p className="text-sm text-muted-foreground">{t('memory.expectedFocus.empty')}</p>}
      {Boolean(data?.watches.length) && <ul aria-label={t('memory.expectedFocus.listAria')} className="space-y-2">
        {data?.watches.map(({ id, title, approvalStatus, resolvedPublicQuery, status }) => (
          <li key={id} className="min-w-0 space-y-2 rounded-xl border border-border p-3">
            <h4 className="break-words font-medium">{title}</h4>
            <p className="text-sm text-muted-foreground">{approvalStatus === 'pending_approval' ? t('automation.ambient.watch.pendingApproval')
              : status === 'notified' ? t('automation.ambient.watch.notified') : t('automation.ambient.watch.watching')}</p>
            {approvalStatus === 'pending_approval' && <div className="space-y-2">
              <p className="text-sm">{t('automation.ambient.watch.approvalHint')}</p>
              <code className="block text-xs [overflow-wrap:anywhere]">{resolvedPublicQuery}</code>
              <Button type="button" size="sm" disabled={busy} aria-busy={busy || undefined}
                onClick={() => void model.run((api) => api.approveWatch(id, resolvedPublicQuery), { surface: 'watches', targetId: id })}>{t('automation.ambient.watch.approve')}</Button>
            </div>}
            <Button type="button" size="sm" variant="outline" disabled={busy} aria-busy={busy || undefined}
              onClick={() => void model.run((api) => api.dismissWatch(id), { surface: 'watches', targetId: id })}>{t('automation.ambient.watch.dismiss')}</Button>
          </li>
        ))}
      </ul>}
    </section>
  )
}
