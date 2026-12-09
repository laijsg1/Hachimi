import type { PermissionOption } from '@hachimi/protocol'
import type { AcpSessionUpdate, ToolKind } from './session-updates.ts'
import { stageSummary, toolSummary } from './progress-summary.ts'
import { decodeSessionUpdate } from './session-updates.ts'

type ToolUpdate = Extract<AcpSessionUpdate, { toolCallId: string }>
type ToolEntry = {
  initial?: ToolKind
  patch?: ToolKind
  name?: string
  title?: string
  description?: string
  workPath?: string
  status?: string
  counted?: boolean
  subagentType?: string
  subagentWorkspace?: string
  mcpServer?: string
  mcpTool?: string
  identityConflict?: boolean
  sawWriteCapable?: boolean
}
type PermissionPresentation = { action: string | null; targetSummary: string | null; options: PermissionOption[] }

export type ToolPermission = {
  sessionId: string
  toolCall: { toolCallId: string; kind?: ToolKind | null; name?: string | null; title?: string | null; status?: string | null; rawInput?: unknown; locations?: unknown }
  options?: ReadonlyArray<{ optionId: string; kind: string }>
}

export const fallbackPermissionOptions = [
  { optionId: 'allow_once', kind: 'allow_once' },
  { optionId: 'reject_once', kind: 'reject_once' },
] as const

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

export function effectiveToolName(entry?: Pick<ToolEntry, 'name' | 'mcpServer' | 'mcpTool' | 'identityConflict'>) {
  if (!entry || entry.identityConflict) return undefined
  if (entry.name === 'call_mcp_tool' && entry.mcpServer && entry.mcpTool && /^[A-Za-z0-9_-]+$/u.test(entry.mcpTool)) {
    return `mcp_${entry.mcpServer}_${entry.mcpTool}`
  }
  return entry.name
}

export class EventCollapser {
  private readonly completed = new Map<string, Map<string, number>>()
  private readonly tools = new Map<string, Map<string, ToolEntry>>()

  consume(raw: unknown) {
    const update = decodeSessionUpdate(raw)
    return update && this.consumeUpdate(update)
  }

  consumeUpdate(update: AcpSessionUpdate) {
    if (update.type === 'agent_message_chunk') return { type: 'text', text: update.text } as const
    if (!('toolCallId' in update)) {
      const summary = 'summary' in update ? update.summary : undefined
      return { type: 'progress', label: summary ?? workingLabel, ...(summary && { summary }) } as const
    }
    const kind = this.merge(update)
    const entry = this.toolIdentity(update.sessionId, update.toolCallId)
    const stage = entry?.identityConflict ? undefined : toolSummary(kind, effectiveToolName(entry), entry?.title, entry?.description)
    const completed = this.completed.get(update.sessionId) ?? new Map<string, number>()
    if (entry && update.status === 'completed' && !entry.counted && stage && kind !== 'think') {
      entry.counted = true
      completed.set(stage, (completed.get(stage) ?? 0) + 1)
      this.completed.set(update.sessionId, completed)
    }
    const active = !entry?.status || entry.status === 'in_progress'
    const summary = active ? stageSummary(stage, completed) : undefined
    return { type: 'progress', label: toolPresentation[kind].label, ...(summary && { summary }) } as const
  }

  permission(request: ToolPermission) {
    return this.classifyPermission(request).presentation
  }

  classifyPermission(request: ToolPermission): { kind: ToolKind; presentation: PermissionPresentation } {
    const { sessionId, toolCall } = request
    const update = decodeSessionUpdate({ sessionId, update: { ...toolCall, sessionUpdate: 'tool_call_update' } })
    const kind = update && 'toolCallId' in update ? this.merge(update) : 'other'
    const { action, target } = toolPresentation[kind]
    const resolvedAction = action ?? '执行工具操作'
    const resolvedTarget = target ?? '执行器工具'
    if (!request.options?.length) {
      return { kind, presentation: {
        action: resolvedAction, targetSummary: resolvedTarget, options: [...fallbackPermissionOptions],
      } }
    }
    const options: PermissionOption[] = []
    const counts = new Map<string, number>()
    for (const { optionId } of request.options) counts.set(optionId, (counts.get(optionId) ?? 0) + 1)
    for (const { optionId, kind } of request.options) {
      if (!optionId || counts.get(optionId) !== 1) continue
      if (kind === 'reject_once' || kind === 'allow_once' || kind === 'allow_always') options.push({ kind, optionId })
    }
    return { kind, presentation: { action: resolvedAction, targetSummary: resolvedTarget, options } }
  }

  toolKind(sessionId: string, toolCallId: string): ToolKind {
    const entry = this.tools.get(sessionId)?.get(toolCallId)
    return entry?.patch ?? entry?.initial ?? 'other'
  }

  toolIdentity(sessionId: string, toolCallId: string) {
    return this.tools.get(sessionId)?.get(toolCallId)
  }

  private merge({ sessionId, toolCallId, type, kind, name, title, description, workPath, status, subagentType, subagentWorkspace, mcpServer, mcpTool }: ToolUpdate): ToolKind {
    if (kind || name !== undefined || title || description || workPath || status
      || subagentType !== undefined || subagentWorkspace !== undefined
      || mcpServer !== undefined || mcpTool !== undefined) {
      const tools = this.tools.get(sessionId) ?? new Map<string, ToolEntry>()
      this.tools.set(sessionId, tools)
      const entry = tools.get(toolCallId) ?? {}
      if (kind) entry[type === 'tool_call' ? 'initial' : 'patch'] = kind
      if (name !== undefined) {
        if (entry.name !== undefined && entry.name !== name) entry.identityConflict = true
        else if (entry.name === undefined) entry.name = name
      }
      if (subagentType !== undefined) {
        if (entry.subagentType !== undefined && entry.subagentType !== subagentType) entry.identityConflict = true
        else if (entry.subagentType === undefined) entry.subagentType = subagentType
        if (subagentType !== 'research') entry.sawWriteCapable = true
      }
      if (subagentWorkspace !== undefined) {
        if (entry.subagentWorkspace !== undefined && entry.subagentWorkspace !== subagentWorkspace) entry.identityConflict = true
        else if (entry.subagentWorkspace === undefined) entry.subagentWorkspace = subagentWorkspace
        if (subagentWorkspace !== 'inherit') entry.sawWriteCapable = true
      }
      if (mcpServer !== undefined) {
        if (entry.mcpServer !== undefined && entry.mcpServer !== mcpServer) entry.identityConflict = true
        else if (entry.mcpServer === undefined) entry.mcpServer = mcpServer
      }
      if (mcpTool !== undefined) {
        if (entry.mcpTool !== undefined && entry.mcpTool !== mcpTool) entry.identityConflict = true
        else if (entry.mcpTool === undefined) entry.mcpTool = mcpTool
      }
      if (title) entry.title = title
      if (description) entry.description = description
      if (workPath) entry.workPath = workPath
      if (status && !entry.counted) entry.status = status
      tools.set(toolCallId, entry)
    }
    return this.toolKind(sessionId, toolCallId)
  }
}
