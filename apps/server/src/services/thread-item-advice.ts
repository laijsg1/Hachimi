import type { TaskThreadItemKind } from '@hachimi/protocol'

const bareIdentifierPattern = /^(?:(?:pr|issue|commit|task|turn|item|msg|id)?\s*#?\s*)?(?:[0-9a-f]{7,40}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu

// Non-blocking guidance modeled after Orca's bot-item advice:
// the item is already persisted; return at most one concise tip for next time.
export function threadItemAdvice(input: {
  kind: TaskThreadItemKind
  title: string
  detail: string | null
}): string | undefined {
  const detail = input.detail?.trim() ?? ''
  if (input.kind === 'decision' && detail.length < 12) {
    return '已记录。建议下次在 decision 类事项的 detail 中写清“选了什么、为什么、放弃了哪个备选”，方便用户快速判断方向。'
  }
  if (input.kind === 'blocker' && !detail) {
    return '已记录。建议下次在 blocker 类事项的 detail 中补充阻塞原因与所需输入或决策。'
  }
  if (bareIdentifierPattern.test(input.title.trim())) {
    return '已记录。建议下次在 title 中用直白人话概括变化或决策，避免只写 hash、UUID 或内部编号。'
  }
  return undefined
}
