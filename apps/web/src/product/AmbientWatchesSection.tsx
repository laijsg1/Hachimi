import type { AmbientSourceGrant, WatchItem } from '@hachimi/protocol'
import { useI18n } from '../framework/i18n/index.ts'
import type { ScopedConnection } from '../framework/storage.ts'
import { useAmbient } from '../framework/sync/use-ambient.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

function isUrlQuery(value: string): boolean {
  return /^https?:\/\//i.test(value.trim())
}

function visiblePublicQueryOf(watch: WatchItem): string {
  if (watch.approvalStatus !== 'approved') return ''
  const searchQuery = watch.publicSearchQuery?.trim()
  if (searchQuery) return searchQuery
  const resolved = watch.resolvedPublicQuery.trim()
  return resolved && !isUrlQuery(resolved) ? resolved : ''
}

function sourceLabelOf(watch: WatchItem, grantsById: ReadonlyMap<string, AmbientSourceGrant>, chatLabel: string): string | null {
  const grant = grantsById.get(watch.sourceGrantId)
  if (grant) return grant.connectorKind === 'chat' ? chatLabel : grant.label
  return watch.origin === 'chat_fast' || watch.origin === 'chat_dream' ? chatLabel : null
}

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
  const chatGrant = data?.grants.find((grant) => grant.connectorKind === 'chat')
  const grantsById = new Map(data?.grants.map((grant) => [grant.id, grant]))
  const chatSourceLabel = t('memory.expectedFocus.source.chat')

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
      {chatGrant && (
        <div className="min-w-0 rounded-xl border border-border bg-secondary/40 p-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h4 className="text-sm font-medium text-foreground">
                  {t('memory.expectedFocus.chatDiscovery.title')}
                </h4>
                <span className="apps-badge">
                  {t(chatGrant.enabled ? 'memory.expectedFocus.chatDiscovery.enabled' : 'memory.expectedFocus.chatDiscovery.paused')}
                </span>
              </div>
              <p className="break-words text-xs text-muted-foreground">
                {chatGrant.scopeHint || t('memory.expectedFocus.chatDiscovery.description')}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={chatGrant.enabled}
              aria-label={t('memory.expectedFocus.chatDiscovery.switchAria')}
              disabled={busy}
              aria-busy={busy || undefined}
              className="mt-0.5 inline-flex shrink-0 cursor-pointer items-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50"
              onClick={() => void model.run(
                (api) => api.ambientGrant(chatGrant.id, {
                  action: chatGrant.enabled ? 'pause' : 'enable',
                  grantGeneration: chatGrant.grantGeneration,
                }),
                { surface: 'watches', targetId: chatGrant.id },
              )}
            >
              <span className="settings-switch" aria-hidden="true"><span /></span>
            </button>
          </div>
        </div>
      )}
      {data?.watches.length === 0 && <p className="text-sm text-muted-foreground">{t('memory.expectedFocus.empty')}</p>}
      {Boolean(data?.watches.length) && <ul aria-label={t('memory.expectedFocus.listAria')} className="space-y-2">
        {data?.watches.map((watch) => {
          const { id, title, approvalStatus, resolvedPublicQuery, status } = watch
          const sourceLabel = sourceLabelOf(watch, grantsById, chatSourceLabel)
          const visibleQuery = visiblePublicQueryOf(watch)
          return (
            <li key={id} className="min-w-0 space-y-2 rounded-xl border border-border p-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <h4 className="min-w-0 flex-1 break-words font-medium">{title}</h4>
                {sourceLabel && (
                  <span className="apps-badge max-w-full break-words">{sourceLabel}</span>
                )}
              </div>
              <p className="text-sm text-muted-foreground">{approvalStatus === 'pending_approval' ? t('automation.ambient.watch.pendingApproval')
                : status === 'notified' ? t('automation.ambient.watch.notified') : t('automation.ambient.watch.watching')}</p>
              {visibleQuery && (
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-muted-foreground">
                  <span>{t('memory.expectedFocus.publicQuery')}</span>
                  <code className="rounded bg-secondary/70 px-1.5 py-0.5 text-[11px] text-foreground [overflow-wrap:anywhere]">
                    {visibleQuery}
                  </code>
                </div>
              )}
              {approvalStatus === 'pending_approval' && <div className="space-y-2">
                <p className="text-sm">{t('automation.ambient.watch.approvalHint')}</p>
                <code className="block text-xs [overflow-wrap:anywhere]">{resolvedPublicQuery}</code>
                <Button type="button" size="sm" disabled={busy} aria-busy={busy || undefined}
                  onClick={() => void model.run((api) => api.approveWatch(id, resolvedPublicQuery), { surface: 'watches', targetId: id })}>{t('automation.ambient.watch.approve')}</Button>
              </div>}
              <Button type="button" size="sm" variant="outline" disabled={busy} aria-busy={busy || undefined}
                onClick={() => void model.run((api) => api.dismissWatch(id), { surface: 'watches', targetId: id })}>{t('automation.ambient.watch.dismiss')}</Button>
            </li>
          )
        })}
      </ul>}
    </section>
  )
}
