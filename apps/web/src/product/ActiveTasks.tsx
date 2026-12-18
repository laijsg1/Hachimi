import { useState } from 'react'
import { AlertCircle, ArrowUpRight, ChevronRight, Clock3, CornerDownLeft, Folder, Monitor, Square } from 'lucide-react'
import { withoutMarkdownImages } from '@hachimi/protocol'
import type { DesktopTransport, DotState, MessageV2, SupportedLocale, TaskThread, TurnV2 } from '@hachimi/protocol'
import { Drawer } from '../framework/components/Drawer.tsx'
import { useElapsed } from '../framework/components/use-elapsed.ts'
import { useAppViewport } from '../framework/components/viewport.ts'
import {
  formatElapsedDuration,
  isDefaultTaskTitle,
  isWaitingDesktopLabel,
  translateDefaultTaskTitle,
  translateProgressLabel,
  useI18n,
} from '../framework/i18n/index.ts'
import type { MessageKey } from '../framework/i18n/index.ts'
import { conversationActions, useConversation } from '../framework/sync/use-conversation.ts'
import type { useTaskPage } from '../framework/sync/use-task-page.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { formatThreadModelMeta, formatThreadStatusLabel, repoName, taskThreadStatusKeys } from './TaskThreadAnchorCard.tsx'
import { isActiveTaskThread, ThreadGroups } from './TaskThreadNavigation.tsx'
import { PixelArt } from './pixel-art/PixelArt.tsx'

export type DrawerDesktopScreen = {
  opened: boolean
  busy: boolean
  transport?: DesktopTransport
  onOpen: () => void
}

type Interactions = {
  connected: boolean
  dots: Readonly<Record<string, DotState>>
  titles: ReadonlyMap<string, string>
  onAction: (task: TurnV2, instruction?: string) => Promise<boolean>
}

const graphemeSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : undefined

function splitGraphemes(text: string): string[] {
  if (graphemeSegmenter) {
    return Array.from(graphemeSegmenter.segment(text), ({ segment }) => segment)
  }
  return Array.from(text)
}

function truncateTaskTitle(text: string, maxGraphemes = 96): string {
  const graphemes = splitGraphemes(text)
  if (graphemes.length <= maxGraphemes) return text
  return `${graphemes.slice(0, maxGraphemes - 1).join('').trimEnd()}…`
}

export function taskTitle(task: TurnV2, messages: ReadonlyMap<string, MessageV2>, locale?: SupportedLocale) {
  if (!isDefaultTaskTitle(task.title)) return task.title
  const message = messages.get(task.userMessageId)
  const firstLine = message?.text.trim().split('\n')[0]?.trim()
  return (firstLine ? truncateTaskTitle(firstLine) : undefined)
    || message?.attachments[0]?.name
    || `${translateDefaultTaskTitle(task.title, locale)} · ${task.id.slice(0, 8)}`
}

type TaskStatusKey = 'running' | 'queued' | 'waiting' | 'awaiting_permission' | 'cancelling'

function taskStatus(task: TurnV2, dot?: DotState): { key: TaskStatusKey; labelKey: MessageKey } {
  if (task.executionStatus === 'cancelling') return { key: 'cancelling', labelKey: 'tasks.status.cancelling' }
  if (task.hasPendingApproval || dot?.status === 'awaiting_permission') return { key: 'awaiting_permission', labelKey: 'tasks.status.awaitingPermission' }
  if (dot?.status === 'working' && isWaitingDesktopLabel(dot.label)) return { key: 'waiting', labelKey: 'desktop.waiting' }
  if (task.executionStatus === 'queued') return { key: 'queued', labelKey: 'tasks.status.queued' }
  return { key: 'running', labelKey: 'tasks.status.running' }
}

