import type { AgyUsageBucket } from '@hachimi/protocol'
import { useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import type { ScopedConnection } from '../framework/storage.ts'
import { useAgyUsage } from '../framework/sync/use-agy-usage.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

const windowKeys = new Map<string, MessageKey>([
  ['weekly', 'settings.usage.window.weekly'],
  ['5h', 'settings.usage.window.5h'],
])

function UsageBucket({ bucket }: { bucket: AgyUsageBucket }) {
  const { t, formatDateTime } = useI18n()
  const windowKey = windowKeys.get(bucket.window ?? '')
  const label = windowKey ? t(windowKey) : bucket.name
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
        {t('settings.usage.resetAt')} <time dateTime={new Date(reset).toISOString()}>{formatDateTime(reset, { preset: 'medium-short' })}</time>
      </p>}
    </div>
  )
}

export function AgyUsageSection({ connection }: { connection: ScopedConnection }) {
  const { t } = useI18n()
  const { usage, loading, error, refresh } = useAgyUsage(connection)
  return (
    <section aria-labelledby="settings-agy-usage">
      <h3 id="settings-agy-usage" className="settings-group-label">{t('settings.usage.title')}</h3>
      <div className="settings-group">
        <div className="settings-row">
          <span className="min-w-0 wrap-anywhere font-medium">{usage?.tier?.name ?? t('settings.usage.defaultTier')}</span>
          <Button type="button" variant="secondary" className="shrink-0 rounded-full" disabled={loading}
            onClick={() => void refresh()}>{loading && usage ? t('common.refreshing') : error ? t('common.retry') : t('common.refresh')}</Button>
        </div>
        {loading && !usage && <p className="settings-row text-muted-foreground" role="status">{t('settings.usage.loading')}</p>}
        {error && !usage && <p className="settings-row text-destructive" role="alert">{t('settings.usage.loadFailed')}</p>}
        {usage?.groups.length === 0 && <p className="settings-row text-muted-foreground">{t('settings.usage.empty')}</p>}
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
