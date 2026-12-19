import type { ToolKind } from './session-updates.ts'

const nav = '正在云电脑浏览器打开目标网站。'
const browser = '正在查看网页结构并操作页面元素。'
const search = '正在检索网页资料。'
const fetch = '正在读取网页内容。'
const read = '正在读取工作区文件整理内容。'
const write = '正在整理并写入报告文件。'
const execute = '正在执行终端命令检查状态。'
const neutralExecute = '正在后台处理…'
const screenshot = '正在截取云电脑浏览器画面。'
const subagent = '正在调度子代理协作处理。'
const workbenchTool = '正在调用工作台工具。'
const externalAppTool = '正在调用外部应用工具。'

const externalAppLabels: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?:^|[_.:/-])gmail(?:$|[_.:/-])/iu, '正在调用 Gmail 工具。'],
  [/(?:^|[_.:/-])notion(?:$|[_.:/-])/iu, '正在调用 Notion 工具。'],
  [/(?:^|[_.:/-])(?:google_calendar|gcal|calendar)(?:$|[_.:/-])/iu, '正在调用日历工具。'],
  [/(?:^|[_.:/-])slack(?:$|[_.:/-])/iu, '正在调用 Slack 工具。'],
  [/(?:^|[_.:/-])github(?:$|[_.:/-])/iu, '正在调用 GitHub 工具。'],
  [/(?:^|[_.:/-])linear(?:$|[_.:/-])/iu, '正在调用 Linear 工具。'],
  [/(?:^|[_.:/-])(?:google_drive|gdrive|drive)(?:$|[_.:/-])/iu, '正在调用 Google Drive 工具。'],
  [/(?:^|[_.:/-])outlook(?:$|[_.:/-])/iu, '正在调用 Outlook 工具。'],
  [/(?:^|[_.:/-])jira(?:$|[_.:/-])/iu, '正在调用 Jira 工具。'],
]

const toolLabels: Partial<Record<ToolKind, string>> = {
  read, search, fetch, edit: write, move: '正在移动工作区文件。', delete: '正在删除工作区文件。', execute: neutralExecute,
}

function conciseIntent(description: string | undefined) {
  const text = description?.trim()
  if (!text || text.length > 96 || !/^[\p{L}\p{M}\p{N} ,.，。!?！？()（）-]+$/u.test(text)
    || /(?:\b(?:authorization|bearer|token|secret|password|apikey|export|eval|curl|sudo)\b|[a-z0-9_-]{20,}|密钥|口令)/iu.test(text)) return
  return text
}

const silentThreadItemPattern = /^(?:mcp_)?hachimi_workbench(?:_[a-f0-9]{8})?[_./:]record_thread_item$/u

export function isSilentThreadItemTool(name?: string, title?: string) {
  const resolvedName = name?.trim()
  if (resolvedName && resolvedName !== 'call_mcp_tool') {
    return silentThreadItemPattern.test(resolvedName) || resolvedName === 'record_thread_item'
  }
  const titleToken = title?.trim().split(/[\s(]/u, 1)[0]
  return Boolean(titleToken && (silentThreadItemPattern.test(titleToken) || titleToken === 'record_thread_item'))
}

export function toolSummary(kind: ToolKind, name?: string, title?: string, description?: string) {
  if (isSilentThreadItemTool(name, title)) return undefined
  const intent = conciseIntent(description)
  if (intent) return intent
  const identifier = name ?? title?.split(/[\s(:]/u, 1)[0]
  if (identifier && /(?:^|[_.:/])browser_navigate$/iu.test(identifier)) return nav
  if (identifier && /(?:^|[_.:/])browser_take_screenshot$/iu.test(identifier)) return screenshot
  if (identifier && /(?:^|[_.:/])browser_[a-z0-9_]+$/iu.test(identifier)) return browser
  if (identifier && /(?:^|[_.:/])(?:web_search|search_web)$/iu.test(identifier)) return search
  if (identifier && /(?:^|[_.:/])(?:web_fetch|fetch_url|read_url_content)$/iu.test(identifier)) return fetch
  if (identifier && /^(?:read_file|list_dir|grep_search|find_by_name)$/iu.test(identifier)) return read
  if (identifier && /^(?:write_file|edit_file)$/iu.test(identifier)) return write
  if (identifier && /^(?:run_command|bash|sh|zsh|shell|exec_command|terminal|command_status|send_command_input)$/iu.test(identifier)) return execute
  if (identifier && /^(?:invoke_subagent|send_message|manage_subagents)$/iu.test(identifier)) return subagent
  if (identifier && /^(?:mcp_hachimi_|vault_|memory_|workbench_|open_task_thread|task_thread_)/iu.test(identifier)) return workbenchTool
  if (identifier && /^(?:mcp_|call_mcp_tool$|composio_)/iu.test(identifier)) {
    for (const [pattern, label] of externalAppLabels) {
      if (pattern.test(identifier)) return label
    }
    return externalAppTool
  }
  return toolLabels[kind]
}

export function stageSummary(active: string | undefined, completed: ReadonlyMap<string, number>) {
  if ((active === read || active === fetch) && completed.get(search)) return '已完成检索，正在逐条核对内容。'
  if (active === write && (completed.get(read) || completed.get(fetch))) return '已核对资料，正在整理报告。'
  if ((active === browser || active === screenshot) && completed.get(nav)) return '目标网站已打开，正在操作页面。'
  return active
}
