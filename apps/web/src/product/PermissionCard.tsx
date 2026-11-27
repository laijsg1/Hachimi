import { useState } from 'react'
import type { PermissionDecision, PermissionRequest } from '@hachimi/protocol'
import { Button } from '../framework/vendor/ui/button.tsx'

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
    <section role="group" aria-label="操作确认" className="approval-card settings-group w-fit max-w-full px-4 py-3 text-sm" aria-busy={busy}>
      <p className="mb-1 text-xs text-muted-foreground">{title}</p>
      <p className="font-semibold">{permission.action || '有一项操作需要确认'}</p>
      {permission.targetSummary && <p className="mt-1 break-all text-muted-foreground">{permission.targetSummary}</p>}
      <div className="mt-3 flex flex-wrap gap-1.5">
        {allow && (
          <Button
            type="button" className="h-8 rounded-full" disabled={busy || !connected}
            onClick={() => void resolve({ outcome: 'selected', optionId: allow.optionId })}
          >允许一次</Button>
        )}
        {allowAlways && (
          <Button
            type="button" variant="secondary" className="h-8 rounded-full" disabled={busy || !connected}
            onClick={() => void resolve({ outcome: 'selected', optionId: allowAlways.optionId })}
          >本会话允许同类</Button>
        )}
        {reject && (
          <Button
            type="button" variant="ghost" className="h-8 rounded-full" disabled={busy || !connected}
            onClick={() => void resolve({ outcome: 'selected', optionId: reject.optionId })}
          >拒绝</Button>
        )}
        <Button
          type="button" variant="ghost" className="h-8 rounded-full" disabled={busy || !connected}
          onClick={() => void resolve({ outcome: 'cancelled' })}
        >取消</Button>
      </div>
    </section>
  )
}
