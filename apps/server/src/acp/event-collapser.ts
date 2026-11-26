import type { PermissionOption } from '@hachimi/protocol'
import type { AcpSessionUpdate, ToolKind } from './session-updates.ts'
import { decodeSessionUpdate } from './session-updates.ts'

type ToolUpdate = Extract<AcpSessionUpdate, { toolCallId: string }>
type ToolContext = { kind?: ToolKind; title?: string; status?: string }
type ToolEntry = { initial?: ToolContext; patch?: ToolContext }

export type ToolPermission = {
  sessionId: string
  toolCall: { toolCallId: string; kind?: ToolKind | null; title?: string | null; status?: string | null }
  options: ReadonlyArray<{ optionId: string; kind: string }>
}

const toolPresentation = {
  read: { label: '正在查阅网页与资料…', action: '读取资料', target: '文件或资料' },
  search: { label: '正在查阅网页与资料…', action: '检索资料', target: '搜索服务' },
  fetch: { label: '正在查阅网页与资料…', action: '访问网页', target: '外部网页' },
  edit: { label: '正在整理报告…', action: '编辑文件', target: '工作区文件' },
  delete: { label: '正在后台处理…', action: '删除文件', target: '文件或目录' },
  move: { label: '正在整理报告…', action: '移动文件', target: '文件或目录' },
  execute: { label: '正在后台处理…', action: '执行命令', target: '后台命令' },
  think: { label: '正在后台处理…', action: null, target: null },
  switch_mode: { label: '正在后台处理…', action: '切换模式', target: '执行器模式' },
  other: { label: '正在后台处理…', action: null, target: null },
} satisfies Record<ToolKind, { label: string; action: string | null; target: string | null }>

export const workingLabel = toolPresentation.other.label

export class EventCollapser {
  private readonly tools = new Map<string, Map<string, ToolEntry>>()

  consume(raw: unknown) {
    const update = decodeSessionUpdate(raw)
    return update && this.consumeUpdate(update)
  }

  consumeUpdate(update: AcpSessionUpdate) {
    if (update.type === 'agent_message_chunk') return { type: 'text', text: update.text } as const
    if (update.type === 'agent_thought_chunk') return { type: 'progress', label: workingLabel } as const
    const tool = this.merge(update)
    return { type: 'progress', label: toolPresentation[tool.kind ?? 'other'].label } as const
  }

  permission(request: ToolPermission) {
    const { sessionId, toolCall } = request
    const update = decodeSessionUpdate({ sessionId, update: { ...toolCall, sessionUpdate: 'tool_call_update' } })
    if (!update || !('toolCallId' in update)) return { action: null, targetSummary: null, options: [] }
    const tool = this.merge(update)
    const { action, target } = toolPresentation[tool.kind ?? 'other']
    if (action === null) return { action, targetSummary: target, options: [] }
    const options: PermissionOption[] = []
    const counts = new Map<string, number>()
    for (const { optionId } of request.options) counts.set(optionId, (counts.get(optionId) ?? 0) + 1)
    for (const { optionId, kind } of request.options) {
      if (!optionId || counts.get(optionId) !== 1) continue
      if (kind === 'reject_once' || kind === 'allow_once') options.push({ kind, optionId })
    }
    return { action, targetSummary: target, options }
  }

  private merge(update: ToolUpdate): ToolContext {
    const tools = this.tools.get(update.sessionId) ?? new Map<string, ToolEntry>()
    this.tools.set(update.sessionId, tools)
    const entry = tools.get(update.toolCallId) ?? {}
    const layer = update.type === 'tool_call' ? 'initial' : 'patch'
    entry[layer] = {
      ...entry[layer],
      ...(update.kind && { kind: update.kind }),
      ...(update.status && { status: update.status }),
      ...(update.title?.trim() && { title: update.title }),
    }
    tools.set(update.toolCallId, entry)
    return { ...entry.initial, ...entry.patch }
  }
}
