import { useState } from 'react'
import type { CreateRoutine, Routine } from '@hachimi/protocol'
import type { Connection } from '../framework/storage.ts'
import { useRoutinePreview } from '../framework/sync/use-automation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

const field = 'h-11 w-full min-w-0 rounded-xl border border-border bg-background px-3 text-base'
const label = 'block space-y-1.5 text-sm'

export function automationTime(instant: number, timeZone?: string) {
  try {
    return new Intl.DateTimeFormat('zh-CN', { timeZone, dateStyle: 'medium', timeStyle: 'medium' }).format(instant)
  } catch { return new Date(instant).toISOString() }
}

export function RoutineForm({ connection, routine, pending, onSave, onClose }: {
  connection: Connection
  routine?: Routine
  pending: boolean
  onSave: (input: CreateRoutine) => Promise<boolean>
  onClose: () => void
}) {
  const [expression, setExpression] = useState(routine?.expression ?? '0 9 * * *')
  const [timeZone, setTimeZone] = useState(routine?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone)
  const preview = useRoutinePreview(connection, expression.trim(), timeZone.trim())
  const title = routine ? '编辑例程' : '新建例程'

  return (
    <form aria-label={title} className="space-y-4 rounded-2xl border border-border p-4"
      onSubmit={async (event) => {
        event.preventDefault()
        const data = new FormData(event.currentTarget)
        if (await onSave({ name: String(data.get('name')), prompt: String(data.get('prompt')), expression, timeZone })) onClose()
      }}>
      <h3 className="font-medium">{title}</h3>
      <label className={label}>
        <span>例程名称</span>
        <input name="name" className={field} defaultValue={routine?.name} maxLength={160} required />
      </label>
      <label className={label}>
        <span>执行指令</span>
        <textarea name="prompt" className="min-h-24 w-full resize-y rounded-xl border border-border bg-background p-3 text-base"
          defaultValue={routine?.prompt} maxLength={32768} required />
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={label}>
          <span>Cron 表达式</span>
          <input className={field} value={expression} onChange={(event) => setExpression(event.currentTarget.value)}
            maxLength={120} required />
        </label>
        <label className={label}>
          <span>IANA 时区</span>
          <input className={field} value={timeZone} onChange={(event) => setTimeZone(event.currentTarget.value)}
            maxLength={80} required />
        </label>
      </div>
      <section aria-label="未来 3 次预览" className="space-y-2 rounded-xl bg-muted p-3 text-sm">
        <h4 className="font-medium">未来 3 次预览</h4>
        {preview?.error ? <p role="alert" className="text-destructive">{preview.error}</p>
          : preview?.data ? (
            <ol className="space-y-1">
              {preview.data.nextRuns.map((instant, index) => (
                <li key={instant}><time dateTime={preview.data?.formattedRuns[index]}>{automationTime(instant, timeZone.trim())}</time></li>
              ))}
            </ol>
          ) : <p role="status" className="text-muted-foreground">
            {expression.trim() && timeZone.trim() ? '正在计算…' : '填写 Cron 表达式与时区后显示预览'}
          </p>}
      </section>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className="h-11" disabled={pending || !preview?.data}>{routine ? '保存例程' : '创建例程'}</Button>
        <Button type="button" variant="ghost" className="h-11" onClick={onClose}>取消</Button>
      </div>
    </form>
  )
}
