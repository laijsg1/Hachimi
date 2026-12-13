import { useRef, useState } from 'react'
import { useMountedRef, useScrollIntoView } from '../framework/components/use-scroll-into-view.ts'
import { useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import type { ScopedConnection } from '../framework/storage.ts'
import { createGatewayApi } from '../framework/sync/gateway-api.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

export function AutomationActions({ connection, kind, id, enabled, canToggle = true, refresh }: {
  connection: ScopedConnection
  kind: 'reminders' | 'routines'
  id: string
  enabled: boolean
  canToggle?: boolean
  refresh: () => void
}) {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [feedback, setFeedback] = useState<{ key: MessageKey; error?: boolean; action?: 'toggle' | 'run' | 'delete' }>()
  const runKey = useRef<string | undefined>(undefined)
  const busyRef = useRef(false)
  const mountedRef = useMountedRef()
  const confirmRef = useScrollIntoView<HTMLDivElement>(confirming)

  async function update(action: 'toggle' | 'run' | 'delete') {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setFeedback(undefined)
    if (action !== 'delete') setConfirming(false)
    const { serverUrl, bearerToken, signal, onUnauthorized } = connection
    const api = createGatewayApi(serverUrl, bearerToken, signal ?? new AbortController().signal, onUnauthorized).automation
    try {
      if (action === 'toggle') await api.setEnabled(kind, id, !enabled)
      if (action === 'delete') {
        await api.remove(kind, id)
        if (mountedRef.current) setConfirming(false)
      }
      if (action === 'run') {
        runKey.current ??= crypto.randomUUID()
        await api.runNow(kind, id, runKey.current)
        runKey.current = undefined
        if (mountedRef.current) {
          setFeedback({ key: kind === 'reminders' ? 'automation.action.reminderSent' : 'automation.action.runSubmitted', action })
        }
      }
      refresh()
    } catch {
      if (mountedRef.current) setFeedback({ key: 'automation.action.failed', error: true, action })
      if (action === 'toggle') refresh()
    } finally {
      busyRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }

  const visibleFeedback = feedback && !(feedback.action === 'toggle' && !canToggle) ? feedback : undefined

  return <div className="flex flex-wrap items-center gap-2">
    {canToggle && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void update('toggle')}>
      {enabled ? t('automation.action.pause') : t('automation.action.resume')}
    </Button>}
    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void update('run')}>{t('automation.action.runNow')}</Button>
    <Button type="button" size="sm" variant="ghost" className="text-destructive" disabled={busy} aria-expanded={confirming}
      onClick={() => { setConfirming((value) => !value); setFeedback(undefined) }}>{t('common.delete')}</Button>
    {confirming && <div ref={confirmRef} className="flex basis-full flex-wrap items-center gap-2 pt-1">
      <p className="w-full text-xs text-muted-foreground">
        {t(kind === 'reminders' ? 'automation.action.confirmDeleteReminderHint' : 'automation.action.confirmDeleteRoutineHint')}
      </p>
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>{t('common.cancel')}</Button>
      <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => void update('delete')}>{t('automation.action.confirmDelete')}</Button>
    </div>}
    {visibleFeedback && <p role={visibleFeedback.error ? 'alert' : 'status'} className={visibleFeedback.error ? 'basis-full text-xs text-destructive' : 'basis-full text-xs text-muted-foreground'}>{t(visibleFeedback.key)}</p>}
  </div>
}
