import { useState } from 'react'
import type { PermissionDecision, PermissionRequest } from '@hachimi/protocol'
import { Button } from '../framework/vendor/ui/button.tsx'

export function formatPermissionSummary(raw: string): string {
  const trimmed = raw.trim()
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const entries = Object.entries(parsed)
        if (entries.length > 0) {
          return entries
            .map(([key, value]) => `${key}：${typeof value === 'string' ? value : JSON.stringify(value)}`)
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
    <section role="group" aria-label="操作确认" className="approval-card settings-group w-fit max-w-full px-4 py-3.5 text-sm" aria-busy={busy}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center rounded-full bg-amber-500/15 px-2 py-0.5 text-[11.5px] font-medium text-amber-700 dark:text-amber-300">
          需要你的确认
        </span>
        <span className="min-w-0 truncate text-xs text-muted-foreground">{title}</span>
      </div>
      <p className="mt-2 font-semibold text-foreground">{permission.action || '有一项操作需要确认'}</p>
      {permission.targetSummary && (
        <div className="mt-2 whitespace-pre-line break-words rounded-xl border border-border/70 bg-muted/60 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
          {formatPermissionSummary(permission.targetSummary)}
        </div>
      )}
      <div className="mt-3 flex flex-wrap gap-1.5">
        {allow && (
          <Button
            type="button" className="h-8 rounded-full" disabled={busy || !connected}
            onClick={() => void resolve({ outcome: 'selected', optionId: allow.optionId })}
          >允许执行</Button>
        )}
        {allowAlways && (
          <Button
            type="button" variant="secondary" className="h-8 rounded-full" disabled={busy || !connected}
            onClick={() => void resolve({ outcome: 'selected', optionId: allowAlways.optionId })}
          >本会话同类允许</Button>
        )}
        {reject ? (
          <Button
            type="button" variant="ghost" className="h-8 rounded-full" disabled={busy || !connected}
            onClick={() => void resolve({ outcome: 'selected', optionId: reject.optionId })}
          >拒绝</Button>
        ) : (
          <Button
            type="button" variant="ghost" className="h-8 rounded-full" disabled={busy || !connected}
            onClick={() => void resolve({ outcome: 'cancelled' })}
          >取消</Button>
        )}
      </div>
    </section>
  )
}