function TaskCapsule({ task, connected, dots, titles, onAction, now }: Interactions & { task: TurnV2; now: number }) {
  const { t, locale } = useI18n()
  const [steering, setSteering] = useState(false)
  const [instruction, setInstruction] = useState('')
  const [busy, setBusy] = useState(false)
  const dot = dots[task.id]
  const status = taskStatus(task, dot)
  const title = titles.get(task.id) ?? translateDefaultTaskTitle(task.title, locale)
  const dotLabel = dot?.status === 'working' ? translateProgressLabel(dot.label, locale) : undefined
  const elapsed = Math.max(0, now - task.startedAtMs, dot?.status === 'working' ? dot.elapsedMs : 0)
  const time = formatElapsedDuration(elapsed, locale)
  const disabled = !connected || busy || (task.source !== 'worker' && task.executionStatus === 'cancelling')

  const steerDisabled = disabled || task.executionStatus === 'cancelling'
  async function act(text?: string) {
    if (disabled || (text !== undefined && steerDisabled) || text === '') return
    setBusy(true)
    try {
      if (await onAction(task, text)) {
        setSteering(false)
        setInstruction('')
      }
    } finally { setBusy(false) }
  }

  return (
    <section className="task-capsule" aria-label={title} data-task-id={task.id} data-generation={task.generation} data-status={status.key}>
      <div className="task-capsule-head">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="task-thread-indicator" data-status={status.key} aria-hidden="true" />
          <span className="truncate text-sm font-medium text-foreground" title={title}>{title}</span>
        </div>
        <span className="task-status" data-status={status.key}>{task.executionStatus === 'queued' && <PixelArt name="loading" />}{t(status.labelKey)}</span>
      </div>
      {dotLabel && (
        <p className="task-capsule-detail truncate text-xs text-muted-foreground" title={dotLabel}>{dotLabel}</p>
      )}
      <div className="task-capsule-foot">
        <span className="task-elapsed"><Clock3 aria-hidden="true" size={13} />{time}</span>
        <div className="task-actions">
          <Button type="button" variant="ghost" size="sm" disabled={disabled}
            onClick={() => void act()}><Square aria-hidden="true" />{t('tasks.action.stop')}</Button>
          <Button type="button" variant="ghost" size="sm" aria-expanded={steering}
            disabled={steerDisabled || !['worker', 'routine'].includes(task.source)}
            onClick={() => setSteering(!steering)}><CornerDownLeft aria-hidden="true" />{t('tasks.action.steer')}</Button>
        </div>
      </div>
      {steering && (
        <form className="mt-2 flex gap-1" onSubmit={(event) => { event.preventDefault(); void act(instruction.trim()) }}>
          <input className="dot-field flex-1" aria-label={t('tasks.action.steerAria')} placeholder={t('tasks.action.steerPlaceholder')}
            value={instruction} dir="auto" maxLength={32768} disabled={steerDisabled}
            onChange={(event) => setInstruction(event.currentTarget.value)} />
          <Button type="submit" className="self-center rounded-full" disabled={steerDisabled || !instruction.trim()}>{t('tasks.action.steerSubmit')}</Button>
        </form>
      )}
    </section>
  )
}

