import { ArrowUpRight } from 'lucide-react'
import type { MessageV2, TaskThreadCheckinCategory } from '@hachimi/protocol'
import { translateCheckinSummary, useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'

const categoryKeys: Record<TaskThreadCheckinCategory, MessageKey> = {
  blocker: 'tasks.checkin.category.blocker',
  decision: 'tasks.checkin.category.decision',
  question: 'tasks.checkin.category.question',
  milestone: 'tasks.checkin.category.milestone',
}

function resolvedLabelKey(checkin: NonNullable<MessageV2['threadCheckin']>): MessageKey {
  if (!checkin.resolvedAtMs) return 'tasks.checkin.status.pending'
  if (checkin.resolvedReason === 'viewed') return 'tasks.checkin.status.viewed'
  if (checkin.resolvedReason === 'cancelled') return 'tasks.checkin.status.cancelled'
  return 'tasks.checkin.status.handled'
}

export function TaskThreadCheckinCard({ checkin }: { checkin: NonNullable<MessageV2['threadCheckin']> }) {
  const { t, locale } = useI18n()
  const pending = !checkin.resolvedAtMs
  const statusText = t(resolvedLabelKey(checkin))

  return (
    <article className="thread-anchor thread-checkin">
      <div className="thread-anchor-card thread-checkin-card" data-category={checkin.category} data-resolved={pending ? 'false' : 'true'}>
        <button
          type="button"
          className="thread-anchor-button"
          aria-label={t('tasks.thread.viewAria', { title: checkin.threadTitle })}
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
              {t(categoryKeys[checkin.category])}
            </span>
            <span className="thread-checkin-status" data-resolved={pending ? 'false' : 'true'}>
              {statusText}
            </span>
          </span>
          <span className="thread-anchor-preview">{translateCheckinSummary(checkin.summary, locale)}</span>
        </button>
      </div>
    </article>
  )
}
