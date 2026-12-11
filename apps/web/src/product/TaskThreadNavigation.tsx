import { useId } from 'react'
import { ChevronRight, Folder } from 'lucide-react'
import { withoutMarkdownImages } from '@hachimi/protocol'
import type { TaskThread } from '@hachimi/protocol'
import { Drawer } from '../framework/components/Drawer.tsx'
import { useI18n } from '../framework/i18n/index.ts'
import { conversationActions, useConversation } from '../framework/sync/use-conversation.ts'
import { formatThreadModelMeta, formatThreadStatusLabel, repoName, taskThreadStatusKeys } from './TaskThreadAnchorCard.tsx'

export function isActiveTaskThread(thread: Pick<TaskThread, 'status'>) {
  return thread.status === 'running' || thread.status === 'queued' || thread.status === 'awaiting_permission'
}

function formatThreadTimestamp(timestampMs: number, formatDate: ReturnType<typeof useI18n>['formatDate'], formatTime: ReturnType<typeof useI18n>['formatTime']) {
  const dateText = formatDate(timestampMs, { preset: 'medium' })
  const todayText = formatDate(Date.now(), { preset: 'medium' })
  return dateText === todayText ? formatTime(timestampMs, { preset: 'hm-24h' }) : dateText
}

function ThreadButton({ thread, current, variant, onClick }: {
  thread: TaskThread
  current?: string
  variant: 'sheet' | 'drawer'
  onClick: () => void
}) {
  const { t, locale, formatDate, formatTime } = useI18n()
  const { config: gatewayConfig } = useConversation()
  const titleId = useId()
  const metaId = useId()
  const statusText = t(taskThreadStatusKeys[thread.status])
  const statusLabel = formatThreadStatusLabel(thread.statusLabel, thread.status, t, locale)
  const modelMeta = formatThreadModelMeta(thread, gatewayConfig)
  const timeText = formatThreadTimestamp(thread.updatedAtMs || thread.lastActiveAtMs, formatDate, formatTime)
  const previewText = thread.latestPreview
    ? withoutMarkdownImages(thread.latestPreview, t('chat.imagePlaceholder')).replace(/\s+/gu, ' ').trim()
    : undefined
  const drawer = variant === 'drawer'
  const metaParts = [
    statusText,
    modelMeta,
    thread.branchLabel ? '🌿 ' + thread.branchLabel : null,
  ].filter(Boolean)
  const summaryLine = previewText || statusLabel
  return (
    <button
      type="button"
      className={drawer ? 'drawer-thread-row' : 'task-thread-pill drawer-thread-sheet-row'}
      aria-current={thread.sessionId === current || undefined}
      aria-labelledby={titleId}
      aria-describedby={metaId}
      onClick={onClick}
      title={[thread.title, ...metaParts, timeText, summaryLine].filter(Boolean).join(' · ')}
    >
      <span className="drawer-thread-main">
        <span className="task-thread-indicator" data-status={thread.status} aria-hidden="true" />
        <span id={titleId} className="drawer-thread-title truncate">{thread.title}</span>
        <span className="drawer-thread-time tabular-nums">{timeText}</span>
        {drawer && <ChevronRight size={15} strokeWidth={1.75} className="drawer-thread-chevron" aria-hidden="true" />}
      </span>
      <span id={metaId} className="drawer-thread-sub">
        <span className="drawer-thread-meta truncate">{metaParts.join(' · ')}</span>
        {summaryLine && <span className="drawer-thread-preview truncate">{summaryLine}</span>}
      </span>
    </button>
  )
}

export function ThreadGroups({ threads, current, variant = 'sheet', onClose }: {
  threads: readonly TaskThread[]
  current?: string
  variant?: 'sheet' | 'drawer'
  onClose: () => void
}) {
  const { t } = useI18n()
  const groups = new Map<string | null, TaskThread[]>()
  for (const thread of threads) {
    const items = groups.get(thread.cwd)
    if (items) items.push(thread)
    else groups.set(thread.cwd, [thread])
  }
  const drawer = variant === 'drawer'
  const fallbackDir = t('tasks.thread.unspecifiedDirectory')
  return [...groups].map(([cwd, items]) => {
    const buttons = items.map((thread) => (
      <ThreadButton key={thread.sessionId} thread={thread} current={current} variant={variant} onClick={() => {
        onClose()
        conversationActions.openThread(thread.sessionId)
      }} />
    ))
    return (
      <section className={drawer ? 'drawer-thread-group' : 'task-thread-group'} key={cwd} aria-label={repoName(cwd, fallbackDir)}>
        {(groups.size > 1 || cwd) && (drawer
          ? <h4 className="drawer-thread-repo" title={cwd ?? undefined}><Folder size={13} strokeWidth={1.75} aria-hidden="true" /><span className="truncate">{repoName(cwd, fallbackDir)}</span></h4>
          : <h3 title={cwd ?? undefined}>📁 {repoName(cwd, fallbackDir)}</h3>)}
        {drawer ? <div className="drawer-thread-card">{buttons}</div> : buttons}
      </section>
    )
  })
}

export function TaskThreadSheet({ threads, current, onClose }: { threads: TaskThread[]; current?: string; onClose: () => void }) {
  const { t } = useI18n()
  return (
    <Drawer title={t('tasks.thread.switchDialogTitle')} side="bottom" onClose={onClose}>
      <div className="task-thread-group">
        <button type="button" data-dialog-initial-focus className="task-thread-pill" onClick={() => {
          onClose()
          conversationActions.openPrimary()
        }}>🏠 {t('tasks.thread.primaryConversation')}</button>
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
  const { t } = useI18n()
  if (!directories.length) return null
  const fallbackDir = t('tasks.thread.unspecifiedDirectory')
  return (
    <div className="task-directory-pills" aria-label={t('tasks.thread.recentDirectories')}>
      {directories.map((cwd) => (
        <button key={cwd} type="button" className="task-thread-pill" title={cwd} aria-pressed={cwd === current}
          onClick={() => onSelect(cwd)}>📁 {repoName(cwd, fallbackDir)}</button>
      ))}
    </div>
  )
}
