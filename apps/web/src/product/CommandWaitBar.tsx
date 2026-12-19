import { Clock3 } from 'lucide-react'
import { translateWaitMessage, useI18n } from '../framework/i18n/index.ts'
import type { ScopedConnection } from '../framework/storage.ts'
import { useCommandWaits, useRemainingSeconds } from '../framework/sync/use-command-waits.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

function Countdown({ until }: { until: number }) {
  const seconds = useRemainingSeconds(until)
  return <span className="tabular-nums">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</span>
}

export function CommandWaitBar({ connection, sessionId, primary, revision, active }: {
  connection: ScopedConnection; sessionId: string; primary: boolean; revision?: string; active: number
}) {
  const { locale, t } = useI18n()
  const { waits, act, busy, failed } = useCommandWaits(connection, revision, active)
  const visible = waits.filter(wait => primary || wait.sessionId === sessionId)
  if (!visible.length) return null
  return <div className="dot-column max-h-[min(30dvh,16rem)] shrink-0 space-y-2 overflow-y-auto px-2 py-1">
    {visible.map(wait => (
      <section key={wait.id} className="settings-group flex flex-wrap items-center gap-2 px-3 py-2 text-sm" aria-busy={busy}>
        <div className="min-w-36 flex-1">
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Clock3 size={14} aria-hidden="true" />
            {wait.kind === 'human' ? t('chat.wait.human') : t('chat.wait.process')}
            <Countdown until={wait.expiresAtMs} />
          </div>
          <p className="mt-1 break-words">{translateWaitMessage(wait.message, locale)}</p>
        </div>
        {wait.sessionId !== sessionId
          ? <Button type="button" size="sm" variant="secondary" onClick={() => conversationActions.openThread(wait.sessionId)}>
            {t('chat.card.openThread')}</Button>
          : <div className="flex items-center gap-1">
            <Button type="button" size="sm" variant="ghost" disabled={busy}
              onClick={() => void act(wait, 'cancel')}>{t('chat.wait.cancel')}</Button>
            <Button type="button" size="sm" variant="secondary" disabled={busy}
              onClick={() => void act(wait, 'check')}>{wait.kind === 'human' ? t('chat.wait.continue') : t('chat.wait.check')}</Button>
          </div>}
      </section>
    ))}
    {failed && <p className="text-xs text-destructive" role="alert">{t('chat.wait.error')}</p>}
  </div>
}
