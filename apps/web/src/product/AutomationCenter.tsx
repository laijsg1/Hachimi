import { useState } from 'react'
import type { HeartbeatStatusResponse, RoutineRun } from '@hachimi/protocol'
import type { ReactNode } from 'react'
import { useI18n } from '../framework/i18n/index.ts'
import type { FormatDateTimeOptions, MessageKey } from '../framework/i18n/index.ts'
import type { ScopedConnection } from '../framework/storage.ts'
import { createGatewayApi } from '../framework/sync/gateway-api.ts'
import { AutomationActions } from './AutomationActions.tsx'
import { AmbientAutomation } from './AmbientAutomation.tsx'
import { loadHeartbeat, loadReminders, loadRoutines, useAutomationResource } from '../framework/sync/use-automation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { PixelArt } from './pixel-art/PixelArt.tsx'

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
const heartbeatStatusKeys: Record<HeartbeatStatusResponse['status'], MessageKey> = {
  disabled_by_ops: 'automation.heartbeat.status.disabled_by_ops',
  off_by_user: 'automation.heartbeat.status.off_by_user',
  circuit_broken: 'automation.heartbeat.status.circuit_broken',
  active: 'automation.heartbeat.status.active',
}
const checkKeys: Record<NonNullable<HeartbeatStatusResponse['lastCheck']>, MessageKey> = {
  quiet_hours: 'automation.heartbeat.check.quiet_hours',
  no_tasks: 'automation.heartbeat.check.no_tasks',
  no_session: 'automation.heartbeat.check.no_session',
  daily_limit: 'automation.heartbeat.check.daily_limit',
  running: 'automation.heartbeat.check.running',
  silent: 'automation.heartbeat.check.silent',
  notified: 'automation.heartbeat.check.notified',
  error: 'automation.heartbeat.check.error',
  paused: 'automation.heartbeat.check.paused',
}

function automationTime(
  instant: number,
  timeZone: string,
  formatDateTime: (value: Date | number, options?: FormatDateTimeOptions) => string,
) {
  try { return formatDateTime(instant, { timeZone, preset: 'medium-medium' }) }
  catch { return new Date(instant).toISOString() }
}

function hours(minute: number) {
  return [Math.floor(minute / 60), minute % 60].map((value) => String(value).padStart(2, '0')).join(':')
}

function Entry({ type, title, status, icon, children }: {
  type: string; title: string; status: string; icon?: ReactNode; children: ReactNode
}) {
  return (
    <li className="space-y-2 rounded-2xl border border-border p-4">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        {icon}
        <span className="rounded-full bg-primary/10 px-2.5 py-1 font-medium text-primary">{type}</span>
        <span className="rounded-full bg-secondary px-2.5 py-1 text-secondary-foreground">{status}</span>
      </div>
      <h3 className="font-medium wrap-anywhere">{title}</h3>
      <div className="space-y-1 text-sm wrap-anywhere text-muted-foreground">{children}</div>
    </li>
  )
}

