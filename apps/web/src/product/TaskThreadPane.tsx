import { useState } from 'react'
import type { ReactNode, Ref } from 'react'
import { ArrowLeft, ChevronDown } from 'lucide-react'
import type { TaskPaneMode } from '../framework/components/use-task-pane.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import type { useConversation } from '../framework/sync/use-conversation.ts'
import { TaskThreadPills, TaskThreadSheet } from './TaskThreadNavigation.tsx'
import { connectionLabels } from './ConnectionStatus.tsx'
import { repoName, taskThreadStatus } from './TaskThreadAnchorCard.tsx'

const modes = { compact: '窄栏', balanced: '对开', maximized: '专注铺满' } satisfies Record<TaskPaneMode, string>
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
  const { thread } = entry
  const title = thread?.title ?? entry.view.session?.title ?? entry.sourceTitle ?? (entry.sessionId ? '子会话' : entry.fromMessageId ? '继承对话' : '新任务')
  const status = view.authRevoked ? '请重新配对' : view.status === 'unconfigured' ? '待配对'
    : view.status === 'reconnecting' || (entry.sessionId && entry.view.status === 'reconnecting') ? '重连中…' : connectionLabels[view.status]
  const cwd = thread?.cwd ?? entry.cwd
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
            {status !== '已连接' && <span>{status}</span>}
          </span>}
          {tools}
        </div>
      </header>
      {desktop && <div className="task-pane-toolbar">
        {thread && <span className="thread-anchor-status" data-status={thread.status}>
          {taskThreadStatus[thread.status]}{thread.statusLabel && ' · ' + thread.statusLabel}
        </span>}
        {!constrained && <div role="group" aria-label="子会话布局" className="task-pane-modes">
          {Object.entries(modes).map(([key, label]) => <button type="button" key={key} className="task-thread-pill"
            aria-pressed={key === mode} onClick={() => setMode(key as TaskPaneMode)}>{label}</button>)}
        </div>}
      </div>}
      {desktop && mode === 'maximized' && <TaskThreadPills threads={view.taskThreads} current={entry.sessionId} />}
      {sheet && !desktop && <TaskThreadSheet threads={view.taskThreads} current={entry.sessionId} onClose={() => setSheet(false)} />}
      {children}
    </section>
  )
}
