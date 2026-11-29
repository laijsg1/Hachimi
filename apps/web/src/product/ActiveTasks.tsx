import { useState } from 'react'
import { ArrowUpRight, ChevronRight, Clock3, CornerDownLeft, Square } from 'lucide-react'
import type { DotState, MessageV2, TaskThread, TurnV2 } from '@hachimi/protocol'
import { Drawer } from '../framework/components/Drawer.tsx'
import { useElapsed } from '../framework/components/use-elapsed.ts'
import { conversationActions } from '../framework/sync/use-conversation.ts'
import { useTaskPage } from '../framework/sync/use-task-page.ts'
import { Button } from '../framework/vendor/ui/button.tsx'
import { repoName, taskThreadStatus } from './TaskThreadAnchorCard.tsx'
import { isActiveTaskThread, ThreadGroups } from './TaskThreadNavigation.tsx'
import { PixelArt } from './pixel-art/PixelArt.tsx'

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

function taskStatus(task: TurnV2, dot?: DotState) {
  if (task.executionStatus === 'cancelling') return '取消中'
  if (task.hasPendingApproval || dot?.status === 'awaiting_permission') return '待确认'
  if (dot?.status === 'working' && dot.label.includes('等待云电脑')) return '等待云电脑'
  return task.executionStatus === 'queued' ? '排队中' : '执行中'
}

