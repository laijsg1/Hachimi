import type { TaskThread } from '@hachimi/protocol'
import { Drawer } from '../framework/components/Drawer.tsx'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import { repoName, taskThreadStatus } from './TaskThreadAnchorCard.tsx'

export function isActiveTaskThread(thread: Pick<TaskThread, 'status'>) {
  return thread.status === 'running' || thread.status === 'queued' || thread.status === 'awaiting_permission'
}

function ThreadButton({ thread, current, onClick }: { thread: TaskThread; current?: string; onClick: () => void }) {
  const detail = thread.statusLabel ? `${taskThreadStatus[thread.status]} · ${thread.statusLabel}` : taskThreadStatus[thread.status]
  return (
    <button type="button" className="task-thread-pill" aria-current={thread.sessionId === current || undefined} aria-description={detail} onClick={onClick}
      title={thread.title + ' · ' + detail}>
      <span className="task-thread-indicator" data-status={thread.status} aria-hidden="true" />
      <span className="truncate">{thread.title}</span>
    </button>
  )
}

export function ThreadGroups({ threads, current, onClose }: { threads: readonly TaskThread[]; current?: string; onClose: () => void }) {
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
