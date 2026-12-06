import { useState } from 'react'
import { ArrowUpRight } from 'lucide-react'
import { withoutMarkdownImages } from '@hachimi/protocol'
import type { MessageV2, TaskThread } from '@hachimi/protocol'
import { t as globalT, translateProgressLabel, useI18n } from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import { conversationActions, useConversation } from '../framework/sync/use-conversation.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { ConfigPills, resolveThoughtOptions } from './WorkbenchComposer.tsx'

export const taskThreadStatusKeys: Record<TaskThread['status'], MessageKey> = {
  pending_start: 'tasks.threadStatus.pendingStart',
  awaiting_permission: 'tasks.threadStatus.awaitingPermission',
  running: 'tasks.threadStatus.running',
  queued: 'tasks.threadStatus.queued',
  idle: 'tasks.threadStatus.idle',
  completed: 'tasks.threadStatus.completed',
  cancelled: 'tasks.threadStatus.cancelled',
  failed: 'tasks.threadStatus.failed',
  interrupted_unknown: 'tasks.threadStatus.interruptedUnknown',
}

export function repoName(cwd?: string | null, fallback?: string) {
  return cwd?.split('/').at(-1) || cwd || fallback || globalT('tasks.thread.unspecifiedDirectory')
}

export function TaskThreadAnchorCard({ thread }: { thread: NonNullable<MessageV2['taskThread']> }) {
  const { t, locale } = useI18n()
  const { status, config: gatewayConfig, modelCapabilities } = useConversation()
  const [busy, setBusy] = useState<'config' | 'start' | 'dismiss' | null>(null)
  const connected = status === 'connected'
  const awaiting = thread.status === 'awaiting_permission'
  const pending = thread.launchState === 'pending'
  const statusText = awaiting ? t('tasks.thread.awaitingAction') : t(taskThreadStatusKeys[thread.status])
  const statusLabel = thread.statusLabel ? translateProgressLabel(thread.statusLabel, locale) : undefined
  const pinnedModelName = thread.launchState === 'started' && thread.config.routingMode === 'pinned' && thread.config.model
    ? (gatewayConfig?.modelConfig?.options.find(({ value }) => value === thread.config.model)?.name ?? thread.config.model)
    : null
  const modelMeta = pinnedModelName
    ? pinnedModelName + (thread.config.thoughtLevel ? ' · ' + thread.config.thoughtLevel : '')
    : null

  return (
    <article className="thread-anchor">
      <div className="thread-anchor-card" data-status={thread.status}>
        <button type="button" className="thread-anchor-button" data-status={thread.status} title={thread.cwd ?? undefined}
          aria-label={t('tasks.thread.openAria', { title: thread.title })} onClick={() => conversationActions.openThread(thread.sessionId)}>
          <span className="thread-anchor-heading">
            <strong>{thread.title}</strong><ArrowUpRight size={16} aria-hidden="true" />
          </span>
          {(thread.cwd || thread.branchLabel || modelMeta) && <span className="thread-anchor-repo">
            {thread.cwd && '📁 ' + repoName(thread.cwd)}
            {thread.cwd && thread.branchLabel && ' · '}
            {thread.branchLabel && '🌿 ' + thread.branchLabel}
            {(thread.cwd || thread.branchLabel) && modelMeta && ' · '}
            {modelMeta}
          </span>}
          <span className="thread-anchor-status" data-status={thread.status}>
            <span className="task-thread-indicator" data-status={thread.status} aria-hidden="true" />
            <span>{statusText}{statusLabel && !awaiting ? ' · ' + statusLabel : ''}</span>
          </span>
          {awaiting && statusLabel && <span className="thread-anchor-repo">{statusLabel}</span>}
          {thread.latestPreview && <span className="thread-anchor-preview">{withoutMarkdownImages(thread.latestPreview, t('chat.imagePlaceholder'))}</span>}
        </button>
        {pending && (
          <div className="thread-anchor-footer">
            {gatewayConfig && (
              <ConfigPills
                compact
                value={thread.config}
                modelConfig={gatewayConfig.modelConfig}
                thoughtOptions={resolveThoughtOptions(thread.config, gatewayConfig, modelCapabilities)}
                disabled={!connected || busy !== null}
                onChange={async (patch) => {
                  setBusy('config')
                  try { await conversationActions.patchThreadConfig(thread.sessionId, patch) }
                  finally { setBusy(null) }
                }}
              />
            )}
            <div className="thread-anchor-actions">
              <Button type="button" variant="ghost" size="sm" className="h-8 rounded-full px-3 text-xs"
                disabled={!connected || busy !== null}
                onClick={async () => {
                  setBusy('dismiss')
                  try { await conversationActions.dismissThread(thread.sessionId) }
                  finally { setBusy(null) }
                }}>
                {t('common.cancel')}
              </Button>
              <Button type="button" size="sm" className="h-8 rounded-full px-3.5 text-xs"
                disabled={!connected || busy !== null}
                onClick={async () => {
                  setBusy('start')
                  try {
                    await conversationActions.startThread(thread.sessionId)
                  } finally { setBusy(null) }
                }}>
                {busy === 'start' ? t('chat.session.starting') : t('chat.session.startCollaboration')}
              </Button>
            </div>
          </div>
        )}
      </div>
    </article>
  )
}
