import { mcpToolBytes } from '@hachimi/protocol'
import type { McpToolDefinition } from '@hachimi/protocol'
import { z } from 'zod'
import { parseModelJson } from '../acp/model-json.ts'
import type { ModelTierChannel } from '../acp/model-tier-channel.ts'

export const defaultBrokerToolBudget = 48_000

export function measureToolBudget(tools: readonly McpToolDefinition[], limit: number) {
  return { bytes: tools.reduce((total, tool) => total + mcpToolBytes(tool), 0), limit }
}

export type ToolGroup = { account: { id: string; label: string }; tools: readonly McpToolDefinition[] }
export type ToolCatalogEntry = { accountId: string; accountLabel: string; name: string; description: string }
export type SelectToolsWithModel = (
  prompt: string, catalog: readonly ToolCatalogEntry[], signal: AbortSignal,
) => Promise<readonly string[] | undefined>

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })

const conceptGroups: readonly (readonly string[])[] = [
  ['邮件', '邮箱', '发信', '收件', '信箱', '草稿', '回复', 'gmail', 'mail', 'email', 'inbox', 'message', 'thread', 'draft', 'reply', 'send'],
  ['日历', '日程', '会议', '安排', '活动', '预约', 'calendar', 'googlecalendar', 'event', 'schedule', 'meeting', 'invite', 'slot'],
  ['仓库', '代码', '提交', '分支', '拉取', '议题', 'github', 'repo', 'repository', 'issue', 'pull', 'commit', 'branch', 'pr'],
  ['笔记', '文档', '知识库', '页面', 'notion', 'page', 'doc', 'document', 'database', 'wiki', 'block'],
  ['消息', '频道', '群聊', '通知', '私信', 'slack', 'discord', 'channel', 'dm', 'chat', 'post'],
  ['任务', '工单', '需求', '缺陷', '看板', '冲刺', 'linear', 'jira', 'asana', 'issue', 'ticket', 'sprint', 'project', 'task'],
  ['网盘', '云盘', '文件', '目录', '表格', '幻灯片', 'drive', 'file', 'folder', 'sheet', 'spreadsheet', 'slide', 'upload', 'download'],
  ['数据库', '数据表', '查询', 'sql', 'supabase', 'postgres', 'database', 'table', 'query', 'row'],
  ['浏览器', '网页', '打开', '截图', '登录', 'browser', 'navigate', 'snapshot', 'click', 'login'],
  ['查看', '查询', '获取', '列出', '搜索', '检索', '读取', '查找', 'list', 'get', 'fetch', 'search', 'find', 'query', 'read', 'view'],
  ['发送', '创建', '新建', '添加', '撰写', '发布', '写入', 'send', 'create', 'add', 'post', 'write', 'publish'],
  ['更新', '修改', '编辑', '更改', '调整', 'update', 'edit', 'patch', 'modify'],
  ['删除', '移除', '取消', '关闭', '归档', 'delete', 'remove', 'cancel', 'close', 'archive'],
]

function keywords(text: string) {
  const normalized = text.normalize('NFKC').replace(/([a-z0-9])([A-Z])/gu, '$1 $2').toLowerCase()
  const words = normalized.match(/[\p{L}\p{N}]+/gu) ?? []
  const tokens = new Set<string>()
  for (const word of words) {
    for (const { segment } of segmenter.segment(word)) {
      if (segment.length >= 2) tokens.add(segment)
    }
    if (/^\p{Script=Han}+$/u.test(word)) {
      const chars = Array.from(word)
      for (let i = 0; i < chars.length - 1; i++) tokens.add(chars[i]! + chars[i + 1]!)
    }
  }
  return { normalized, tokens }
}

function expandedTerms(text: string) {
  const { normalized, tokens } = keywords(text)
  const concepts = new Set<string>()
  for (const group of conceptGroups) {
    if (group.some((term) => tokens.has(term) || (/^\p{Script=Han}{2,}$/u.test(term) && normalized.includes(term)))) {
      for (const term of group) concepts.add(term)
    }
  }
  return { tokens, concepts }
}

function scoreTool(terms: ReturnType<typeof expandedTerms>, accountLabel: string, tool: McpToolDefinition) {
  const name = keywords(tool.name + ' ' + accountLabel).tokens
  const description = keywords(tool.description ?? '').tokens
  let score = 0
  for (const term of terms.tokens) score += name.has(term) ? 3 : Number(description.has(term))
  for (const term of terms.concepts) {
    if (terms.tokens.has(term)) continue
    score += name.has(term) ? 2 : Number(description.has(term))
  }
  return score
}