function TaskCapsule({ task, connected, dots, titles, onAction, now }: Interactions & { task: TurnV2; now: number }) {
  const [steering, setSteering] = useState(false)
  const [instruction, setInstruction] = useState('')
  const [busy, setBusy] = useState(false)
  const dot = dots[task.id]
  const title = titles.get(task.id) ?? task.title
  const elapsed = Math.max(0, now - task.startedAtMs, dot?.status === 'working' ? dot.elapsedMs : 0)
  const seconds = Math.floor(elapsed / 1000)
  const time = seconds >= 60 ? Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒' : seconds + ' 秒'
  const disabled = !connected || busy || task.executionStatus === 'cancelling'

  async function act(text?: string) {
    if (disabled || text === '') return
    setBusy(true)
    try {
      if (await onAction(task, text)) {
        setSteering(false)
        setInstruction('')
      }
    } finally { setBusy(false) }
  }

  return (
    <section className="task-capsule" aria-label={title} data-task-id={task.id} data-generation={task.generation}>
      <div className="task-capsule-summary">
        <span className="truncate font-medium" title={title}>{title}</span>
        <span className="task-status">{task.executionStatus === 'queued' && <PixelArt name="loading" />}{taskStatus(task, dot)}</span>
        <span className="task-elapsed"><Clock3 aria-hidden="true" size={13} />{time}</span>
        <div className="task-actions">
          <Button type="button" variant="ghost" size="sm" disabled={disabled}
            onClick={() => void act()}><Square aria-hidden="true" />停止</Button>
          <Button type="button" variant="ghost" size="sm" aria-expanded={steering}
            disabled={disabled || !['worker', 'routine'].includes(task.source)}
            onClick={() => setSteering(!steering)}><CornerDownLeft aria-hidden="true" />插话</Button>
        </div>
      </div>
      {dot?.status === 'working' && (
        <p className="truncate px-1 text-xs text-muted-foreground" title={dot.label}>{dot.label}</p>
      )}
      {steering && (
        <form className="flex gap-1" onSubmit={(event) => { event.preventDefault(); void act(instruction.trim()) }}>
          <input className="dot-field flex-1" aria-label="插话内容" placeholder="告诉这个任务接下来做什么"
            value={instruction} dir="auto" maxLength={32768} disabled={disabled}
            onChange={(event) => setInstruction(event.currentTarget.value)} />
          <Button type="submit" className="self-center rounded-full" disabled={disabled || !instruction.trim()}>提交插话</Button>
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
      <div className="task-capsule-summary">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="task-thread-indicator" data-status={thread.status} aria-hidden="true" />
          <span className="truncate font-medium" title={thread.title}>{thread.title}</span>
          {thread.cwd && <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline" title={thread.cwd}>· {repoName(thread.cwd)}</span>}
        </div>
        <span className="task-status" data-status={thread.status}>{statusLabel}</span>
        <span />
        <div className="task-actions">
          <Button type="button" variant="ghost" size="sm" aria-label={'查看 ' + thread.title} onClick={onView}>
            <span>查看</span><ArrowUpRight aria-hidden="true" />
          </Button>
        </div>
      </div>
      {thread.statusLabel && (
        <p className="truncate px-1 text-xs text-muted-foreground" title={thread.statusLabel}>{thread.statusLabel}</p>
      )}
    </section>
  )
}

export function TaskDrawer({ onClose, interaction, messages, sessionId, taskThreads = [], selectedThread }: {
  onClose: () => void
  sessionId?: string
  interaction: Interactions
  messages: ReadonlyMap<string, MessageV2>
  taskThreads?: readonly TaskThread[]
  selectedThread?: string
}) {
  const page = useTaskPage(sessionId)
  const now = useElapsed(Boolean(page.tasks?.length))
  const titles = new Map(page.tasks?.map((task) => [task.id, taskTitle(task, messages)]))
  const activeThreads = sessionId ? [] : taskThreads.filter(isActiveTaskThread)
  const recentThreads = sessionId ? [] : taskThreads.filter((thread) => !isActiveTaskThread(thread))
  const empty = page.tasks?.length === 0 && activeThreads.length === 0 && recentThreads.length === 0
  return (
    <Drawer title="任务与子会话" side="right" onClose={onClose}>
      <div className="space-y-4 px-4 pb-4">
        {page.error && <p role="alert">无法读取后台任务 <Button variant="outline" onClick={page.retry}>重试</Button></p>}
        {empty && <p className="text-sm text-muted-foreground">当前没有后台任务或子会话</p>}
        {page.tasks === null && !page.error && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><PixelArt name="loading" />正在读取后台任务…</p>}
        {Boolean(page.tasks?.length) && (
          <section aria-label="后台任务" className="space-y-2">
            {(activeThreads.length > 0 || recentThreads.length > 0) && (
              <h3 className="text-xs font-semibold text-muted-foreground">后台任务</h3>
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
            <h3 className="text-xs font-semibold text-muted-foreground">进行中子会话</h3>
            {activeThreads.map((thread) => (
              <SubThreadCapsule key={thread.sessionId} thread={thread} onView={() => {
                onClose()
                conversationActions.openThread(thread.sessionId)
              }} />
            ))}
          </section>
        )}
        {recentThreads.length > 0 && (
          <section aria-label="近期子会话" className="space-y-2">
            <h3 className="text-xs font-semibold text-muted-foreground">近期子会话</h3>
            <ThreadGroups threads={recentThreads} current={selectedThread} onClose={onClose} />
          </section>
        )}
      </div>
    </Drawer>
  )
}

export function ActiveTasks({
  tasks, total, taskThreads = [], messages, sessionId, drawerOpen, onDrawerOpenChange, ...interaction
}: Interactions & {
  tasks: readonly TurnV2[]
  total: number
  taskThreads?: readonly TaskThread[]
  sessionId?: string
  messages: ReadonlyMap<string, MessageV2>
  drawerOpen?: boolean
  onDrawerOpenChange?: (open: boolean) => void
}) {
  const [localOpen, setLocalOpen] = useState(false)
  const open = drawerOpen ?? localOpen
  const setOpen = onDrawerOpenChange ?? setLocalOpen
  const activeThreads = sessionId ? [] : taskThreads.filter(isActiveTaskThread)
  const now = useElapsed(Boolean(tasks.length))
  const totalCount = total + activeThreads.length
  if (tasks.length === 0 && activeThreads.length === 0) return null
  return (
    <section aria-label="后台进行中" className="task-bar">
      <div className="task-bar-inner">
        <div className="flex items-center justify-between px-1">
          <h2 className="flex items-center gap-2 text-xs font-semibold text-muted-foreground">
            {(tasks.some((task) => task.executionStatus === 'running') || activeThreads.some((thread) => thread.status === 'running')) && <PixelArt name="working" />}
            后台进行中
          </h2>
          <Button type="button" variant="ghost" size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>
            查看全部 {totalCount} 项 <ChevronRight aria-hidden="true" />
          </Button>
        </div>
        <div className="task-list">
          {tasks.slice(0, 5).map((task) => <TaskCapsule key={task.id} task={task} now={now} {...interaction} />)}
          {activeThreads.slice(0, 5).map((thread) => (
            <SubThreadCapsule key={thread.sessionId} thread={thread} onView={() => conversationActions.openThread(thread.sessionId)} />
          ))}
        </div>
      </div>
      {drawerOpen === undefined && open && (
        <TaskDrawer sessionId={sessionId} taskThreads={taskThreads} onClose={() => setOpen(false)} interaction={interaction} messages={messages} />
      )}
    </section>
  )
}
