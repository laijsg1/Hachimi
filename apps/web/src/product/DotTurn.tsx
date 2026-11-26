import { useState } from 'react'
import { Square } from 'lucide-react'
import type { DotState, PermissionDecision, PermissionRequest, Turn } from '@hachimi/protocol'
import { PulseDotLoader } from '../framework/vendor/prompt-kit/loader.tsx'
import { SystemMessage } from '../framework/vendor/prompt-kit/system-message.tsx'
import { TextShimmer } from '../framework/vendor/prompt-kit/text-shimmer.tsx'
import { Button } from '../framework/vendor/ui/button.tsx'

type Props = {
  turn: Turn | null
  dot: DotState | null
  permissions: readonly PermissionRequest[]
  connected: boolean
  onStop: () => Promise<void>
  onResolve: (permissionId: string, decision: PermissionDecision) => Promise<void>
}

export function DotTurn({ turn, dot, permissions, connected, onStop, onResolve }: Props) {
  if (!turn || turn.executionStatus === 'completed') return null
  if (turn.executionStatus === 'interrupted') return <TurnNotice>执行中断，外部结果待核对</TurnNotice>
  if (turn.executionStatus === 'cancelled') return <TurnNotice>任务已停止</TurnNotice>
  if (turn.executionStatus === 'failed') return <TurnNotice>任务未能完成</TurnNotice>

  const pending = connected ? permissions.filter((permission) => permission.turnId === turn.id) : []
  const progress = dot?.status === 'working' && dot.turnId === turn.id ? dot : null

  return (
    <div className="space-y-3">
      <RunningTurn label={pending.length ? '等待确认' : progress?.label ?? '正在处理…'} connected={connected} onStop={onStop} />
      {pending.map((permission) => (
        <PermissionCard key={permission.id} permission={permission} onResolve={(decision) => onResolve(permission.id, decision)} />
      ))}
    </div>
  )
}

function TurnNotice({ children }: { children: string }) {
  return <SystemMessage role="status" variant="warning" className="dot-notice">{children}</SystemMessage>
}

function RunningTurn({ label, connected, onStop }: { label: string; connected: boolean; onStop: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  return (
    <div className="flex min-h-12 flex-wrap items-center justify-between gap-x-4 gap-y-1">
      <div role="status" aria-label="任务进度" className="flex items-center gap-3 text-sm">
        <PulseDotLoader className="bg-(--dot-glow)" aria-hidden="true" />
        <TextShimmer className="dot-shimmer">{label}</TextShimmer>
      </div>
      <Button
        type="button" variant="ghost" className="h-11 rounded-full text-muted-foreground" disabled={busy || !connected}
        onClick={async () => {
          setBusy(true)
          try { await onStop() } finally { setBusy(false) }
        }}
      >
        <Square className="size-3.5" aria-hidden="true" /> 停止
      </Button>
    </div>
  )
}

function PermissionCard({ permission, onResolve }: {
  permission: PermissionRequest
  onResolve: (decision: PermissionDecision) => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  const allow = permission.action?.trim() ? permission.options.find(({ kind }) => kind === 'allow_once') : undefined
  const reject = permission.options.find(({ kind }) => kind === 'reject_once')

  async function resolve(decision: PermissionDecision) {
    setBusy(true)
    try { await onResolve(decision) } finally { setBusy(false) }
  }

  return (
    <SystemMessage role="group" aria-label="操作确认" className="dot-notice" aria-busy={busy}>
      <p className="font-semibold">{permission.action || '有一项操作需要确认'}</p>
      {permission.targetSummary && <p className="mt-1 break-all text-muted-foreground">{permission.targetSummary}</p>}
      <div className="mt-3 flex flex-wrap gap-1.5">
        {allow && (
          <Button
            type="button" className="h-11 rounded-full" disabled={busy}
            onClick={() => void resolve({ outcome: 'selected', optionId: allow.optionId })}
          >允许一次</Button>
        )}
        {reject && (
          <Button
            type="button" variant="ghost" className="h-11 rounded-full" disabled={busy}
            onClick={() => void resolve({ outcome: 'selected', optionId: reject.optionId })}
          >拒绝</Button>
        )}
        <Button
          type="button" variant="ghost" className="h-11 rounded-full" disabled={busy}
          onClick={() => void resolve({ outcome: 'cancelled' })}
        >取消</Button>
      </div>
    </SystemMessage>
  )
}
