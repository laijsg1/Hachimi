import type { AgyUsageBucket } from '@hachimi/protocol'
import type { ScopedConnection } from '../framework/storage.ts'
import { useAgyUsage } from '../framework/sync/use-agy-usage.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

const resetFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
const windows = new Map([['weekly', '每周剩余'], ['5h', '5 小时剩余']])

function UsageBucket({ bucket }: { bucket: AgyUsageBucket }) {
  const label = windows.get(bucket.window ?? '') ?? bucket.name
  const percent = Math.round(bucket.remainingFraction * 100)
  const reset = Date.parse(bucket.resetTime ?? '')
  const level = percent === 0 ? 'empty' : percent <= 20 ? 'low' : 'normal'
  return (
    <div className="agy-usage-bucket" data-level={level}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="min-w-0 wrap-anywhere">{label}</span>
        <span className="agy-usage-percent tabular-nums">{percent}%</span>
      </div>
      <div className="agy-usage-track" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100}
        aria-valuenow={percent}>
        <div className="agy-usage-fill" style={{ width: percent + '%' }} />
      </div>
      {Number.isFinite(reset) && reset > 0 && (percent < 100 || reset > 86_400_000) && <p className="text-xs text-muted-foreground">
        重置于 <time dateTime={new Date(reset).toISOString()}>{resetFormat.format(reset)}</time>
      </p>}
    </div>
  )
}

export function AgyUsageSection({ connection }: { connection: ScopedConnection }) {
  const { usage, loading, error, refresh } = useAgyUsage(connection)
  return (
    <section aria-labelledby="settings-agy-usage">
      <h3 id="settings-agy-usage" className="settings-group-label">套餐用量</h3>
      <div className="settings-group">
        <div className="settings-row">
          <span className="min-w-0 wrap-anywhere font-medium">{usage?.tier?.name ?? 'Antigravity 套餐'}</span>
          <Button type="button" variant="secondary" className="shrink-0 rounded-full" disabled={loading}
            onClick={() => void refresh()}>{loading && usage ? '刷新中…' : error ? '重试' : '刷新'}</Button>
        </div>
        {loading && !usage && <p className="settings-row text-muted-foreground" role="status">正在读取套餐用量…</p>}
        {error && !usage && <p className="settings-row text-destructive" role="alert">无法读取套餐用量，请重试。</p>}
        {usage?.groups.length === 0 && <p className="settings-row text-muted-foreground">暂无套餐用量数据。</p>}
        {usage?.groups.map((group, index) => (
          <div className="settings-row flex-col items-stretch!" key={index}>
            <div className="grid gap-1 wrap-anywhere">
              <h4 className="font-medium">{group.name}</h4>
              {group.description && <p className="text-xs text-muted-foreground">{group.description}</p>}
            </div>
            {group.buckets.map((bucket) => <UsageBucket key={bucket.id} bucket={bucket} />)}
          </div>
        ))}
      </div>
    </section>
  )
}
