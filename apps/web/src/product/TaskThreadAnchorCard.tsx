import { useState } from 'react'
import { ArrowUpRight } from 'lucide-react'
import { withoutMarkdownImages } from '@hachimi/protocol'
import type { MessageV2, SessionConfig, SupportedLocale, TaskThread } from '@hachimi/protocol'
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

const staleExecutionProgressLabels = new Set([
  '正在执行终端命令检查状态。',
  '正在后台处理…',
  '正在后台处理中…',
  '正在调用工作台工具。',
  '正在调用外部应用工具。',
  '正在调度子代理协作处理。',
  '正在查阅网页与资料…',
  '正在整理报告…',
  '正在读取工作区文件整理内容。',
  '正在整理并写入报告文件。',
  '正在检索网页资料。',
  '正在读取网页内容。',
  '正在云电脑浏览器打开目标网站。',
  '正在查看网页结构并操作页面元素。',
  '正在截取云电脑浏览器画面。',
  '正在移动工作区文件。',
  '正在删除工作区文件。',
  '已完成检索，正在逐条核对内容。',
  '已核对资料，正在整理报告。',
  '目标网站已打开，正在操作页面。',
])

export function formatThreadStatusLabel(
  raw: string | null | undefined,
  status: TaskThread['status'] | undefined,
  t: ReturnType<typeof useI18n>['t'],
  locale: SupportedLocale,
): string | undefined {
  if (!raw) return undefined
  if (status === 'awaiting_permission' && (staleExecutionProgressLabels.has(raw) || /^正在调用 .+ 工具。$/u.test(raw))) {
    return undefined
  }
  if (raw === '正在调用工作台工具。') return t('chat.progress.workbenchTool')
  if (raw === '正在调用外部应用工具。') return t('chat.progress.externalTool')
  if (raw === '正在调度子代理协作处理。') return t('chat.progress.subagent')
  const appMatch = /^正在调用 (.+) 工具。$/u.exec(raw)
  if (appMatch) {
    const app = appMatch[1] === '日历' ? t('chat.progress.calendar') : appMatch[1]!
    return t('chat.progress.appTool', { app })
  }
  return translateProgressLabel(raw, locale)
}

export function formatThreadModelMeta(
  thread: Pick<NonNullable<MessageV2['taskThread']>, 'launchState' | 'config'>,
  gatewayConfig: SessionConfig | null | undefined,
): string | null {
  if (thread.launchState !== 'started' || thread.config.routingMode !== 'pinned' || !thread.config.model) return null
  const modelName = gatewayConfig?.modelConfig?.options.find(({ value }) => value === thread.config.model)?.name
    ?? thread.config.model
  return modelName + (thread.config.thoughtLevel ? ' · ' + thread.config.thoughtLevel : '')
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
  const statusLabel = formatThreadStatusLabel(thread.statusLabel, thread.status, t, locale)
  const modelMeta = formatThreadModelMeta(thread, gatewayConfig)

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
