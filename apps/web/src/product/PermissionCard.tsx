import { useState } from 'react'
import type { PermissionDecision, PermissionRequest, SupportedLocale } from '@hachimi/protocol'
import { translatePermissionAction, translatePermissionTarget, useI18n } from '../framework/i18n/index.ts'
import { Button } from '../framework/vendor/ui/button.tsx'

export function formatPermissionSummary(raw: string, locale: SupportedLocale = 'en'): string {
  const trimmed = raw.trim()
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const entries = Object.entries(parsed)
        if (entries.length > 0) {
          const separator = locale === 'zh-CN' ? '：' : ': '
          return entries
            .map(([key, value]) => `${key}${separator}${typeof value === 'string' ? value : JSON.stringify(value)}`)
            .join('\n')
        }
      }
      return JSON.stringify(parsed, null, 2)
    } catch {
      return raw
    }
  }
  return raw
}

export function PermissionCard({ permission, title, connected, onResolve }: {
  permission: PermissionRequest
  title: string
  connected: boolean
  onResolve: (decision: PermissionDecision) => Promise<void>
}) {
  const { t, locale } = useI18n()
  const [busy, setBusy] = useState(false)
  const canAllow = Boolean(permission.action?.trim())
  const allow = canAllow ? permission.options.find(({ kind }) => kind === 'allow_once') : undefined
  const allowAlways = canAllow ? permission.options.find(({ kind }) => kind === 'allow_always') : undefined
  const reject = permission.options.find(({ kind }) => kind === 'reject_once')

  async function resolve(decision: PermissionDecision) {
    setBusy(true)
    try { await onResolve(decision) } finally { setBusy(false) }
  }

  return (
    <section role="group" aria-label={t('tasks.permission.cardAria')} className="approval-card settings-group w-fit max-w-full px-4 py-3.5 text-sm" aria-busy={busy}>
      <div className="flex min-w-0 items-center gap-2">
        <span className="inline-flex shrink-0 items-center rounded-full bg-amber-500/15 px-2 py-0.5 text-[11.5px] font-medium text-amber-700 dark:text-amber-300">
          {t('tasks.permission.badge')}
        </span>
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={title}>{title}</span>
      </div>
      <p className="mt-2 font-semibold text-foreground">
        {permission.action ? translatePermissionAction(permission.action, locale) : t('tasks.permission.fallbackAction')}
      </p>
      {permission.targetSummary && (
        <div className="mt-2 whitespace-pre-line break-words [overflow-wrap:anywhere] rounded-xl border border-border/70 bg-muted/60 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
          {formatPermissionSummary(translatePermissionTarget(permission.targetSummary, locale), locale)}
        </div>
      )}
      <div className="mt-3 flex flex-wrap gap-1.5">
        {allow && (
          <Button
            type="button" className="h-8 rounded-full" disabled={busy || !connected}
            onClick={() => void resolve({ outcome: 'selected', optionId: allow.optionId })}
          >{t('tasks.permission.allowOnce')}</Button>
        )}
        {allowAlways && (
          <Button
            type="button" variant="secondary" className="h-8 rounded-full" disabled={busy || !connected}
            onClick={() => void resolve({ outcome: 'selected', optionId: allowAlways.optionId })}
          >{t('tasks.permission.allowAlways')}</Button>
        )}
        {reject ? (
          <Button
            type="button" variant="ghost" className="h-8 rounded-full" disabled={busy || !connected}
            onClick={() => void resolve({ outcome: 'selected', optionId: reject.optionId })}
          >{t('tasks.permission.reject')}</Button>
        ) : (
          <Button
            type="button" variant="ghost" className="h-8 rounded-full" disabled={busy || !connected}
            onClick={() => void resolve({ outcome: 'cancelled' })}
          >{t('common.cancel')}</Button>
        )}
      </div>
    </section>
  )
}
