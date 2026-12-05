import { useState } from 'react'
import { ArrowUpRight, ChevronRight, Clock3, CornerDownLeft, Folder, Monitor, Square } from 'lucide-react'
import type { DesktopTransport, DotState, MessageV2, TaskThread, TurnV2 } from '@hachimi/protocol'
import { Drawer } from '../framework/components/Drawer.tsx'
import { useElapsed } from '../framework/components/use-elapsed.ts'
import { useAppViewport } from '../framework/components/viewport.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import type { useTaskPage } from '../framework/sync/use-task-page.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { repoName, taskThreadStatus } from './TaskThreadAnchorCard.tsx'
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

export function taskTitle(task: TurnV2, messages: ReadonlyMap<string, MessageV2>) {
  if (task.title !== '后台任务' && task.title !== '请求' && task.title !== '新任务') return task.title
  const message = messages.get(task.userMessageId)
  return message?.text.trim().split('\n')[0]?.slice(0, 64) || message?.attachments[0]?.name || task.title + ' · ' + task.id.slice(0, 8)
}

type TaskStatusKey = 'running' | 'queued' | 'waiting' | 'awaiting_permission' | 'cancelling'

function taskStatus(task: TurnV2, dot?: DotState): { key: TaskStatusKey; label: string } {
  if (task.executionStatus === 'cancelling') return { key: 'cancelling', label: '取消中' }
  if (task.hasPendingApproval || dot?.status === 'awaiting_permission') return { key: 'awaiting_permission', label: '待确认' }
  if (dot?.status === 'working' && dot.label.includes('等待云电脑')) return { key: 'waiting', label: '等待云电脑' }
  if (task.executionStatus === 'queued') return { key: 'queued', label: '排队中' }
  return { key: 'running', label: '执行中' }
}

function TaskCapsule({ task, connected, dots, titles, onAction, now }: Interactions & { task: TurnV2; now: number }) {
  const [steering, setSteering] = useState(false)
  const [instruction, setInstruction] = useState('')
  const [busy, setBusy] = useState(false)
  const dot = dots[task.id]
  const status = taskStatus(task, dot)
  const title = titles.get(task.id) ?? task.title
  const elapsed = Math.max(0, now - task.startedAtMs, dot?.status === 'working' ? dot.elapsedMs : 0)
  const seconds = Math.floor(elapsed / 1000)
  const time = seconds >= 60 ? Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒' : seconds + ' 秒'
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
        <span className="task-status" data-status={status.key}>{task.executionStatus === 'queued' && <PixelArt name="loading" />}{status.label}</span>
      </div>
      {dot?.status === 'working' && (
        <p className="task-capsule-detail truncate text-xs text-muted-foreground" title={dot.label}>{dot.label}</p>
      )}
      <div className="task-capsule-foot">
        <span className="task-elapsed"><Clock3 aria-hidden="true" size={13} />{time}</span>
        <div className="task-actions">
          <Button type="button" variant="ghost" size="sm" disabled={disabled}
            onClick={() => void act()}><Square aria-hidden="true" />停止</Button>
          <Button type="button" variant="ghost" size="sm" aria-expanded={steering}
            disabled={steerDisabled || !['worker', 'routine'].includes(task.source)}
            onClick={() => setSteering(!steering)}><CornerDownLeft aria-hidden="true" />插话</Button>
        </div>
      </div>
      {steering && (
        <form className="mt-2 flex gap-1" onSubmit={(event) => { event.preventDefault(); void act(instruction.trim()) }}>
          <input className="dot-field flex-1" aria-label="插话内容" placeholder="告诉这个任务接下来做什么"
            value={instruction} dir="auto" maxLength={32768} disabled={steerDisabled}
            onChange={(event) => setInstruction(event.currentTarget.value)} />
          <Button type="submit" className="self-center rounded-full" disabled={steerDisabled || !instruction.trim()}>提交插话</Button>
        </form>
      )}
    </section>
  )
}

