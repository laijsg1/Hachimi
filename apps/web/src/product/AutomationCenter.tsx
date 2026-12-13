import type { RoutineRun } from '@hachimi/protocol'
import type { ReactNode } from 'react'
import { useI18n } from '../framework/i18n/index.ts'
import type { FormatDateTimeOptions, MessageKey } from '../framework/i18n/index.ts'
import type { ScopedConnection } from '../framework/storage.ts'
import { AutomationActions } from './AutomationActions.tsx'
import { loadReminders, loadRoutines, useAutomationResource } from '../framework/sync/use-automation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { PixelEmpty } from './pixel-art/PixelArt.tsx'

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

const oneShotIsoPattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?$/iu

function timeZoneOffsetMs(instant: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en', { timeZone, timeZoneName: 'longOffset' }).formatToParts(instant)
  const value = parts.find(({ type }) => type === 'timeZoneName')?.value ?? ''
  const match = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/u.exec(value)
  if (!match) return 0
  const [, sign, hours, minutes, seconds] = match
  return (sign === '-' ? -1 : 1) * (Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds ?? 0)) * 1000
}

function parseOneShotAtMs(expression: string, timeZone: string): number | null {
  const trimmed = expression.trim()
  if (!/^at:/iu.test(trimmed)) return null
  const raw = trimmed.slice(3).trim()
  const match = oneShotIsoPattern.exec(raw)
  if (!match) return null
  const [, y, m, d, hh, mm, ss = '0', msRaw = '', zone] = match
  const wall = Date.UTC(Number(y), Number(m) - 1, Number(d), Number(hh), Number(mm), Number(ss), Number(msRaw.padEnd(3, '0')))
  if (zone) {
    if (zone.toUpperCase() === 'Z') return wall
    const sign = zone.startsWith('-') ? -1 : 1
    return wall - sign * (Number(zone.slice(1, 3)) * 3600 + Number(zone.slice(4, 6)) * 60) * 1000
  }
  try {
    const dayMs = 86_400_000
    const earlier = timeZoneOffsetMs(wall - 2 * dayMs, timeZone)
    const later = timeZoneOffsetMs(wall + 2 * dayMs, timeZone)
    const first = wall - Math.max(earlier, later)
    if (first + timeZoneOffsetMs(first, timeZone) === wall) return first
    const last = wall - Math.min(earlier, later)
    if (last + timeZoneOffsetMs(last, timeZone) === wall) return last
  } catch {
    // fallback below
  }
  const fallback = Date.parse(raw)
  return Number.isFinite(fallback) ? fallback : null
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
        {reminders.data?.map(({ id, message, expression, timeZone, enabled, nextRunAtMs }) => {
          const oneShotAtMs = parseOneShotAtMs(expression, timeZone)
          const completed = !enabled && nextRunAtMs === null && oneShotAtMs !== null && oneShotAtMs <= Date.now()
          const status = enabled
            ? t('automation.status.enabled')
            : completed
              ? t('automation.status.completed')
              : t('automation.status.paused')
          const schedule = oneShotAtMs !== null ? automationTime(oneShotAtMs, timeZone, formatDateTime) : expression
          return (
            <Entry key={'reminder:' + id} type={t('automation.type.reminder')} title={message} status={status}>
              <p>{schedule} · {timeZone}</p>
              {oneShotAtMs === null && nextRunAtMs !== null && <p>{t('automation.nextReminder', { time: automationTime(nextRunAtMs, timeZone, formatDateTime) })}</p>}
              <AutomationActions connection={connection} kind="reminders" id={id} enabled={enabled} canToggle={!completed} refresh={reminders.retry} />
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
