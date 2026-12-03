import type { MessageV2 } from '@hachimi/protocol'

export type ThreadPreview = { text: string; userMessageId: string; title: string }

type Row = { message: MessageV2 } | { turnId: string; text?: string; title?: string }

// Keep the synchronization cursor chronological. Only the visible chat is grouped by request.
export function threadRows(messages: readonly MessageV2[], previews: Readonly<Record<string, ThreadPreview>>,
  waiting: readonly { id: string; userMessageId: string; title: string }[]) {
  const groups = new Map<string, Row[]>()
  const first: Row[] = []
  let current = first
  for (const message of messages) {
    if (message.role === 'user') {
      current = []
      groups.set(message.id, current)
    }
    const target = message.role !== 'user' && message.replyTo ? groups.get(message.replyTo.id) : undefined
    const group = target ?? current
    group.push({ message })
  }
  for (const [turnId, preview] of Object.entries(previews)) {
    if (!preview.text) continue
    const group = groups.get(preview.userMessageId)
    const destination = group ?? current
    destination.push({ turnId, text: preview.text, title: group ? undefined : preview.title })
  }
  for (const task of waiting) {
    const group = groups.get(task.userMessageId)
    const destination = group ?? current
    destination.push({ turnId: task.id, title: group ? undefined : task.title })
  }
  return first.concat(...groups.values())
}