function HeartbeatEntry({ state, connection, refresh }: {
  state: HeartbeatStatusResponse
  connection: ScopedConnection
  refresh: () => void
}) {
  const { t, formatDateTime } = useI18n()
  const [busy, setBusy] = useState(false)
  const [toggleError, setToggleError] = useState(false)
  const { startMinute, endMinute, timeZone } = state.activeHours
  const activeHours = startMinute === endMinute ? t('automation.heartbeat.allDay') : hours(startMinute) + '–' + hours(endMinute)
  const interval = state.intervalMs % 60_000 === 0
    ? t('automation.heartbeat.intervalMinutes', { count: state.intervalMs / 60_000 })
    : t('automation.heartbeat.intervalSeconds', { count: state.intervalMs / 1000 })
  const toggleable = state.status === 'active' || state.status === 'off_by_user' || state.status === 'circuit_broken'

  async function toggle(userEnabled: boolean) {
    if (busy) return
    setBusy(true)
    setToggleError(false)
    const { serverUrl, bearerToken, signal, onUnauthorized } = connection
    const api = createGatewayApi(serverUrl, bearerToken, signal ?? new AbortController().signal, onUnauthorized).automation
    try {
      await api.setHeartbeatEnabled(userEnabled)
      refresh()
    } catch {
      setToggleError(true)
    } finally {
      setBusy(false)
    }
  }

  const resting = state.status !== 'active' || (state.lastCheck !== 'running'
    && (!state.activeTasksSummary.length || state.lastCheck === 'quiet_hours'))
  return (
    <Entry icon={<PixelArt name={resting ? 'sleep' : 'focus'} scale={2} />} type={t('automation.type.heartbeat')} title={t('automation.heartbeat.title')} status={t(heartbeatStatusKeys[state.status])}>
      <p>{t('automation.heartbeat.schedule', { interval, activeHours, timeZone })}</p>
      <p>{t('automation.heartbeat.quota', { callsToday: state.callsToday, dailyLimit: state.dailyLimit, errors: state.errors, errorLimit: state.errorLimit })}</p>
      <p>{t('automation.heartbeat.lastCheck', { value: state.lastCheckAtMs === null ? t('automation.heartbeat.neverChecked') : automationTime(state.lastCheckAtMs, timeZone, formatDateTime) })}
        {state.lastCheck && ' · ' + t(checkKeys[state.lastCheck])}</p>
      {state.status === 'circuit_broken' && state.pauseReason && <p className="text-destructive">{state.pauseReason}</p>}
      {state.activeTasksSummary.length ?
        <ul aria-label={t('automation.heartbeat.tasksAria')} className="list-disc pl-5">{state.activeTasksSummary.map((title, index) => <li key={index}>{title}</li>)}</ul> :
        <p>{t('automation.heartbeat.noTasks')}</p>}
      {toggleable && <label className="flex items-center justify-between pt-1 text-sm text-foreground">
        <span>{state.status === 'circuit_broken' ? t('automation.heartbeat.resume') : t('automation.heartbeat.enable')}</span>
        <input type="checkbox" role="switch" className="grant-switch" aria-label={t('automation.heartbeat.enable')}
          checked={state.status === 'active'} disabled={busy} onChange={(event) => void toggle(event.currentTarget.checked)} />
      </label>}
      {toggleError && <p role="alert" className="text-destructive">{t('automation.heartbeat.toggleFailed')}</p>}
    </Entry>
  )
}

type AutomationProps = {
  connection: ScopedConnection
  remindersRevision: number
  routinesRevision: number
  heartbeatRevision: number
  ambientRevision: number
}

function AutomationList({ connection, remindersRevision, routinesRevision, heartbeatRevision }: AutomationProps) {
  const { t, formatDateTime } = useI18n()
  const reminders = useAutomationResource(connection, remindersRevision, loadReminders)
  const routines = useAutomationResource(connection, routinesRevision, loadRoutines)
  const heartbeat = useAutomationResource(connection, heartbeatRevision, loadHeartbeat)
  const resources = [reminders, routines, heartbeat]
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
        <p className="text-sm text-muted-foreground">{t('automation.empty')}</p>}
      <ul aria-label={t('automation.listAria')} className="space-y-3">
        {reminders.data?.map(({ id, message, expression, timeZone, enabled, nextRunAtMs }) => (
          <Entry key={'reminder:' + id} type={t('automation.type.reminder')} title={message} status={enabled ? t('automation.status.enabled') : t('automation.status.paused')}>
            <p>{expression} · {timeZone}</p>
            {nextRunAtMs !== null && <p>{t('automation.nextReminder', { time: automationTime(nextRunAtMs, timeZone, formatDateTime) })}</p>}
            <AutomationActions connection={connection} kind="reminders" id={id} enabled={enabled} refresh={reminders.retry} />
          </Entry>
        ))}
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
        {heartbeat.data && <HeartbeatEntry state={heartbeat.data} connection={connection} refresh={heartbeat.retry} />}
      </ul>
    </>
  )
}

export function AutomationCenter({ connected, ...props }: AutomationProps & { connected: boolean }) {
  const { t } = useI18n()
  return (
    <div className="space-y-4">
      <p className="settings-group p-4 text-sm">{t('automation.hint')}</p>
      {connected ? <><AutomationList {...props} /><AmbientAutomation connection={props.connection} revision={props.ambientRevision} /></> : <p className="text-sm text-muted-foreground">{t('automation.connectRequired')}</p>}
    </div>
  )
}
