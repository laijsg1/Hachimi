import type { HeartbeatStatusResponse } from '@hachimi/protocol'
import type { Connection } from '../framework/storage.ts'
import { useHeartbeat } from '../framework/sync/use-automation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { automationTime } from './RoutineForm.tsx'
import { PixelArt } from './pixel-art/PixelArt.tsx'

const states: Record<HeartbeatStatusResponse['status'], { label: string; detail: string }> = {
  disabled_by_ops: { label: '运维禁用', detail: '此网关的 Heartbeat 由运维禁用。' },
  circuit_broken: { label: '熔断暂停', detail: '巡检已暂停。熔断必须由运维按恢复流程重置，前端开关无法解除。' },
  off_by_user: { label: '用户关闭', detail: '已关闭自动巡检。开启后将在活动时段内检查。' },
  active: { label: '运行中', detail: 'Heartbeat 在活动时段内执行只读巡检。' },
}

const checks: Record<NonNullable<HeartbeatStatusResponse['lastCheck']>, string> = {
  quiet_hours: '活动时段外', no_tasks: '没有巡检任务', no_session: '没有会话', daily_limit: '日额度不足',
  running: '检查中', silent: '无需提醒', notified: '已通知', error: '检查失败', paused: '已熔断',
}

function hours(minute: number) {
  return [Math.floor(minute / 60), minute % 60].map((value) => String(value).padStart(2, '0')).join(':')
}

export function HeartbeatPanel({ connection, revision }: { connection: Connection; revision: number }) {
  const heartbeat = useHeartbeat(connection, revision)
  const state = heartbeat.data
  const copy = state && states[state.status]
  const active = state?.status === 'active'
  const broken = state?.status === 'circuit_broken'

  const idle = !state?.activeTasksSummary.length || ['quiet_hours', 'no_tasks', 'paused'].includes(state.lastCheck ?? '')
  const resting = !active || (state.lastCheck !== 'running' && idle)

  return (
    <div className="space-y-4">
      {heartbeat.loadError && <p role="alert" className="text-sm text-destructive">
        {heartbeat.loadError} <Button type="button" variant="outline" onClick={heartbeat.retry}>重试</Button>
      </p>}
      {heartbeat.mutationError && <p role="alert" className="text-sm text-destructive">{heartbeat.mutationError}</p>}
      {!state && !heartbeat.loadError && <p role="status" className="text-sm text-muted-foreground">正在读取巡检状态…</p>}
      {state && copy && (
        <section aria-label="巡检状态" className="settings-group space-y-4 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-3">
              <PixelArt name={resting ? 'sleep' : 'focus'} scale={2} />
              <span className={'rounded-full px-3 py-1 text-sm font-medium ' + (broken ? 'bg-destructive/10 text-destructive'
                : active ? 'bg-primary/10 text-primary' : 'bg-secondary text-secondary-foreground')}>{copy.label}</span>
            </div>
            <Button type="button" variant="ghost" role="switch" aria-checked={active} className="h-11 gap-2 px-2"
              disabled={heartbeat.pending || state.status === 'disabled_by_ops' || broken}
              onClick={() => void heartbeat.toggle(!state.userEnabled)}>
              启用巡检
              <span aria-hidden="true" className="settings-switch"><span /></span>
            </Button>
          </div>
          <p className="text-sm text-muted-foreground">{copy.detail}</p>
          {state.status === 'circuit_broken' && state.pauseReason && <p className="text-sm text-destructive">{state.pauseReason}</p>}
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
            <div><dt className="text-muted-foreground">今日调用</dt><dd>{state.callsToday} / {state.dailyLimit}</dd></div>
            <div><dt className="text-muted-foreground">连续错误</dt><dd>{state.errors} / {state.errorLimit}</dd></div>
            <div><dt className="text-muted-foreground">活动时段</dt><dd>{state.activeHours.startMinute === state.activeHours.endMinute
              ? '全天' : hours(state.activeHours.startMinute) + '–' + hours(state.activeHours.endMinute)} · {state.activeHours.timeZone}</dd></div>
            <div><dt className="text-muted-foreground">巡检间隔</dt><dd>{state.intervalMs >= 60_000
              ? state.intervalMs / 60_000 + ' 分钟' : state.intervalMs / 1000 + ' 秒'}</dd></div>
            <div className="col-span-2"><dt className="text-muted-foreground">最近巡检</dt>
              <dd>{state.lastCheckAtMs === null ? '尚未巡检' : automationTime(state.lastCheckAtMs, state.activeHours.timeZone)}
                {state.lastCheck && ' · ' + checks[state.lastCheck]}</dd>
            </div>
          </dl>
          <section className="rounded-xl bg-muted p-3 text-sm" aria-label="巡检任务">
            <h3 className="font-medium">巡检任务</h3>
            {state.activeTasksSummary.length ? <ul className="mt-2 list-disc space-y-1 break-words pl-5">
              {state.activeTasksSummary.map((title, index) => <li key={index}>{title}</li>)}
            </ul> : <p className="mt-2 text-muted-foreground">没有启用的巡检任务</p>}
          </section>
        </section>
      )}
    </div>
  )
}
