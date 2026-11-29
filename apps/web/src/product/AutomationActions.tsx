import { useRef, useState } from 'react'
import type { ScopedConnection } from '../framework/storage.ts'
import { createGatewayApi } from '../framework/sync/gateway-api.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

export function AutomationActions({ connection, kind, id, enabled, refresh }: {
  connection: ScopedConnection
  kind: 'reminders' | 'routines'
  id: string
  enabled: boolean
  refresh: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>()
  const runKey = useRef<string | undefined>(undefined)

  async function update(action: 'toggle' | 'run' | 'delete') {
    if (busy) return
    setBusy(true)
    setFeedback(undefined)
    const { serverUrl, bearerToken, signal, onUnauthorized } = connection
    const api = createGatewayApi(serverUrl, bearerToken, signal ?? new AbortController().signal, onUnauthorized).automation
    try {
      if (action === 'toggle') await api.setEnabled(kind, id, !enabled)
      if (action === 'delete') await api.remove(kind, id)
      if (action === 'run') {
        runKey.current ??= crypto.randomUUID()
        await api.runNow(kind, id, runKey.current)
        runKey.current = undefined
        setFeedback({ text: kind === 'reminders' ? '提醒已发送' : '已提交试跑' })
      }
      refresh()
    } catch { setFeedback({ text: '操作失败，请重试', error: true }) }
    finally { setBusy(false) }
  }

  return <div className="flex flex-wrap items-center gap-2">
    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void update('toggle')}>
      {enabled ? '暂停' : '恢复'}
    </Button>
    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void update('run')}>试跑</Button>
    <Button type="button" size="sm" variant="ghost" className="text-destructive" disabled={busy}
      onClick={() => void update('delete')}>删除</Button>
    {feedback && <p role={feedback.error ? 'alert' : 'status'} className={feedback.error ? 'text-destructive' : undefined}>{feedback.text}</p>}
  </div>
}