function SubThreadCapsule({ thread, onView }: { thread: TaskThread; onView: () => void }) {
  const { t, locale, formatDate, formatTime } = useI18n()
  const { config: gatewayConfig } = useConversation()
  const awaiting = thread.status === 'awaiting_permission'
  const statusLabel = awaiting ? t('tasks.status.awaitingPermission') : t(taskThreadStatusKeys[thread.status])
  const detailText = formatThreadStatusLabel(thread.statusLabel, thread.status, t, locale)
  const previewText = thread.latestPreview
    ? withoutMarkdownImages(thread.latestPreview, t('chat.imagePlaceholder')).replace(/\s+/gu, ' ').trim()
    : undefined
  const detailLabel = detailText || previewText
  const modelMeta = formatThreadModelMeta(thread, gatewayConfig)
  const ts = thread.updatedAtMs || thread.lastActiveAtMs
  const todayText = formatDate(Date.now(), { preset: 'medium' })
  const dateText = formatDate(ts, { preset: 'medium' })
  const timeText = dateText === todayText ? formatTime(ts, { preset: 'hm-24h' }) : dateText
  const metaLabel = [thread.branchLabel ? '🌿 ' + thread.branchLabel : null, modelMeta, timeText].filter(Boolean).join(' · ')
  return (
    <section className="task-capsule" aria-label={thread.title} data-thread-id={thread.sessionId} data-status={thread.status}>
      <div className="task-capsule-head">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="task-thread-indicator" data-status={thread.status} aria-hidden="true" />
          <span className="truncate text-sm font-medium text-foreground" title={thread.title}>{thread.title}</span>
        </div>
        <span className="task-status" data-status={thread.status}>{statusLabel}</span>
      </div>
      {detailLabel && (
        <p className="task-capsule-detail truncate text-xs text-muted-foreground" title={detailLabel}>{detailLabel}</p>
      )}
      <div className="task-capsule-foot">
        <span className="task-capsule-repo" title={thread.cwd ?? metaLabel}>
          {thread.cwd && <><Folder size={12} strokeWidth={1.75} aria-hidden="true" /><span className="truncate">{repoName(thread.cwd)}</span></>}
          {metaLabel && <span className="truncate">{thread.cwd ? ' · ' + metaLabel : metaLabel}</span>}
        </span>
        <div className="task-actions">
          <Button type="button" variant="ghost" size="sm" aria-label={t('tasks.action.viewTarget', { title: thread.title })} onClick={onView}>
            <span>{t('tasks.action.view')}</span><ArrowUpRight aria-hidden="true" />
          </Button>
        </div>
      </div>
    </section>
  )
}

export function TaskDrawer({ page, onClose, interaction, messages, taskThreads = [], selectedThread, desktopScreen }: {
  page: ReturnType<typeof useTaskPage>
  onClose: () => void
  interaction: Omit<Interactions, 'titles'>
  messages: ReadonlyMap<string, MessageV2>
  taskThreads?: readonly TaskThread[]
  selectedThread?: string
  desktopScreen?: DrawerDesktopScreen
}) {
  const { t, locale } = useI18n()
  const { desktop } = useAppViewport()
  const now = useElapsed(Boolean(page.tasks?.length))
  const titles = new Map(page.tasks?.map((task) => [task.id, taskTitle(task, messages, locale)]))
  const activeThreads = taskThreads.filter(isActiveTaskThread)
  const pendingThreads = taskThreads.filter((thread) => thread.status === 'pending_start')
  const recentThreads = taskThreads.filter((thread) => !isActiveTaskThread(thread) && thread.status !== 'pending_start')
  const empty = page.tasks !== null && page.total === 0 && taskThreads.length === 0
  return (
    <Drawer title={t('tasks.drawer.title')} side="right" swipeToClose onClose={onClose}>
      <div className="drawer-sections space-y-4 px-4 pb-6">
        {!desktop && desktopScreen && (() => {
          const desktopLabel = desktopScreen.transport === 'screencast' ? t('desktop.builtinBrowser') : t('desktop.cloudDesktop')
          const desktopDesc = desktopScreen.transport === 'screencast' ? t('desktop.desc.screencast') : t('desktop.desc.vnc')
          return (
            <button
              type="button"
              className="drawer-desktop-entry"
              aria-label={desktopLabel}
              aria-expanded={desktopScreen.opened}
              disabled={desktopScreen.busy}
              onClick={() => {
                onClose()
                desktopScreen.onOpen()
              }}
            >
              <span className="drawer-desktop-icon"><Monitor size={18} strokeWidth={1.65} aria-hidden="true" /></span>
              <span className="min-w-0 flex-1 text-start" aria-hidden="true">
                <span className="block text-sm font-medium text-foreground">{desktopLabel}</span>
                <span className="block text-xs text-muted-foreground">{desktopDesc}</span>
              </span>
              <ChevronRight size={16} aria-hidden="true" className="text-muted-foreground" />
            </button>
          )
        })()}
        {page.error && <p role="alert">{t('tasks.drawer.loadFailed')} <Button variant="outline" onClick={page.retry}>{t('common.retry')}</Button></p>}
        {empty && <p className="text-sm text-muted-foreground">{t('tasks.drawer.empty')}</p>}
        {page.tasks === null && !page.error && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><PixelArt name="loading" />{t('tasks.drawer.loading')}</p>}
        {Boolean(page.tasks?.length) && (
          <section aria-label={t('tasks.drawer.backgroundSection')} className="space-y-2">
            {(activeThreads.length > 0 || pendingThreads.length > 0 || recentThreads.length > 0) && (
              <h3 className="drawer-section-title">{t('tasks.drawer.backgroundSection')}</h3>
            )}
            {page.tasks?.map((task) => (
              <TaskCapsule key={task.id} task={task} {...interaction} titles={titles} now={now} />
            ))}
            {page.lastPage > 0 && (
              <div className="flex justify-between">
                <Button variant="ghost" disabled={page.currentPage === 0 || !page.connected} onClick={page.previous}>{t('common.previousPage')}</Button>
                <Button variant="ghost" disabled={page.currentPage >= page.lastPage || !page.connected} onClick={page.next}>{t('common.nextPage')}</Button>
              </div>
            )}
          </section>
        )}
        {activeThreads.length > 0 && (
          <section aria-label={t('tasks.drawer.activeThreads')} className="space-y-2">
            <h3 className="drawer-section-title">{t('tasks.drawer.activeThreads')}</h3>
            {activeThreads.map((thread) => (
              <SubThreadCapsule key={thread.sessionId} thread={thread} onView={() => {
                onClose()
                conversationActions.openThread(thread.sessionId)
              }} />
            ))}
          </section>
        )}
        {pendingThreads.length > 0 && (
          <section aria-label={t('tasks.drawer.pendingThreads')} className="space-y-2">
            <h3 className="drawer-section-title">{t('tasks.drawer.pendingThreads')}</h3>
            {pendingThreads.map((thread) => (
              <SubThreadCapsule key={thread.sessionId} thread={thread} onView={() => {
                onClose()
                conversationActions.openThread(thread.sessionId)
              }} />
            ))}
          </section>
        )}
        {recentThreads.length > 0 && (
          <section aria-label={t('tasks.drawer.recentThreads')} className="space-y-2">
            <h3 className="drawer-section-title">{t('tasks.drawer.recentThreads')}</h3>
            <ThreadGroups threads={recentThreads} current={selectedThread} variant="drawer" onClose={onClose} />
          </section>
        )}
      </div>
    </Drawer>
  )
}

