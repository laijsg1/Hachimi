import type { SupportedLocale } from '@hachimi/protocol'
import type { MessageKey } from './messages/zh-CN/index.ts'
import { getI18nSnapshot, translate } from './store.ts'

const progressLabelKeys: Readonly<Record<string, MessageKey>> = {
  '正在查阅网页与资料…': 'tasks.progress.browsing',
  '正在整理报告…': 'tasks.progress.organizingReport',
  '正在后台处理…': 'tasks.progress.working',
  '正在后台处理中…': 'tasks.progress.workingInBackground',
  '正在操作云电脑浏览器…': 'tasks.progress.operatingBrowser',
  '正在操作内置浏览器…': 'tasks.progress.operatingBuiltinBrowser',
  '正在自动压缩上下文…': 'tasks.progress.compactingContext',
  '正在压缩上下文…': 'chat.session.compacting',
  '等待云电脑…': 'tasks.progress.waitingDesktop',
  '等待云电脑': 'desktop.waiting',
  '正在云电脑浏览器打开目标网站。': 'tasks.progress.browserNavigate',
  '正在查看网页结构并操作页面元素。': 'tasks.progress.browserInspect',
  '正在检索网页资料。': 'tasks.progress.webSearch',
  '正在读取网页内容。': 'tasks.progress.webFetch',
  '正在读取工作区文件整理内容。': 'tasks.progress.workspaceRead',
  '正在整理并写入报告文件。': 'tasks.progress.workspaceWrite',
  '正在执行终端命令检查状态。': 'tasks.progress.terminalExecute',
  '正在截取云电脑浏览器画面。': 'tasks.progress.browserScreenshot',
  '正在移动工作区文件。': 'tasks.progress.workspaceMove',
  '正在删除工作区文件。': 'tasks.progress.workspaceDelete',
  '已完成检索，正在逐条核对内容。': 'tasks.progress.stageSearchDone',
  '已核对资料，正在整理报告。': 'tasks.progress.stageReadDone',
  '目标网站已打开，正在操作页面。': 'tasks.progress.stageSiteOpened',
}

const permissionActionKeys: Readonly<Record<string, MessageKey>> = {
  '读取资料': 'tasks.permissionAction.read',
  '检索资料': 'tasks.permissionAction.search',
  '访问网页': 'tasks.permissionAction.fetch',
  '编辑文件': 'tasks.permissionAction.edit',
  '删除文件': 'tasks.permissionAction.delete',
  '移动文件': 'tasks.permissionAction.move',
  '执行命令': 'tasks.permissionAction.execute',
  '切换模式': 'tasks.permissionAction.switchMode',
  '执行工具操作': 'tasks.permissionAction.tool',
}

const permissionTargetKeys: Readonly<Record<string, MessageKey>> = {
  '文件或资料': 'tasks.permissionTarget.read',
  '搜索服务': 'tasks.permissionTarget.search',
  '外部网页': 'tasks.permissionTarget.fetch',
  '工作区文件': 'tasks.permissionTarget.edit',
  '文件或目录': 'tasks.permissionTarget.fileOrDir',
  '后台命令': 'tasks.permissionTarget.execute',
  '执行器模式': 'tasks.permissionTarget.switchMode',
  '执行器工具': 'tasks.permissionTarget.tool',
}

const defaultTaskTitleKeys: Readonly<Record<string, MessageKey>> = {
  '后台任务': 'tasks.defaultTitle.background',
  '请求': 'tasks.defaultTitle.request',
  '新任务': 'tasks.defaultTitle.newTask',
}

const toolsPrefix = '涉及工具：'
const toolsModifySuffix = '\n这些工具可以修改外部应用的数据。'
const brokerReasonText = '该操作将向外部服务写入或修改数据，需要你确认后再执行。'
const brokerReasonEn = 'This action writes or modifies data in an external service and requires your confirmation before execution.'