function SubThreadCapsule({ thread, onView }: { thread: TaskThread; onView: () => void }) {
  const awaiting = thread.status === 'awaiting_permission'
  const statusLabel = awaiting ? '待确认' : taskThreadStatus[thread.status]
  return (
    <section className="task-capsule" aria-label={thread.title} data-thread-id={thread.sessionId} data-status={thread.status}>
      <div className="task-capsule-head">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="task-thread-indicator" data-status={thread.status} aria-hidden="true" />
          <span className="truncate text-sm font-medium text-foreground" title={thread.title}>{thread.title}</span>
        </div>
        <span className="task-status" data-status={thread.status}>{statusLabel}</span>
      </div>
      {thread.statusLabel && (
        <p className="task-capsule-detail truncate text-xs text-muted-foreground" title={thread.statusLabel}>{thread.statusLabel}</p>
      )}
      <div className="task-capsule-foot">
        {thread.cwd
          ? <span className="task-capsule-repo" title={thread.cwd}><Folder size={12} strokeWidth={1.75} aria-hidden="true" /><span className="truncate">{repoName(thread.cwd)}</span></span>
          : <span />}
        <div className="task-actions">
          <Button type="button" variant="ghost" size="sm" aria-label={'查看 ' + thread.title} onClick={onView}>
            <span>查看</span><ArrowUpRight aria-hidden="true" />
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
  const { desktop } = useAppViewport()
  const now = useElapsed(Boolean(page.tasks?.length))
  const titles = new Map(page.tasks?.map((task) => [task.id, taskTitle(task, messages)]))
  const activeThreads = taskThreads.filter(isActiveTaskThread)
  const pendingThreads = taskThreads.filter((thread) => thread.status === 'pending_start')
  const recentThreads = taskThreads.filter((thread) => !isActiveTaskThread(thread) && thread.status !== 'pending_start')
  const empty = page.tasks !== null && page.total === 0 && taskThreads.length === 0
  return (
    <Drawer title="任务与子会话" side="right" swipeToClose onClose={onClose}>
      <div className="drawer-sections space-y-4 px-4 pb-6">
        {!desktop && desktopScreen && (() => {
          const desktopLabel = desktopScreen.transport === 'screencast' ? '内置浏览器' : '云电脑'
          const desktopDesc = desktopScreen.transport === 'screencast' ? '查看或接管内置浏览器' : '查看或接管远程桌面'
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
        {page.error && <p role="alert">无法读取后台任务 <Button variant="outline" onClick={page.retry}>重试</Button></p>}
        {empty && <p className="text-sm text-muted-foreground">当前没有后台任务或子会话</p>}
        {page.tasks === null && !page.error && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><PixelArt name="loading" />正在读取后台任务…</p>}
        {Boolean(page.tasks?.length) && (
          <section aria-label="后台任务" className="space-y-2">
            {(activeThreads.length > 0 || pendingThreads.length > 0 || recentThreads.length > 0) && (
              <h3 className="drawer-section-title">后台任务</h3>
            )}
            {page.tasks?.map((task) => (
              <TaskCapsule key={task.id} task={task} {...interaction} titles={titles} now={now} />
            ))}
            {page.lastPage > 0 && (
              <div className="flex justify-between">
                <Button variant="ghost" disabled={page.currentPage === 0 || !page.connected} onClick={page.previous}>上一页</Button>
                <Button variant="ghost" disabled={page.currentPage >= page.lastPage || !page.connected} onClick={page.next}>下一页</Button>
              </div>
            )}
          </section>
        )}
        {activeThreads.length > 0 && (
          <section aria-label="进行中子会话" className="space-y-2">
            <h3 className="drawer-section-title">进行中子会话</h3>
            {activeThreads.map((thread) => (
              <SubThreadCapsule key={thread.sessionId} thread={thread} onView={() => {
                onClose()
                conversationActions.openThread(thread.sessionId)
              }} />
            ))}
          </section>
        )}
        {pendingThreads.length > 0 && (
          <section aria-label="待启动子会话" className="space-y-2">
            <h3 className="drawer-section-title">待启动子会话</h3>
            {pendingThreads.map((thread) => (
              <SubThreadCapsule key={thread.sessionId} thread={thread} onView={() => {
                onClose()
                conversationActions.openThread(thread.sessionId)
              }} />
            ))}
          </section>
        )}
        {recentThreads.length > 0 && (
          <section aria-label="近期子会话" className="space-y-2">
            <h3 className="drawer-section-title">近期子会话</h3>
            <ThreadGroups threads={recentThreads} current={selectedThread} variant="drawer" onClose={onClose} />
          </section>
        )}
      </div>
    </Drawer>
  )
}

export function ActiveTasks({ count, running, open, onOpen, compact }: {
  count: number
  running: boolean
  open: boolean
  onOpen: () => void
  compact?: boolean
}) {
  if (!count) return null
  return (
    <Button type="button" variant="ghost" className="header-connect task-bar" aria-haspopup="dialog"
      aria-label={count > 1 ? '后台进行中，' + count + ' 项' : '后台进行中'}
      aria-expanded={open} onClick={onOpen}>
      <PixelArt name={running ? 'working' : 'loading'} />
      {!compact && <span>后台进行中</span>}
      {(compact || count > 1) && <span className="task-count tabular-nums">{count}</span>}
      {!compact && <ChevronRight aria-hidden="true" />}
    </Button>
  )
}
