import { useState } from 'react'
import type { HeartbeatStatusResponse, RoutineRun } from '@hachimi/protocol'
import type { ReactNode } from 'react'
import type { ScopedConnection } from '../framework/storage.ts'
import { createGatewayApi } from '../framework/sync/gateway-api.ts'
import { AutomationActions } from './AutomationActions.tsx'
import { AmbientAutomation } from './AmbientAutomation.tsx'
import { loadHeartbeat, loadReminders, loadRoutines, useAutomationResource } from '../framework/sync/use-automation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { PixelArt } from './pixel-art/PixelArt.tsx'

const runStatuses: Record<RoutineRun['status'], string> = {
  queued: '已排队', running: '执行中', completed: '已完成', skipped: '忙跳过', cancelled: '已取消',
  interrupted: '已中断', interrupted_unknown: '需核对', failed: '失败',
}
const heartbeatStatuses: Record<HeartbeatStatusResponse['status'], string> = {
  disabled_by_ops: '运维禁用', off_by_user: '用户关闭', circuit_broken: '熔断暂停', active: '运行中',
}
const checks: Record<NonNullable<HeartbeatStatusResponse['lastCheck']>, string> = {
  quiet_hours: '活动时段外', no_tasks: '没有巡检任务', no_session: '没有会话', daily_limit: '日额度不足',
  running: '检查中', silent: '无需提醒', notified: '已通知', error: '检查失败', paused: '已熔断',
}

function automationTime(instant: number, timeZone: string) {
  try { return new Intl.DateTimeFormat('zh-CN', { timeZone, dateStyle: 'medium', timeStyle: 'medium' }).format(instant) }
  catch { return new Date(instant).toISOString() }
}

function hours(minute: number) {
  return [Math.floor(minute / 60), minute % 60].map((value) => String(value).padStart(2, '0')).join(':')
}

function Entry({ type, title, status, icon, children }: {
  type: '提醒' | '例程' | '巡检'; title: string; status: string; icon?: ReactNode; children: ReactNode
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
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { startMinute, endMinute, timeZone } = state.activeHours
  const activeHours = startMinute === endMinute ? '全天' : hours(startMinute) + '–' + hours(endMinute)
  const interval = state.intervalMs % 60_000 === 0 ? state.intervalMs / 60_000 + ' 分钟' : state.intervalMs / 1000 + ' 秒'
  const toggleable = state.status === 'active' || state.status === 'off_by_user' || state.status === 'circuit_broken'

  async function toggle(userEnabled: boolean) {
    if (busy) return
    setBusy(true)
    setError('')
    const { serverUrl, bearerToken, signal, onUnauthorized } = connection
    const api = createGatewayApi(serverUrl, bearerToken, signal ?? new AbortController().signal, onUnauthorized).automation
    try {
      await api.setHeartbeatEnabled(userEnabled)
      refresh()
    } catch {
      setError('无法更新巡检开关，请重试')
    } finally {
      setBusy(false)
    }
  }

  const resting = state.status !== 'active' || (state.lastCheck !== 'running'
    && (!state.activeTasksSummary.length || state.lastCheck === 'quiet_hours'))
  return (
    <Entry icon={<PixelArt name={resting ? 'sleep' : 'focus'} scale={2} />} type="巡检" title="Heartbeat 巡检" status={heartbeatStatuses[state.status]}>
      <p>每 {interval} · {activeHours} · {timeZone}</p>
      <p>今日调用 {state.callsToday} / {state.dailyLimit} · 连续错误 {state.errors} / {state.errorLimit}</p>
      <p>最近巡检 {state.lastCheckAtMs === null ? '尚未巡检' : automationTime(state.lastCheckAtMs, timeZone)}
        {state.lastCheck && ' · ' + checks[state.lastCheck]}</p>
      {state.status === 'circuit_broken' && state.pauseReason && <p className="text-destructive">{state.pauseReason}</p>}
      {state.activeTasksSummary.length ?
        <ul aria-label="巡检任务" className="list-disc pl-5">{state.activeTasksSummary.map((title, index) => <li key={index}>{title}</li>)}</ul> :
        <p>没有启用的巡检任务</p>}
      {toggleable && <label className="flex items-center justify-between pt-1 text-sm text-foreground">
        <span>{state.status === 'circuit_broken' ? '恢复 Heartbeat 巡检' : '启用 Heartbeat 巡检'}</span>
        <input type="checkbox" role="switch" className="grant-switch" aria-label="启用 Heartbeat 巡检"
          checked={state.status === 'active'} disabled={busy} onChange={(event) => void toggle(event.currentTarget.checked)} />
      </label>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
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
  const reminders = useAutomationResource(connection, remindersRevision, loadReminders)
  const routines = useAutomationResource(connection, routinesRevision, loadRoutines)
  const heartbeat = useAutomationResource(connection, heartbeatRevision, loadHeartbeat)
  const resources = [reminders, routines, heartbeat]
  const errors = resources.filter(({ error }) => error)

  return (
    <>
      {errors.length > 0 && <div className="flex items-center gap-2">
        <p role="alert" className="text-sm text-destructive">无法读取部分自动化状态。</p>
        <Button type="button" size="sm" variant="outline" onClick={() => errors.forEach(({ retry }) => retry())}>重试</Button>
      </div>}
      {resources.some(({ data, error }) => data === null && !error) &&
        <p role="status" className="text-sm text-muted-foreground">正在读取自动化状态…</p>}
      {reminders.data?.length === 0 && routines.data?.length === 0 &&
        <p className="text-sm text-muted-foreground">还没有提醒或例程。</p>}
      <ul aria-label="自动化列表" className="space-y-3">
        {reminders.data?.map(({ id, message, expression, timeZone, enabled, nextRunAtMs }) => (
          <Entry key={'reminder:' + id} type="提醒" title={message} status={enabled ? '已启用' : '已暂停'}>
            <p>{expression} · {timeZone}</p>
            {nextRunAtMs !== null && <p>下次提醒 {automationTime(nextRunAtMs, timeZone)}</p>}
            <AutomationActions connection={connection} kind="reminders" id={id} enabled={enabled} refresh={reminders.retry} />
          </Entry>
        ))}
        {routines.data?.map(({ id, name, expression, timeZone, enabled, nextRunAtMs, lastStatus, recentRuns }) => (
          <Entry key={'routine:' + id} type="例程" title={name} status={enabled ? '已启用' : '已暂停'}>
            <p>{expression} · {timeZone}</p>
            {nextRunAtMs !== null && <p>下次运行 {automationTime(nextRunAtMs, timeZone)}</p>}
            {lastStatus && <p>最近状态 {runStatuses[lastStatus]}</p>}
            {recentRuns.length > 0 && <details>
              <summary className="cursor-pointer">最近运行</summary>
              <ul aria-label="运行记录" className="mt-1 space-y-1">
                {recentRuns.map((run) => <li key={run.id}>{run.triggerKind === 'manual' ? '试跑' : '定时'} · {
                  automationTime(run.scheduledAtMs ?? run.createdAtMs, timeZone)
                } · {runStatuses[run.status]}</li>)}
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
  return (
    <div className="space-y-4">
      <p className="settings-group p-4 text-sm">在对话框中直接告诉 Hachimi，即可新建、修改或取消定时提醒、自动化例程与巡检。</p>
      {connected ? <><AutomationList {...props} /><AmbientAutomation connection={props.connection} revision={props.ambientRevision} /></> : <p className="text-sm text-muted-foreground">连接网关后显示自动化列表。</p>}
    </div>
  )
}