function translateBrokerTargetLines(raw: string): string {
  return raw.split('\n').map((line) => {
    if (line.startsWith('目标服务：')) return 'Target service: ' + line.slice('目标服务：'.length)
    if (line.startsWith('操作内容：')) return 'Action: ' + line.slice('操作内容：'.length)
    if (line.startsWith('涉及字段：')) {
      const value = line.slice('涉及字段：'.length)
      return 'Fields: ' + (value === '无' ? 'None' : value)
    }
    if (line.startsWith('参数预览：')) return 'Parameter preview: ' + line.slice('参数预览：'.length)
    if (line.startsWith('确认原因：')) {
      const value = line.slice('确认原因：'.length)
      return 'Reason: ' + (value === brokerReasonText ? brokerReasonEn : value)
    }
    return line
  }).join('\n')
}

export function translateProgressLabel(raw: string, locale?: SupportedLocale): string {
  const resolved = locale ?? getI18nSnapshot().locale
  const key = progressLabelKeys[raw]
  if (key) return translate(resolved, key)

  const heartbeatMatch = /^仍在后台处理中 · (\d+)s$/u.exec(raw)
  if (heartbeatMatch) {
    return translate(resolved, 'tasks.progress.stillWorkingSeconds', { seconds: heartbeatMatch[1]! })
  }

  return raw
}

export function translatePermissionAction(raw: string, locale?: SupportedLocale): string {
  const resolved = locale ?? getI18nSnapshot().locale
  const key = permissionActionKeys[raw]
  return key ? translate(resolved, key) : raw
}

const approvalSummaryPrefix = '需要操作确认：'

export function translateCheckinSummary(raw: string, locale?: SupportedLocale): string {
  const resolved = locale ?? getI18nSnapshot().locale
  if (resolved === 'zh-CN') return raw
  if (raw === '需要操作确认') return 'Approval needed'
  if (raw.startsWith(approvalSummaryPrefix)) {
    const action = raw.slice(approvalSummaryPrefix.length).trim()
    if (!action || action === '操作确认') return 'Approval needed'
    return `Approval needed: ${translatePermissionAction(action, resolved)}`
  }
  return raw
}

export function translatePermissionTarget(raw: string, locale?: SupportedLocale): string {
  const resolved = locale ?? getI18nSnapshot().locale
  const key = permissionTargetKeys[raw]
  if (key) return translate(resolved, key)

  if (raw.startsWith(toolsPrefix)) {
    if (resolved === 'zh-CN') return raw
    const hasSuffix = raw.endsWith(toolsModifySuffix)
    const body = raw.slice(toolsPrefix.length, hasSuffix ? raw.length - toolsModifySuffix.length : undefined)
    const tools = body.split('、').join(', ')
    return hasSuffix
      ? `${translate(resolved, 'tasks.permissionTarget.toolsPrefix')}${tools}${translate(resolved, 'tasks.permissionTarget.toolsModifyNotice')}`
      : `${translate(resolved, 'tasks.permissionTarget.toolsPrefix')}${tools}`
  }

  if (resolved !== 'zh-CN' && (raw.startsWith('目标服务：') || raw.includes('\n参数预览：') || raw.includes('\n涉及字段：'))) {
    return translateBrokerTargetLines(raw)
  }

  return raw
}

const defaultReceiptAckText = '好的，我来处理一下。'

export function translateReceiptText(raw: string, locale?: SupportedLocale): string {
  const resolved = locale ?? getI18nSnapshot().locale
  return raw === defaultReceiptAckText ? translate(resolved, 'chat.receipt.defaultAck') : raw
}

export function translateDefaultTaskTitle(raw: string, locale?: SupportedLocale): string {
  const resolved = locale ?? getI18nSnapshot().locale
  const key = defaultTaskTitleKeys[raw]
  return key ? translate(resolved, key) : raw
}

export function isDefaultTaskTitle(raw: string | undefined): boolean {
  return Boolean(raw && Object.hasOwn(defaultTaskTitleKeys, raw))
}

export function isNewTaskTitle(raw: string | undefined): boolean {
  return raw === '新任务'
}

export function isWaitingDesktopLabel(raw: string | undefined): boolean {
  return Boolean(raw && raw.includes('等待云电脑'))
}

export function isHeartbeatNotice(raw: string | undefined): boolean {
  return Boolean(raw && /^(?:正在后台处理中?…|仍在后台处理中(?: · \d+s)?)$/u.test(raw))
}