export function ActiveTasks({ count, awaitingCount = 0, running, open, onOpen, compact }: {
  count: number
  awaitingCount?: number
  running: boolean
  open: boolean
  onOpen: () => void
  compact?: boolean
}) {
  const { t } = useI18n()
  if (!count) return null
  const awaiting = awaitingCount > 0
  const mixed = awaiting && count > awaitingCount
  const ariaLabel = awaiting
    ? (mixed
        ? t('chat.header.awaitingMixedLabel', { awaiting: awaitingCount, count })
        : awaitingCount > 1
          ? t('chat.header.awaitingCountLabel', { count: awaitingCount })
          : t('chat.header.awaitingLabel'))
    : (count > 1 ? t('tasks.bar.countLabel', { count }) : t('tasks.bar.label'))
  return (
    <Button type="button" variant="ghost" className="header-connect task-bar"
      data-status={awaiting ? 'awaiting_permission' : undefined}
      aria-haspopup="dialog" aria-label={ariaLabel} aria-expanded={open} onClick={onOpen}>
      {awaiting
        ? <AlertCircle size={14} strokeWidth={1.75} aria-hidden="true" />
        : <PixelArt name={running ? 'working' : 'loading'} />}
      {!compact && <span>{t(awaiting ? 'chat.header.awaitingPermission' : 'tasks.bar.label')}</span>}
      {(compact || count > 1) && (
        <span className="task-count tabular-nums">
          {mixed && !compact ? `${awaitingCount}/${count}` : count}
        </span>
      )}
      {!compact && <ChevronRight aria-hidden="true" />}
    </Button>
  )
}
