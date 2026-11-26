import { useState } from 'react'
import { Plus } from 'lucide-react'
import type { RoutineRun, RoutinesResponse } from '@hachimi/protocol'
import type { Connection } from '../framework/storage.ts'
import { useRoutines } from '../framework/sync/use-automation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { automationTime, RoutineForm } from './RoutineForm.tsx'

const statuses: Record<RoutineRun['status'], string> = {
  queued: '已排队', running: '执行中', completed: '已完成', skipped: '忙跳过', cancelled: '已取消',
  interrupted: '已中断', interrupted_unknown: '需核对', failed: '失败',
}
type Entry = RoutinesResponse['routines'][number]
type Actions = ReturnType<typeof useRoutines>

function RunLog({ runs, zone }: { runs: RoutineRun[]; zone: string }) {
  return (
    <details className="rounded-xl bg-muted px-3 py-2" open>
      <summary className="cursor-pointer text-sm font-medium">最近运行</summary>
      {runs.length === 0 ? <p className="pt-2 text-sm text-muted-foreground">还没有运行记录</p> : (
        <ul aria-label="运行记录" className="mt-2 divide-y divide-border text-sm">
          {runs.map((run) => (
            <li key={run.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <span className="text-muted-foreground">{run.triggerKind === 'manual' ? '试跑' : '定时'} · {
                automationTime(run.scheduledAtMs ?? run.createdAtMs, zone)
              }</span>
              <span className="font-medium">{statuses[run.status]}</span>
            </li>
          ))}
        </ul>
      )}
    </details>
  )
}

function RoutineCard({ routine, actions, onEdit }: { routine: Entry; actions: Actions; onEdit: () => void }) {
  const [confirming, setConfirming] = useState(false)
  const { id, name, enabled, nextRunAtMs, lastStatus, timeZone, expression, recentRuns } = routine
  return (
    <li className="space-y-3 rounded-2xl border border-border p-4">
      <div className="flex items-start justify-between gap-3">
        <h3 className="min-w-0 break-words font-medium">{name}</h3>
        <span className="shrink-0 rounded-full bg-secondary px-2.5 py-1 text-xs text-secondary-foreground">
          {enabled ? '已启用' : '已暂停'}
        </span>
      </div>
      <dl className="space-y-1 break-words text-sm text-muted-foreground">
        <div><dt className="inline">下次运行 </dt><dd className="inline">{nextRunAtMs === null ? '—' : automationTime(nextRunAtMs, timeZone)}</dd></div>
        <div><dt className="inline">最近状态 </dt><dd className="inline">{lastStatus ? statuses[lastStatus] : '—'}</dd></div>
        <div><dt className="inline">计划 </dt><dd className="inline">{expression} · {timeZone}</dd></div>
      </dl>
      <div className="flex flex-wrap gap-1">
        {confirming ? <>
          <Button type="button" variant="destructive" className="h-11" disabled={actions.pending}
            onClick={async () => { if (await actions.remove(id)) setConfirming(false) }}>确认删除</Button>
          <Button type="button" variant="ghost" className="h-11" onClick={() => setConfirming(false)}>取消</Button>
        </> : <>
          <Button type="button" variant="outline" className="h-11" disabled={actions.pending}
            onClick={() => void actions.runNow(id)}>立即试跑</Button>
          <Button type="button" variant="ghost" className="h-11" disabled={actions.pending} onClick={onEdit}>编辑</Button>
          <Button type="button" variant="ghost" className="h-11" disabled={actions.pending}
            onClick={() => void actions.update(id, { enabled: !enabled })}>{enabled ? '暂停' : '恢复'}</Button>
          <Button type="button" variant="ghost" className="h-11" disabled={actions.pending}
            onClick={() => setConfirming(true)}>删除</Button>
        </>}
      </div>
      <RunLog runs={recentRuns} zone={timeZone} />
    </li>
  )
}

export function RoutinesPanel({ connection, revision }: { connection: Connection; revision: number }) {
  const actions = useRoutines(connection, revision)
  const [editing, setEditing] = useState<string | 'new' | null>(null)
  const routine = actions.data?.find(({ id }) => id === editing)
  return (
    <div className="space-y-4">
      {actions.loadError && <p role="alert" className="text-sm text-destructive">
        {actions.loadError} <Button type="button" variant="outline" onClick={actions.retry}>重试</Button>
      </p>}
      {actions.mutationError && <p role="alert" className="text-sm text-destructive">{actions.mutationError}</p>}
      {!actions.data && !actions.loadError && <p role="status" className="text-sm text-muted-foreground">正在读取例程…</p>}
      {editing === 'new' || routine ? (
        <RoutineForm key={editing} connection={connection} routine={routine} pending={actions.pending}
          onSave={routine ? (input) => actions.update(routine.id, input) : actions.create} onClose={() => setEditing(null)} />
      ) : actions.data && (
        <div className="settings-group settings-row">
          <span className="text-muted-foreground">{actions.data.length ? actions.data.length + ' 个例程' : '还没有自动化例程'}</span>
          <Button type="button" variant="outline" onClick={() => setEditing('new')}>
            <Plus aria-hidden="true" />新建例程
          </Button>
        </div>
      )}
      {Boolean(actions.data?.length) && (
        <ul aria-label="例程列表" className="space-y-3">
          {actions.data?.map((item) => <RoutineCard key={item.id} routine={item} actions={actions} onEdit={() => setEditing(item.id)} />)}
        </ul>
      )}
    </div>
  )
}
