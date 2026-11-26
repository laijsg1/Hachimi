import { useState } from 'react'
import { Bell, Plus } from 'lucide-react'
import type { Connection } from '../framework/storage.ts'
import { useReminders } from '../framework/sync/use-reminders.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

const field = 'dot-field w-full'

export function RemindersDrawer({ connection, sessionId }: {
  connection: Connection
  sessionId: string | null
}) {
  const reminders = useReminders(connection)
  const [creating, setCreating] = useState(false)
  const [removing, setRemoving] = useState<string | null>(null)

  return (
    <div className="space-y-5">
      {reminders.error && <p role="alert" className="text-sm text-destructive">{reminders.error}</p>}
      {!reminders.jobs && (reminders.error
        ? <Button type="button" variant="outline" onClick={reminders.retry}>重试</Button>
        : <p role="status" className="text-sm text-muted-foreground">正在读取提醒…</p>)}
      {!!reminders.jobs?.length && (
        <ul aria-label="提醒列表" className="settings-group divide-y divide-border px-4">
          {reminders.jobs.map((job) => (
            <li key={job.id} className="space-y-2 py-3">
              <div className="flex items-start gap-2">
                <Bell className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <p className="min-w-0 text-sm font-medium break-words">{job.message}</p>
              </div>
              <p className="text-xs text-muted-foreground">
                {job.expression} · {job.timeZone} · {job.enabled ? '已启用' : '已暂停'}
              </p>
              <div className="flex flex-wrap gap-1">
                {removing === job.id ? (
                  <>
                    <Button type="button" variant="destructive" className="h-11" disabled={reminders.pending}
                      onClick={async () => { if (await reminders.remove(job.id)) setRemoving(null) }}>确认删除</Button>
                    <Button type="button" variant="ghost" className="h-11" onClick={() => setRemoving(null)}>取消</Button>
                  </>
                ) : (
                  <>
                    <Button type="button" variant="ghost" className="h-11" disabled={reminders.pending}
                      onClick={() => void reminders.toggle(job)}>{job.enabled ? '暂停' : '启用'}</Button>
                    <Button type="button" variant="ghost" className="h-11" disabled={reminders.pending}
                      onClick={() => setRemoving(job.id)}>删除</Button>
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      {reminders.jobs && !creating && (
        <div className="settings-group settings-row">
          <span className="text-muted-foreground">{reminders.jobs.length ? reminders.jobs.length + ' 个定时提醒' : '还没有定时提醒'}</span>
          <Button type="button" variant="outline" disabled={!sessionId} onClick={() => setCreating(true)}>
            <Plus className="size-4" aria-hidden="true" />新建提醒
          </Button>
        </div>
      )}
      {reminders.jobs && !sessionId && <p className="text-sm text-muted-foreground">连接网关后可创建定时提醒。</p>}
      {creating && sessionId && (
        <form className="space-y-3 rounded-2xl border border-border p-4" aria-label="新建提醒"
          onSubmit={async (event) => {
            event.preventDefault()
            const data = new FormData(event.currentTarget)
            const saved = await reminders.create({
              sessionId, message: String(data.get('message')),
              expression: String(data.get('expression')), timeZone: String(data.get('timeZone')),
            })
            if (saved) setCreating(false)
          }}>
          <label className="block space-y-1.5 text-sm">
            <span>提醒内容</span>
            <input name="message" className={field} required maxLength={1000} />
          </label>
          <label className="block space-y-1.5 text-sm">
            <span>Cron 表达式</span>
            <input name="expression" className={field} defaultValue="0 9 * * *" required maxLength={120} />
            <span className="block text-xs text-muted-foreground">0 9 * * * 表示每天 09:00</span>
          </label>
          <label className="block space-y-1.5 text-sm">
            <span>时区</span>
            <input name="timeZone" className={field} defaultValue={Intl.DateTimeFormat().resolvedOptions().timeZone}
              required maxLength={80} />
          </label>
          <div className="flex gap-2 pt-1">
            <Button type="submit" className="h-11" disabled={reminders.pending}>创建提醒</Button>
            <Button type="button" variant="ghost" className="h-11" onClick={() => setCreating(false)}>取消</Button>
          </div>
        </form>
      )}
    </div>
  )
}
