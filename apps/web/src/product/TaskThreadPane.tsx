import { useState } from 'react'
import type { ReactNode, Ref } from 'react'
import { ArrowLeft, ChevronDown, Columns2, Maximize2 } from 'lucide-react'
import type { DotState } from '@hachimi/protocol'
import type { TaskPaneMode } from '../framework/components/use-task-pane.ts'
import { isHeartbeatNotice, translateProgressLabel, useI18n } from '../framework/i18n/index.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import type { useConversation } from '../framework/sync/use-conversation.ts'
import { TaskThreadSheet } from './TaskThreadNavigation.tsx'
import { connectionLabelKeys } from './ConnectionStatus.tsx'
import { repoName, taskThreadStatusKeys } from './TaskThreadAnchorCard.tsx'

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
  const { t, locale } = useI18n()
  const [sheet, setSheet] = useState(false)
  const { thread } = entry
  const title = thread?.title ?? entry.view.session?.title ?? entry.sourceTitle ?? (entry.sessionId ? t('tasks.thread.defaultTitle') : t('tasks.defaultTitle.newTask'))
  const showReconnecting = view.reconnectingNotice && (view.status === 'reconnecting' || (Boolean(entry.sessionId) && entry.view.status === 'reconnecting'))
  const status = view.authRevoked ? t('tasks.thread.statusRePair') : view.status === 'unconfigured' ? t('tasks.thread.statusUnpaired')
    : showReconnecting ? t('tasks.thread.statusReconnecting') : t(connectionLabelKeys[view.status])
  const showStatusText = view.authRevoked || view.status === 'unconfigured' || showReconnecting
  const cwd = thread?.cwd ?? entry.cwd
  const activeTask = entry.view.activeNonCompactTask ?? entry.view.activeTasks[0]
  const dots: Readonly<Record<string, DotState>> = entry.view.dots
  const activeDot = activeTask ? dots[activeTask.id] : undefined
  const rawLiveLabel = [thread?.statusLabel, activeDot?.status === 'working' ? activeDot.label : undefined]
    .find(label => label && !isHeartbeatNotice(label))
  const liveLabel = rawLiveLabel ? translateProgressLabel(rawLiveLabel, locale) : undefined
  const statusKey = thread?.status ?? (activeTask
    ? (activeTask.hasPendingApproval || activeDot?.status === 'awaiting_permission'
      ? 'awaiting_permission'
      : activeTask.executionStatus === 'queued' ? 'queued' : 'running')
    : undefined)
  const showToolbar = Boolean(statusKey || liveLabel || (desktop && !constrained))

  return (
    <section id="task-thread-pane" className="task-thread-pane" aria-label={t('tasks.thread.paneAria')} ref={pane} data-mode={mode}>
      <header className="task-pane-header">
        <button className="task-back" type="button" aria-label={t('tasks.thread.backToPrimary')} onClick={conversationActions.openPrimary}>
          <ArrowLeft aria-hidden="true" size={18} /><span>{t('tasks.thread.backToPrimary')}</span>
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
                <span>{t(taskThreadStatusKeys[statusKey])}</span>
              </span>
            )}
            {liveLabel && <span className="min-w-0 truncate text-xs text-muted-foreground" title={liveLabel}>{liveLabel}</span>}
          </div>
          <div className="task-pane-modes">
            {desktop && !constrained && (
              <button type="button" className="task-thread-pill"
                aria-pressed={mode === 'maximized'}
                onClick={() => setMode(mode === 'maximized' ? 'balanced' : 'maximized')}>
                {mode === 'maximized' ? <Columns2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
                <span>{mode === 'maximized' ? t('tasks.thread.layoutSplit') : t('tasks.thread.layoutFull')}</span>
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
