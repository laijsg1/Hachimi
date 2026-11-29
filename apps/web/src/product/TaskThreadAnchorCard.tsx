import { ArrowUpRight } from 'lucide-react'
import { withoutMarkdownImages } from '@hachimi/protocol'
import type { MessageV2, TaskThread } from '@hachimi/protocol'
import { conversationActions } from '../framework/sync/use-conversation.ts'

export const taskThreadStatus: Record<TaskThread['status'], string> = {
  awaiting_permission: '待确认', running: '运行中', queued: '排队中', idle: '就绪',
  completed: '已完成', cancelled: '已停止', failed: '失败', interrupted_unknown: '已中断',
}

export function repoName(cwd?: string | null) {
  return cwd?.split('/').at(-1) || cwd || '未指定目录'
}

export function TaskThreadAnchorCard({ thread }: { thread: NonNullable<MessageV2['taskThread']> }) {
  const awaiting = thread.status === 'awaiting_permission'
  const statusText = awaiting ? '待你确认 · 点击处理' : taskThreadStatus[thread.status]
  return (
    <article className="thread-anchor">
      <button type="button" className="thread-anchor-button" data-status={thread.status} title={thread.cwd ?? undefined}
        aria-label={'打开子会话 ' + thread.title} onClick={() => conversationActions.openThread(thread.sessionId)}>
        <span className="thread-anchor-heading">
          <strong>{thread.title}</strong><ArrowUpRight size={16} aria-hidden="true" />
        </span>
        {(thread.cwd || thread.branchLabel) && <span className="thread-anchor-repo">
          {thread.cwd && '📁 ' + repoName(thread.cwd)}{thread.cwd && thread.branchLabel && ' · '}
          {thread.branchLabel && '🌿 ' + thread.branchLabel}
        </span>}
        <span className="thread-anchor-status" data-status={thread.status}>
          <span className="task-thread-indicator" data-status={thread.status} aria-hidden="true" />
          <span>{statusText}{thread.statusLabel && !awaiting ? ' · ' + thread.statusLabel : ''}</span>
        </span>
        {awaiting && thread.statusLabel && <span className="thread-anchor-repo">{thread.statusLabel}</span>}
        {thread.latestPreview && <span className="thread-anchor-preview">{withoutMarkdownImages(thread.latestPreview)}</span>}
      </button>
    </article>
  )
}
