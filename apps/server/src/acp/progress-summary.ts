import type { ToolKind } from './session-updates.ts'

const nav = '正在云电脑浏览器打开目标网站。'
const browser = '正在查看网页结构并操作页面元素。'
const search = '正在检索网页资料。'
const fetch = '正在读取网页内容。'
const read = '正在读取工作区文件整理内容。'
const write = '正在整理并写入报告文件。'
const execute = '正在执行终端命令检查状态。'
const screenshot = '正在截取云电脑浏览器画面。'

const actions: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(?:打开|访问|浏览)(?:云电脑|浏览器|网页|网站|页面)|^(?:open|navigate to|visit) (?:the )?(?:web|browser|site|page)/iu, nav],
  [/^(?:查看|检查|操作)(?:网页|页面)|^(?:inspect|interact with) (?:the )?(?:web|page)/iu, browser],
  [/^(?:截取|保存)(?:网页|页面|浏览器)截图|^(?:take|capture) (?:a )?screenshot/iu, screenshot],
  [/^(?:搜索|检索|查找)(?:网页|公开|网络|资料|相关)|^(?:search|look up)\b/iu, search],
  [/^(?:读取|获取|抓取)(?:网页|页面)|^(?:fetch|read) (?:the )?(?:web|page)/iu, fetch],
  [/^(?:读取|检查|查看)(?:工作区|项目|本地|文件)|^(?:read|inspect) (?:the )?(?:workspace|project|local|file)/iu, read],
  [/^(?:写入|编辑|生成|撰写|整理|汇总)(?:工作区|文件|报告|结果)|^(?:write|edit|draft|compile) (?:the )?(?:report|result|file)/iu, write],
  [/^(?:执行|运行)(?:终端|命令|测试|检查)|^(?:run|execute) (?:the )?(?:command|test|check)/iu, execute],
]

export function actionSummary(text: unknown) {
  if (typeof text !== 'string') return
  const action = text.slice(0, 120).trimStart().replace(/^(?:我(?:现在|接下来)?(?:会|将|先)|正在|I(?: will| need to)\s+)/iu, '').trimStart()
  return actions.find(([pattern]) => pattern.test(action))?.[1]
}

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
  if (identifier && /(?:^|[_.:/])browser_navigate$/iu.test(identifier)) {
    return nav
  }
  if (identifier && /(?:^|[_.:/])browser_take_screenshot$/iu.test(identifier)) return screenshot
  if (identifier && /(?:^|[_.:/])browser_[a-z0-9_]+$/iu.test(identifier)) return browser
  if (identifier && /(?:^|[_.:/])(?:web_search|search_web)$/iu.test(identifier)) return search
  if (identifier && /(?:^|[_.:/])(?:web_fetch|fetch_url|read_url_content)$/iu.test(identifier)) return fetch
  if (identifier && /^(?:read_file|list_dir|grep_search|find_by_name)$/iu.test(identifier)) return read
  if (identifier && /^(?:write_file|edit_file)$/iu.test(identifier)) return write
  if (identifier && /^run_command$/iu.test(identifier)) return execute
  return toolLabels[kind] ?? actionSummary(title)
}

export function stageSummary(active: string | undefined, completed: ReadonlyMap<string, number>) {
  if ((active === read || active === fetch) && completed.get(search)) return '已完成检索，正在逐条核对内容。'
  if (active === write && (completed.get(read) || completed.get(fetch))) return '已核对资料，正在整理报告。'
  if ((active === browser || active === screenshot) && completed.get(nav)) return '目标网站已打开，正在操作页面。'
  return active
}
