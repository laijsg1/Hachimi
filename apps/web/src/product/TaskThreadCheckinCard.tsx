import { ArrowUpRight } from 'lucide-react'
import type { MessageV2, TaskThreadCheckinCategory } from '@hachimi/protocol'
import { conversationActions } from '../framework/sync/use-conversation.ts'

const categoryLabels: Record<TaskThreadCheckinCategory, string> = {
  blocker: '阻塞需处理',
  decision: '待你拍板',
  question: '待你回答',
  milestone: '阶段成果待验收',
}

function resolvedLabel(checkin: NonNullable<MessageV2['threadCheckin']>) {
  if (!checkin.resolvedAtMs) return '待处理'
  if (checkin.resolvedReason === 'viewed') return '已查看'
  if (checkin.resolvedReason === 'cancelled') return '已取消'
  return '已处理'
}

export function TaskThreadCheckinCard({ checkin }: { checkin: NonNullable<MessageV2['threadCheckin']> }) {
  const pending = !checkin.resolvedAtMs
  const statusText = resolvedLabel(checkin)

  return (
    <article className="thread-anchor thread-checkin">
      <div className="thread-anchor-card thread-checkin-card" data-category={checkin.category} data-resolved={pending ? 'false' : 'true'}>
        <button
          type="button"
          className="thread-anchor-button"
          aria-label={'查看子会话 ' + checkin.threadTitle}
          onClick={() => conversationActions.openThread(checkin.threadSessionId)}
        >
          <span className="thread-anchor-heading">
            <strong>{checkin.threadTitle}</strong>
            <ArrowUpRight size={16} aria-hidden="true" />
          </span>
          {(checkin.repoName || checkin.branchLabel) && (
            <span className="thread-anchor-repo">
              {checkin.repoName && '📁 ' + checkin.repoName}
              {checkin.repoName && checkin.branchLabel && ' · '}
              {checkin.branchLabel && '🌿 ' + checkin.branchLabel}
            </span>
          )}
          <span className="thread-checkin-badges">
            <span className="thread-checkin-category" data-category={checkin.category} data-resolved={pending ? 'false' : 'true'}>
              {categoryLabels[checkin.category]}
            </span>
            <span className="thread-checkin-status" data-resolved={pending ? 'false' : 'true'}>
              {statusText}
            </span>
          </span>
          <span className="thread-anchor-preview">{checkin.summary}</span>
        </button>
      </div>
    </article>
  )
}
