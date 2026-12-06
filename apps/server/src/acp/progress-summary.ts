import type { ToolKind } from './session-updates.ts'

const nav = '正在云电脑浏览器打开目标网站。'
const browser = '正在查看网页结构并操作页面元素。'
const search = '正在检索网页资料。'
const fetch = '正在读取网页内容。'
const read = '正在读取工作区文件整理内容。'
const write = '正在整理并写入报告文件。'
const execute = '正在执行终端命令检查状态。'
const screenshot = '正在截取云电脑浏览器画面。'
const subagent = '正在调度子代理协作处理。'

const toolLabels: Partial<Record<ToolKind, string>> = {
  read, search, fetch, edit: write, move: '正在移动工作区文件。', delete: '正在删除工作区文件。', execute,
}

function conciseIntent(description: string | undefined) {
  const text = description?.trim()
  if (!text || text.length > 96 || !/^[\p{L}\p{M}\p{N} ,.，。!?！？()（）-]+$/u.test(text)
    || /(?:\b(?:authorization|bearer|token|secret|password|apikey|export|eval|curl|sudo)\b|[a-z0-9_-]{20,}|密钥|口令)/iu.test(text)) return
  return text
}

export function toolSummary(kind: ToolKind, name?: string, title?: string, description?: string) {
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
  if (identifier && /^run_command$/iu.test(identifier)) return execute
  if (identifier && /^(?:invoke_subagent|send_message|manage_subagents)$/iu.test(identifier)) return subagent
  return toolLabels[kind]
}

export function stageSummary(active: string | undefined, completed: ReadonlyMap<string, number>) {
  if ((active === read || active === fetch) && completed.get(search)) return '已完成检索，正在逐条核对内容。'
  if (active === write && (completed.get(read) || completed.get(fetch))) return '已核对资料，正在整理报告。'
  if ((active === browser || active === screenshot) && completed.get(nav)) return '目标网站已打开，正在操作页面。'
  return active
}
