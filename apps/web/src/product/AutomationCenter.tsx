import type { ReminderStatus, RoutineRun } from '@hachimi/protocol'
import type { ReactNode } from 'react'
import { useI18n } from '../framework/i18n/index.ts'
import type { FormatDateTimeOptions, MessageKey } from '../framework/i18n/index.ts'
import type { ScopedConnection } from '../framework/storage.ts'
import { AutomationActions } from './AutomationActions.tsx'
import { loadReminders, loadRoutines, useAutomationResource } from '../framework/sync/use-automation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { PixelEmpty } from './pixel-art/PixelArt.tsx'

const reminderStatusKeys: Record<ReminderStatus, MessageKey> = {
  enabled: 'automation.status.enabled',
  paused: 'automation.status.paused',
  completed: 'automation.status.completed',
  expired: 'automation.status.expired',
}

const runStatusKeys: Record<RoutineRun['status'], MessageKey> = {
  queued: 'automation.runStatus.queued',
  running: 'automation.runStatus.running',
  completed: 'automation.runStatus.completed',
  skipped: 'automation.runStatus.skipped',
  cancelled: 'automation.runStatus.cancelled',
  interrupted: 'automation.runStatus.interrupted',
  interrupted_unknown: 'automation.runStatus.interrupted_unknown',
  failed: 'automation.runStatus.failed',
}

function automationTime(
  instant: number,
  timeZone: string,
  formatDateTime: (value: Date | number, options?: FormatDateTimeOptions) => string,
) {
  try { return formatDateTime(instant, { timeZone, preset: 'medium-medium' }) }
  catch { return new Date(instant).toISOString() }
}

function Entry({ type, title, status, children }: {
  type: string; title: string; status: string; children: ReactNode
}) {
  return (
    <li className="space-y-2 rounded-2xl border border-border p-4">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="rounded-full bg-primary/10 px-2.5 py-1 font-medium text-primary">{type}</span>
        <span className="rounded-full bg-secondary px-2.5 py-1 text-secondary-foreground">{status}</span>
      </div>
      <h3 className="font-medium wrap-anywhere">{title}</h3>
      <div className="space-y-1 text-sm wrap-anywhere text-muted-foreground">{children}</div>
    </li>
  )
}

type AutomationProps = {
  connection: ScopedConnection
  remindersRevision: number
  routinesRevision: number
}

function AutomationList({ connection, remindersRevision, routinesRevision }: AutomationProps) {
  const { t, formatDateTime } = useI18n()
  const reminders = useAutomationResource(connection, remindersRevision, loadReminders)
  const routines = useAutomationResource(connection, routinesRevision, loadRoutines)
  const resources = [reminders, routines]
  const errors = resources.filter(({ error }) => error)

  return (
    <>
      {errors.length > 0 && <div className="flex items-center gap-2">
        <p role="alert" className="text-sm text-destructive">{t('automation.loadFailed')}</p>
        <Button type="button" size="sm" variant="outline" onClick={() => errors.forEach(({ retry }) => retry())}>{t('common.retry')}</Button>
      </div>}
      {resources.some(({ data, error }) => data === null && !error) &&
        <p role="status" className="text-sm text-muted-foreground">{t('automation.loading')}</p>}
      {reminders.data?.length === 0 && routines.data?.length === 0 &&
        <PixelEmpty name="sleep">{t('automation.empty')}</PixelEmpty>}
      <ul aria-label={t('automation.listAria')} className="space-y-3">
        {reminders.data?.map(({ id, message, expression, timeZone, enabled, nextRunAtMs, status, scheduledAtMs, canToggle }) => {
          const effectiveStatus: ReminderStatus = status ?? (enabled ? 'enabled' : 'paused')
          const oneShotAtMs = scheduledAtMs ?? null
          const schedule = oneShotAtMs !== null ? automationTime(oneShotAtMs, timeZone, formatDateTime) : expression
          const toggleable = canToggle ?? (effectiveStatus === 'enabled' || effectiveStatus === 'paused')
          return (
            <Entry key={'reminder:' + id} type={t('automation.type.reminder')} title={message} status={t(reminderStatusKeys[effectiveStatus])}>
              <p>{schedule} · {timeZone}</p>
              {oneShotAtMs === null && nextRunAtMs !== null && <p>{t('automation.nextReminder', { time: automationTime(nextRunAtMs, timeZone, formatDateTime) })}</p>}
              <AutomationActions connection={connection} kind="reminders" id={id} enabled={enabled} canToggle={toggleable} refresh={reminders.retry} />
            </Entry>
          )
        })}
        {routines.data?.map(({ id, name, expression, timeZone, enabled, nextRunAtMs, lastStatus, recentRuns }) => (
          <Entry key={'routine:' + id} type={t('automation.type.routine')} title={name} status={enabled ? t('automation.status.enabled') : t('automation.status.paused')}>
            <p>{expression} · {timeZone}</p>
            {nextRunAtMs !== null && <p>{t('automation.nextRun', { time: automationTime(nextRunAtMs, timeZone, formatDateTime) })}</p>}
            {lastStatus && <p>{t('automation.lastStatus', { status: t(runStatusKeys[lastStatus]) })}</p>}
            {recentRuns.length > 0 && <details>
              <summary className="cursor-pointer">{t('automation.recentRuns')}</summary>
              <ul aria-label={t('automation.runsAria')} className="mt-1 space-y-1">
                {recentRuns.map((run) => <li key={run.id}>{run.triggerKind === 'manual' ? t('automation.trigger.manual') : t('automation.trigger.scheduled')} · {
                  automationTime(run.scheduledAtMs ?? run.createdAtMs, timeZone, formatDateTime)
                } · {t(runStatusKeys[run.status])}</li>)}
              </ul>
            </details>}
            <AutomationActions connection={connection} kind="routines" id={id} enabled={enabled} refresh={routines.retry} />
          </Entry>
        ))}
      </ul>
    </>
  )
}

export function AutomationCenter({ connected, ...props }: AutomationProps & { connected: boolean }) {
  const { t } = useI18n()
  return (
    <div className="space-y-4">
      <p className="settings-group p-4 text-sm">{t('automation.hint')}</p>
      {connected ? <AutomationList {...props} /> : <p className="text-sm text-muted-foreground">{t('automation.connectRequired')}</p>}
    </div>
  )
}
