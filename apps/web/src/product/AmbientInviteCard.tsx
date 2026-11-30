import type { AmbientGrantChange } from '@hachimi/protocol'
import type { Connection } from '../framework/storage.ts'
import { useAmbient } from '../framework/sync/use-ambient.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

export function AmbientInviteCard({ connection, revision, connected, viewingHistory }: {
  connection: Connection
  revision: number
  connected: boolean
  viewingHistory: boolean
}) {
  const model = useAmbient(connection, revision, connected)
  const pending = model.data?.grants.filter(({ lastStatus }) => lastStatus === 'invited') ?? []
  if (!pending.length) return null
  if (viewingHistory) return <p className="dot-column px-2 py-1 text-xs text-muted-foreground" role="status">
    {pending.length} 个只读感知邀请 · 回到最新消息处理
  </p>
  return <div className="dot-column max-h-[min(34dvh,18rem)] space-y-2 overflow-y-auto px-2 py-1">
    {pending.map(({ id, label, scopeHint, grantGeneration, canRestrict }) => {
      const change = (action: AmbientGrantChange['action']) =>
        void model.run((api) => api.ambientGrant(id, { grantGeneration, action }))
      return <section key={id} aria-label={label + ' 只读感知邀请'} className="approval-card settings-group px-4 py-3 text-sm" aria-busy={model.busy}>
        <p className="font-semibold">开启 {label} 只读感知</p>
        <p className="mt-1 break-words text-xs text-muted-foreground">{scopeHint}</p>
        <div className="mt-3 flex flex-wrap gap-1.5">
          <Button type="button" className="h-8 rounded-full" disabled={model.busy}
            onClick={() => change('approve_with_backfill')}>批准只读感知（含历史回扫）</Button>
          {canRestrict && <Button type="button" variant="secondary" className="h-8 rounded-full" disabled={model.busy}
            onClick={() => change('approve_restricted')}>仅感知加星标已发送</Button>}
          <Button type="button" variant="ghost" className="h-8 rounded-full" disabled={model.busy}
            onClick={() => change('revoke')}>暂不开启</Button>
        </div>
        {model.error && <p role="alert" className="mt-1 text-xs text-destructive">操作未完成，请重试。</p>}
      </section>
    })}
  </div>
}
