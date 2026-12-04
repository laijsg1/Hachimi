import type { MessageV2, TaskThread } from '@hachimi/protocol'

type Anchor = NonNullable<MessageV2['taskThread']>
const keepAliveMs = 7 * 86_400_000
const liveRank: Partial<Record<TaskThread['status'], number>> = {
  awaiting_permission: 0,
  running: 1,
  queued: 2,
  pending_start: 3,
}
const rank = (status: TaskThread['status']) => liveRank[status] ?? 4

export function createTaskThreadDirectory(signal: AbortSignal, publish: () => void) {
  const threads = new Map<string, TaskThread>()
  const activeIds = new Map<string, number>()
  let revision = 0
  const anchors = new Map<string, Anchor>()
  let directories: string[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let projected: readonly MessageV2[] | undefined
  let previous: readonly MessageV2[] | undefined

  function updateAnchor(id: string, anchor: Anchor) {
    if ((anchors.get(id)?.version ?? 0) > anchor.version) return
    anchors.set(id, anchor)
    projected = undefined
  }

  function active() {
    const cutoff = Date.now() - keepAliveMs
    return [...threads.values()].filter((thread) => activeIds.has(thread.sessionId) && (thread.lastActiveAtMs > cutoff || rank(thread.status) < 4))
      .sort((a, b) => rank(a.status) - rank(b.status) || b.lastActiveAtMs - a.lastActiveAtMs || a.sessionId.localeCompare(b.sessionId))
  }

  function schedule() {
    clearTimeout(timer)
    const next = Math.min(...active().filter(({ status }) => rank(status) === 4).map(({ lastActiveAtMs }) => lastActiveAtMs + keepAliveMs))
    if (Number.isFinite(next)) timer = setTimeout(() => { schedule(); publish() }, Math.max(1, next - Date.now()))
  }

  signal.addEventListener('abort', () => clearTimeout(timer), { once: true })

  function update(thread: TaskThread, observed: number) {
    if ((threads.get(thread.sessionId)?.version ?? 0) > thread.version) return
    const { anchorMessageId, createdAtMs: _created, updatedAtMs: _updated, ...metadata } = thread
    threads.set(thread.sessionId, thread)
    activeIds.set(thread.sessionId, observed)
    updateAnchor(anchorMessageId, metadata)
    if (thread.cwd) directories = [thread.cwd, ...directories.filter((cwd) => cwd !== thread.cwd)].slice(0, 20)
    schedule()
  }

  return {
    revision: () => revision,
    update(thread: TaskThread) { update(thread, ++revision) },
    active,
    get: (id: string) => threads.get(id),
    directories: () => directories,
    hydrate(items: TaskThread[], recent: string[], atRequest: number) {
      const offered = new Set(items.map(({ sessionId }) => sessionId))
      for (const [id, observed] of activeIds) if (observed <= atRequest && !offered.has(id)) activeIds.delete(id)
      for (const thread of items) {
        const observed = activeIds.get(thread.sessionId)
        if (observed === undefined || observed <= atRequest) update(thread, atRequest)
      }
      directories = revision === atRequest ? recent : [...new Set([...directories, ...recent])].slice(0, 20)
      schedule()
    },
    readAnchors(messages: readonly MessageV2[]) {
      for (const { id, taskThread } of messages) if (taskThread) updateAnchor(id, taskThread)
    },
    project(messages: readonly MessageV2[]) {
      if (projected && previous === messages) return projected
      previous = messages
      projected = messages.map((message) => {
        const meta = anchors.get(message.id)
        return message.taskThread && meta && meta.sessionId === message.taskThread.sessionId && meta.version >= message.taskThread.version
          ? { ...message, taskThread: meta } : message
      })
      return projected
    },
  }
}
