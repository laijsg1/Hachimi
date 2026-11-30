import type { AmbientSourceGrant } from '@hachimi/protocol'
import type { Connection } from '../framework/storage.ts'
import { useAmbient } from '../framework/sync/use-ambient.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

const statuses = {
  invited: '待授权', ready: '已启用', synced: '已同步', error: '读取失败', paused: '已暂停', revoked: '已撤销', stale: '连接或工具已变更',
}

const backfillStatus = {
  running: '历史回扫进行中', completed: '历史回扫已完成', budget_truncated: '历史回扫达到用量上限',
  source_limited: '历史回扫受数据源范围限制', error: '历史回扫失败',
}

type Model = ReturnType<typeof useAmbient>

function GrantEntry({ model, grant }: { model: Model; grant: AmbientSourceGrant }) {
  const { label, id, grantGeneration, enabled, lastStatus, intervalMs, scopeHint } = grant
  const { backfill, upgradeAvailable } = grant
  const once = lastStatus === 'invited' || lastStatus === 'revoked'
  const canToggle = enabled || lastStatus === 'paused'
  return (
    <li className="space-y-2 rounded-md border p-3">
      <div className="flex items-center justify-between gap-3">
        <h4 className="min-w-0 break-words font-medium">{label}</h4>
        {canToggle && <input type="checkbox" role="switch" className="grant-switch shrink-0" aria-label={label + ' 数据源感知'}
          checked={enabled} disabled={model.busy} onChange={() => void model.run((api) =>
            api.ambientGrant(id, { grantGeneration, action: enabled ? 'pause' : 'enable' }))} />}
      </div>
      <p className="break-words text-sm text-muted-foreground">{statuses[lastStatus]} · 每 {intervalMs / 60000} 分钟检查</p>
      <p className="break-words text-sm">{scopeHint}</p>
      {once && <Button type="button" size="sm" disabled={model.busy}
        onClick={() => void model.run((api) => api.ambientGrant(id, { grantGeneration, action: 'approve_with_backfill' }))}>批准只读感知（含历史回扫）</Button>}
      {backfill && <p role="status" className="text-sm text-muted-foreground">
        {backfillStatus[backfill.status]} · 新增 {backfill.newWatches} · 更新 {backfill.updatedWatches}
        {backfill.coveredFromMs !== null && backfill.coveredToMs !== null &&
          ' · ' + new Date(backfill.coveredFromMs).toLocaleDateString() + ' 至 ' + new Date(backfill.coveredToMs).toLocaleDateString()}
      </p>}
      {enabled && <Button type="button" size="sm" variant="outline" disabled={model.busy || backfill?.status === 'running'}
        onClick={() => void model.run((api) => api.ambientGrant(id, { grantGeneration, action: 'backfill' }))}>历史回扫</Button>}
      {upgradeAvailable && <div className="space-y-1">
        <p className="text-sm">{upgradeAvailable.scopeHint}</p>
        <Button type="button" size="sm" variant="outline" disabled={model.busy}
          onClick={() => void model.run((api) => api.ambientGrant(id, { grantGeneration, action: 'upgrade' }))}>升级感知范围</Button>
      </div>}
      {canToggle && grant.canRestrict && <Button type="button" size="sm" variant="outline" disabled={model.busy}
        onClick={() => void model.run((api) => api.ambientGrant(id, { grantGeneration, action: 'restrict' }))}>仅感知已加星标的邮件</Button>}
      {canToggle && <Button type="button" size="sm" variant="outline" disabled={model.busy}
        onClick={() => void model.run((api) => api.ambientGrant(id, { grantGeneration, action: 'revoke' }))}>撤销授权</Button>}
    </li>
  )
}

export function AmbientAutomation({ connection, revision }: { connection: Connection; revision: number }) {
  const model = useAmbient(connection, revision)
  const { data, error, conflict, busy } = model
  return (
    <>
      <section className="settings-group space-y-3 p-4" aria-labelledby="ambient-sources">
        <h3 id="ambient-sources" className="font-semibold">数据源感知</h3>
        {data && <p className="text-sm text-muted-foreground">运行时段 {data.activeHours} · 优先处理对话</p>}
        {(error || conflict) && <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-destructive">{conflict ? '操作未完成，请刷新后重试。' : '无法读取感知状态。'}</p>
          <Button type="button" size="sm" variant="outline" onClick={model.retry}>刷新</Button>
        </div>}
        {!data && !error && <p role="status" className="text-sm text-muted-foreground">正在读取感知状态…</p>}
        {data?.grants.length === 0 && <p className="text-sm text-muted-foreground">连接支持只读感知的应用后，这里会显示授权邀请。</p>}
        {Boolean(data?.grants.length) && <ul aria-label="感知授权" className="space-y-2">
          {data?.grants.map((grant) => <GrantEntry key={grant.id} grant={grant} model={model} />)}
        </ul>}
      </section>
      <section className="settings-group space-y-3 p-4" aria-labelledby="ambient-watches">
        <h3 id="ambient-watches" className="font-semibold">关注雷达</h3>
        {data?.watches.length === 0 && <p className="text-sm text-muted-foreground">暂无关注项目。</p>}
        {Boolean(data?.watches.length) && <ul aria-label="关注项目" className="space-y-2">
          {data?.watches.map(({ id, title, approvalStatus, resolvedPublicQuery, status }) => (
            <li key={id} className="min-w-0 space-y-2 rounded-md border p-3">
              <h4 className="break-words font-medium">{title}</h4>
              <p className="text-sm text-muted-foreground">{approvalStatus === 'pending_approval' ? '待批准公开查询'
                : status === 'notified' ? '已播报 · 持续关注' : '关注中'}</p>
              {approvalStatus === 'pending_approval' && <div className="space-y-2">
                <p className="text-sm">批准后会向公开来源发送以下完整查询</p>
                <code className="block text-xs [overflow-wrap:anywhere]">{resolvedPublicQuery}</code>
                <Button type="button" size="sm" disabled={busy}
                  onClick={() => void model.run((api) => api.approveWatch(id, resolvedPublicQuery))}>批准公开查询</Button>
              </div>}
              <Button type="button" size="sm" variant="outline" disabled={busy}
                onClick={() => void model.run((api) => api.dismissWatch(id))}>取消追踪</Button>
            </li>
          ))}
        </ul>}
      </section>
    </>
  )
}
