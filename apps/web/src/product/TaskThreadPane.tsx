import { useState } from 'react'
import type { ReactNode, Ref } from 'react'
import { ArrowLeft, ChevronDown, Columns2, Maximize2, Minimize2, Square } from 'lucide-react'
import type { DotState } from '@hachimi/protocol'
import type { TaskPaneMode } from '../framework/components/use-task-pane.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import type { useConversation } from '../framework/sync/use-conversation.ts'
import { useTaskPage } from '../framework/sync/use-task-page.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { TaskThreadSheet } from './TaskThreadNavigation.tsx'
import { connectionLabels } from './ConnectionStatus.tsx'
import { repoName, taskThreadStatus } from './TaskThreadAnchorCard.tsx'

type Entry = ReturnType<typeof useConversation>['threadViews'][number]

export function TaskThreadPane({ entry, view, desktop, mode, constrained, setMode, pane, tools, children }: {
  entry: Entry
  view: ReturnType<typeof useConversation>
  desktop: boolean
  mode: TaskPaneMode
  constrained: boolean
  setMode: (mode: TaskPaneMode) => void
  pane: Ref<HTMLElement>
  tools: ReactNode
  children: ReactNode
}) {
  const [sheet, setSheet] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [compacting, setCompacting] = useState(false)
  const { thread } = entry
  const title = thread?.title ?? entry.view.session?.title ?? entry.sourceTitle ?? (entry.sessionId ? '子会话' : entry.fromMessageId ? '继承对话' : '新任务')
  const connected = view.status === 'connected' && (!entry.sessionId || entry.view.status === 'connected')
  const showReconnecting = view.reconnectingNotice && (view.status === 'reconnecting' || (Boolean(entry.sessionId) && entry.view.status === 'reconnecting'))
  const status = view.authRevoked ? '请重新配对' : view.status === 'unconfigured' ? '待配对'
    : showReconnecting ? '重连中…' : connectionLabels[view.status]
  const showStatusText = view.authRevoked || view.status === 'unconfigured' || showReconnecting
  const cwd = thread?.cwd ?? entry.cwd
  const taskPage = useTaskPage(entry.sessionId, Boolean(entry.sessionId && view.selectedThread === entry.key))
  const activeTask = taskPage.tasks?.[0]
  const dots: Readonly<Record<string, DotState>> = entry.view.dots
  const activeDot = activeTask ? dots[activeTask.id] : undefined
  const liveLabel = activeDot?.status === 'working' ? activeDot.label : thread?.statusLabel
  const statusKey = thread?.status ?? (activeTask
    ? (activeTask.hasPendingApproval || activeDot?.status === 'awaiting_permission'
      ? 'awaiting_permission'
      : activeTask.executionStatus === 'queued' ? 'queued' : 'running')
    : undefined)
  const canCompact = Boolean(entry.sessionId && entry.thread?.launchState === 'started')
  const showToolbar = Boolean(statusKey || activeTask || canCompact || (desktop && !constrained))

  async function stopActive() {
    if (!activeTask || !connected || stopping || (activeTask.source !== 'worker' && activeTask.executionStatus === 'cancelling')) return
    setStopping(true)
    try { await conversationActions.stop(activeTask) } finally { setStopping(false) }
  }

  async function compactActive() {
    if (!entry.sessionId || !connected || activeTask || compacting || entry.view.compacting) return
    setCompacting(true)
    try { await conversationActions.compactThread(entry.sessionId) } finally { setCompacting(false) }
  }

  return (
    <section id="task-thread-pane" className="task-thread-pane" aria-label="子会话" ref={pane} data-mode={mode}>
      <header className="task-pane-header">
        <button className="task-back" type="button" aria-label="返回主对话" onClick={conversationActions.openPrimary}>
          <ArrowLeft aria-hidden="true" size={18} /><span>返回主对话</span>
        </button>
        {desktop ? (
          <div className="task-pane-title" data-tauri-drag-region={view.isDesktop && mode === 'maximized' ? 'deep' : undefined}>
            <strong className="truncate">{title}</strong>
            {cwd && <span className="truncate" title={cwd}>📁 {repoName(cwd)}{thread?.branchLabel && ' · 🌿 ' + thread.branchLabel}</span>}
          </div>
        ) : (
          <button type="button" className="task-thread-pill task-title-capsule" aria-haspopup="dialog" aria-expanded={sheet}
            onClick={(event) => {
              event.currentTarget.focus({ preventScroll: true })
              setSheet(true)
            }}>
            <span className="truncate">{cwd && '📁 ' + repoName(cwd) + ' · '}{title}</span><ChevronDown size={14} aria-hidden="true" />
          </button>
        )}
        <div className="task-pane-tools">
          {(!desktop || mode === 'maximized') && <span role="status" aria-label={status} title={status} className="task-pane-connection">
            <span className="dot-connection size-1.5 shrink-0 rounded-full" data-status={view.status} aria-hidden="true" />
            {showStatusText && <span>{status}</span>}
          </span>}
          {tools}
        </div>
      </header>
      {showToolbar && (
        <div className="task-pane-toolbar">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {statusKey && (
              <span className="thread-anchor-status shrink-0" data-status={statusKey}>
                <span className="task-thread-indicator" data-status={statusKey} aria-hidden="true" />
                <span>{taskThreadStatus[statusKey]}</span>
              </span>
            )}
            {liveLabel && <span className="min-w-0 truncate text-xs text-muted-foreground" title={liveLabel}>{liveLabel}</span>}
          </div>
          <div className="task-pane-modes">
            {canCompact && (
              <Button type="button" variant="ghost" size="sm" className="h-7 gap-1 rounded-full px-2.5 text-xs"
                disabled={!connected || Boolean(activeTask) || compacting || entry.view.compacting}
                onClick={() => void compactActive()}>
                <Minimize2 size={12} aria-hidden="true" /><span>压缩</span>
              </Button>
            )}
            {activeTask && (
              <Button type="button" variant="ghost" size="sm" className="h-7 gap-1 rounded-full px-2.5 text-xs"
                disabled={!connected || stopping || (activeTask.source !== 'worker' && activeTask.executionStatus === 'cancelling')}
                onClick={() => void stopActive()}>
                <Square size={12} aria-hidden="true" /><span>停止</span>
              </Button>
            )}
            {desktop && !constrained && (
              <button type="button" className="task-thread-pill"
                aria-pressed={mode === 'maximized'}
                onClick={() => setMode(mode === 'maximized' ? 'balanced' : 'maximized')}>
                {mode === 'maximized' ? <Columns2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
                <span>{mode === 'maximized' ? '分栏' : '铺满'}</span>
              </button>
            )}
          </div>
        </div>
      )}
      {sheet && !desktop && <TaskThreadSheet threads={view.taskThreads} current={entry.sessionId} onClose={() => setSheet(false)} />}
      {children}
    </section>
  )
}
