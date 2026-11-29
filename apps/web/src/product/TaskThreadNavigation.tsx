import { useRef } from 'react'
import type { TaskThread } from '@hachimi/protocol'
import { Drawer } from '../framework/components/Drawer.tsx'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import { repoName, taskThreadStatus } from './TaskThreadAnchorCard.tsx'

function ThreadButton({ thread, current, onClick }: { thread: TaskThread; current?: string; onClick: () => void }) {
  return (
    <button type="button" className="task-thread-pill" aria-current={thread.sessionId === current || undefined} aria-description={taskThreadStatus[thread.status]} onClick={onClick}
      title={thread.title + ' · ' + taskThreadStatus[thread.status]}>
      <span className="task-thread-indicator" data-status={thread.status} aria-hidden="true" />
      <span className="truncate">{thread.title}</span>
    </button>
  )
}

function ThreadGroups({ threads, current, onClose }: { threads: TaskThread[]; current?: string; onClose: () => void }) {
  const groups = new Map<string | null, TaskThread[]>()
  for (const thread of threads) {
    const items = groups.get(thread.cwd)
    if (items) items.push(thread)
    else groups.set(thread.cwd, [thread])
  }
  return [...groups].map(([cwd, items]) => (
    <section className="task-thread-group" key={cwd} aria-label={repoName(cwd)}>
      {(groups.size > 1 || cwd) && <h3 title={cwd ?? undefined}>📁 {repoName(cwd)}</h3>}
      {items.map((thread) => (
        <ThreadButton key={thread.sessionId} thread={thread} current={current} onClick={() => {
          onClose()
          conversationActions.openThread(thread.sessionId)
        }} />
      ))}
    </section>
  ))
}

export function TaskThreadPills({ threads, current }: { threads: TaskThread[]; current?: string }) {
  const details = useRef<HTMLDetailsElement>(null)
  const trigger = useRef<HTMLElement>(null)
  const close = () => { if (details.current) details.current.open = false }
  if (!threads.length) return null
  const recent = threads.slice(3)
  return (
    <nav aria-label="活跃子会话" className="task-thread-pills">
      {threads.slice(0, 3).map((thread) => <ThreadButton key={thread.sessionId} thread={thread} current={current}
        onClick={() => conversationActions.openThread(thread.sessionId)} />)}
      {recent.length > 0 && <details className="task-thread-recents" ref={details} onKeyDown={(event) => {
        if (event.key !== 'Escape' || !details.current?.open) return
        event.preventDefault()
        close()
        trigger.current?.focus()
      }} onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) close()
      }}>
        <summary className="task-thread-pill" ref={trigger} onClick={(event) => event.currentTarget.focus({ preventScroll: true })}>近期任务 ({recent.length})</summary>
        <div className="task-thread-menu" role="group" aria-label="近期任务" onMouseDown={(event) => event.preventDefault()}>
          <ThreadGroups threads={recent} current={current} onClose={close} />
        </div>
      </details>}
    </nav>
  )
}

export function TaskThreadSheet({ threads, current, onClose }: { threads: TaskThread[]; current?: string; onClose: () => void }) {
  return (
    <Drawer title="切换对话" side="bottom" onClose={onClose}>
      <div className="task-thread-group">
        <button type="button" data-dialog-initial-focus className="task-thread-pill" onClick={() => {
          onClose()
          conversationActions.openPrimary()
        }}>🏠 唯一主对话</button>
      </div>
      <ThreadGroups threads={threads} current={current} onClose={onClose} />
    </Drawer>
  )
}

export function TaskDirectoryPills({ directories, current, onSelect }: {
  directories: readonly string[]
  current?: string
  onSelect: (cwd: string) => void
}) {
  if (!directories.length) return null
  return (
    <div className="task-directory-pills" aria-label="最近目录">
      {directories.map((cwd) => (
        <button key={cwd} type="button" className="task-thread-pill" title={cwd} aria-pressed={cwd === current}
          onClick={() => onSelect(cwd)}>📁 {repoName(cwd)}</button>
      ))}
    </div>
  )
}