export function hydrogenToolSelector(channel: Pick<ModelTierChannel, 'infer'>): SelectToolsWithModel {
  return async (prompt, catalog, signal) => {
    const compact = catalog.map(({ accountLabel, name, description }) => ({ app: accountLabel, name, description }))
    const instruction = [
      'Select the minimal set of tool names from catalog needed to fulfill the user request.',
      'Reply with exactly one JSON object {"tools":["TOOL_NAME",...]} containing only exact name strings from catalog.',
    ].join(' ')
    const reply = await channel.infer('hydrogen', `${instruction}\n${JSON.stringify({ prompt, catalog: compact })}`, signal, 'foreground')
    if (reply === undefined) return undefined
    const parsed = parseModelJson(reply)
    const schema = z.union([z.array(z.string()), z.object({ tools: z.array(z.string()) })]).safeParse(parsed)
    if (!schema.success) return undefined
    return Array.isArray(schema.data) ? schema.data : schema.data.tools
  }
}

export async function selectToolsWithHydrogen(
  groups: readonly ToolGroup[], message: string, signal: AbortSignal,
  selectWithModel?: SelectToolsWithModel, timeoutMs = 2500,
): Promise<ReadonlySet<string> | undefined> {
  if (!selectWithModel || !message.trim() || signal.aborted) return undefined
  const terms = expandedTerms(message)
  const entries = groups.flatMap(({ account, tools }) => tools.map((tool) => ({
    accountId: account.id, accountLabel: account.label, name: tool.name,
    description: (tool.description ?? '').slice(0, 120),
    score: scoreTool(terms, account.label, tool),
  }))).sort((a, b) => b.score - a.score)
  if (!entries.length) return undefined
  const catalog: ToolCatalogEntry[] = entries.slice(0, 200).map(({ accountId, accountLabel, name, description }) => ({
    accountId, accountLabel, name, description,
  }))
  const known = new Set(catalog.map(({ name }) => name))
  const timer = new AbortController()
  const timeout = setTimeout(() => timer.abort(), timeoutMs)
  const deadline = AbortSignal.any([signal, timer.signal])
  try {
    const picked = await Promise.race([
      Promise.resolve().then(() => selectWithModel(message, catalog, deadline)),
      new Promise<undefined>((resolve) => {
        deadline.addEventListener('abort', () => resolve(undefined), { once: true })
      }),
    ])
    if (!picked?.length || signal.aborted) return undefined
    const valid = new Set(picked.filter((name) => known.has(name)))
    return valid.size ? valid : undefined
  } catch {
    return undefined
  } finally {
    clearTimeout(timeout)
  }
}

export async function pickBrokerTools(
  groups: readonly ToolGroup[], extras: readonly (readonly McpToolDefinition[])[],
  message: string, limit: number, signal: AbortSignal, selectWithModel?: SelectToolsWithModel,
) {
  if (!selectWithModel || !message.trim() || !groups.length) return undefined
  const totalBytes = extras.flat().reduce((sum, tool) => sum + mcpToolBytes(tool), 0)
    + groups.reduce((sum, { tools }) => sum + tools.reduce((t, tool) => t + mcpToolBytes(tool), 0), 0)
  if (totalBytes <= limit) return undefined
  return selectToolsWithHydrogen(groups, message, signal, selectWithModel)
}

export function selectBrokerTools(
  groups: readonly ToolGroup[], extras: readonly (readonly McpToolDefinition[])[], message: string,
  limit: number, lastUsed: (accountId: string, name: string) => number, preferredNames?: ReadonlySet<string>,
) {
  let bytes = 0
  function fits(tool: McpToolDefinition) {
    const size = mcpToolBytes(tool)
    if (bytes + size > limit) return false
    bytes += size
    return true
  }
  const extraTools = extras.map((tools) => new Set(tools.filter(fits).map(({ name }) => name)))
  const serverLimit = 32 - extraTools.filter((tools) => tools.size).length
  const terms = expandedTerms(message)
  const ranked = groups.flatMap(({ account, tools }) => tools.map((tool) => ({
    accountId: account.id, accountLabel: account.label, tool,
    preferred: Number(preferredNames?.has(tool.name) ?? false),
    score: scoreTool(terms, account.label, tool),
    recent: lastUsed(account.id, tool.name),
  }))).sort((a, b) => b.preferred - a.preferred || b.score - a.score || b.recent - a.recent)

  const selected = new Map<string, Set<string>>()
  const omittedAccounts = new Set<string>()
  let omittedCount = 0
  for (const { accountId, accountLabel, tool } of ranked) {
    const names = selected.get(accountId)
    if ((!names && selected.size >= serverLimit) || !fits(tool)) {
      omittedCount++
      omittedAccounts.add(accountLabel)
      continue
    }
    if (names) names.add(tool.name)
    else selected.set(accountId, new Set([tool.name]))
  }
  return { selected, extraTools, budget: { bytes, limit }, omittedCount, omittedToolkits: [...omittedAccounts] }
}
