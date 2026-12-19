import type { MessageV2, ReplyToSummary, SupportedLocale } from '@hachimi/protocol'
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
  '执行等待命令': 'tasks.permissionAction.executeWait',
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

const maxBrokerPreviewFields = 8

function translateBrokerPreviewSegment(segment: string, knownSet: ReadonlySet<string>): string {
  if (segment === '[已隐藏]') return '[Redacted]'
  const colon = segment.indexOf(': ')
  if (colon <= 0) return segment
  const key = segment.slice(0, colon)
  if (!knownSet.has(key)) return segment
  const value = segment.slice(colon + 2)
  return value === '[已隐藏]' ? `${key}: [Redacted]` : segment
}

function translateBrokerPreviewBody(body: string, knownFields: readonly string[]): string {
  let core = body
  let overflowSuffix = ''
  if (knownFields.length > maxBrokerPreviewFields) {
    const overflowMatch = /；…及其他 (\d+) 个字段$/u.exec(core)
    if (overflowMatch && Number(overflowMatch[1]) === knownFields.length - maxBrokerPreviewFields) {
      const count = Number(overflowMatch[1])
      core = core.slice(0, overflowMatch.index)
      overflowSuffix = count === 1 ? '; …and 1 more field' : `; …and ${count} more fields`
    }
  }
  if (core === '[已隐藏]') return `[Redacted]${overflowSuffix}`
  if (!knownFields.length) return `${core}${overflowSuffix}`

  const knownSet = new Set(knownFields)
  const firstField = knownFields.find((key) => core.startsWith(`${key}: `))
  const candidates: Array<{ index: number; key: string }> = []
  const counts = new Map<string, number>()
  for (const key of knownSet) {
    const needle = `；${key}: `
    let pos = core.indexOf(needle)
    while (pos !== -1) {
      counts.set(key, (counts.get(key) ?? 0) + 1)
      candidates.push({ index: pos, key })
      pos = core.indexOf(needle, pos + needle.length)
    }
  }
  const boundaries = candidates
    .filter(({ key }) => key !== firstField && counts.get(key) === 1)
    .sort((a, b) => a.index - b.index)

  const segments: string[] = []
  let start = 0
  for (const { index } of boundaries) {
    if (index < start) continue
    segments.push(core.slice(start, index))
    start = index + 1
  }
  segments.push(core.slice(start))
  const translated = segments.map((segment) => translateBrokerPreviewSegment(segment, knownSet)).join('; ')
  return `${translated}${overflowSuffix}`
}

function translateBrokerTargetLines(raw: string): string {
  const lines = raw.split('\n')
  const fieldsLine = lines.find((line) => line.startsWith('涉及字段：'))
  const rawFields = fieldsLine ? fieldsLine.slice('涉及字段：'.length).trim() : ''
  const knownFields = rawFields && rawFields !== '无'
    ? rawFields.split(', ').map((field) => field.trim()).filter(Boolean)
    : []

  return lines.map((line) => {
    if (line.startsWith('目标服务：')) return 'Target service: ' + line.slice('目标服务：'.length)
    if (line.startsWith('操作内容：')) return 'Action: ' + line.slice('操作内容：'.length)
    if (line.startsWith('涉及字段：')) {
      const value = line.slice('涉及字段：'.length)
      return 'Fields: ' + (value === '无' ? 'None' : value)
    }
    if (line.startsWith('参数预览：')) {
      return 'Parameter preview: ' + translateBrokerPreviewBody(line.slice('参数预览：'.length), knownFields)
    }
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
const defaultWaitMessageText = '等待任务状态变化'
const waitInterruptedSuffix = '。等待进程已中断，执行结果未知。请先核实实际状态，原命令未自动重跑。'
const ambientConnectedNoticePattern = /^已连接「(.+)」，支持后台只读感知与近 60 天历史回扫。可在下方卡片直接批准或暂不开启，不会执行任何写入操作。$/u
const routineManualRunPrefix = '手动试跑例程 · '
const routineScheduledRunPrefix = '定时触发例程 · '
const autoCompactedTokensPattern = /^已自动压缩上下文（当前约 (\d+k? tokens)）$/u
const manualCompactedTokensPattern = /^已完成上下文压缩（当前约 (\d+k? tokens)）$/u

const standaloneSystemNoticeKeys = new Map<string, MessageKey>([
  ['记忆已遗忘，已中断本轮', 'chat.notice.memoryForgotten'],
  ['已自动压缩上下文', 'chat.notice.autoCompacted'],
])

const systemNoticeReasonKeys = new Map<string, MessageKey>([
  ['已改向', 'chat.notice.reason.steered'],
  ['已停止', 'chat.notice.reason.stopped'],
  ['任务未能完成', 'chat.notice.reason.taskFailed'],
  ['后台任务或审批超时', 'chat.notice.reason.taskOrApprovalTimeout'],
  ['后台审批超时', 'chat.notice.reason.approvalTimeout'],
  ['执行已中断，无法确认上一轮是否完成', 'chat.notice.reason.interruptedUnknown'],
  ['上下文压缩未能完成', 'chat.notice.reason.compactFailed'],
  ['已完成上下文压缩', 'chat.notice.reason.compactCompleted'],
  ['已完成上下文压缩，后续对话将基于精简上下文继续', 'chat.notice.reason.compactContinued'],
  ['当前会话缓存已重置，下次对话将自动以精简上下文启动', 'chat.notice.reason.cacheReset'],
  ['已复用刚完成的自动上下文压缩', 'chat.notice.reason.reusedAutoCompact'],
  ['Worker 执行器隔离能力尚未启用', 'chat.notice.reason.workerIsolationDisabled'],
  ['Router 暂不可用，请重试。', 'chat.notice.reason.routerUnavailable'],
  ['协调超时，请重试。', 'chat.notice.reason.coordinationTimeout'],
  ['协调未能完成，请重试。', 'chat.notice.reason.coordinationFailed'],
])

export function translateReceiptText(raw: string, locale?: SupportedLocale): string {
  const resolved = locale ?? getI18nSnapshot().locale
  return raw === defaultReceiptAckText ? translate(resolved, 'chat.receipt.defaultAck') : raw
}

function formatWaitInterruptedPrefix(raw: string): string {
  const trimmed = raw.trimEnd()
  if (!trimmed) return raw
  const withoutZhPeriod = trimmed.replace(/。+$/u, '')
  if (withoutZhPeriod !== trimmed) {
    if (!withoutZhPeriod) return '.'
    return /[.!?…]$/u.test(withoutZhPeriod) ? withoutZhPeriod : `${withoutZhPeriod}.`
  }
  return /[.!?…]$/u.test(trimmed) ? trimmed : `${trimmed}.`
}

export function translateWaitMessage(raw: string, locale?: SupportedLocale): string {
  const resolved = locale ?? getI18nSnapshot().locale
  return raw === defaultWaitMessageText ? translate(resolved, 'chat.wait.defaultMessage') : raw
}

const ambientQuoteZhMultiPattern = /^【重要提醒 · ([^】]+)】（共 (\d+) 条）([\s\S]*)$/u
const ambientQuoteZhSinglePattern = /^【重要提醒 · ([^】]+)】([\s\S]*)$/u
const ambientQuoteEnMultiPattern = /^\[Important Alerts · ([^\]]+)\] \((\d+)\)([\s\S]*)$/u
const ambientQuoteEnSinglePattern = /^\[Important Alert · ([^\]]+)\](?: ([\s\S]*))?$/u

export function translateReplyPreviewText(
  replyTo: ReplyToSummary,
  locale?: SupportedLocale,
  targetMessage?: Pick<MessageV2, 'ambientAlert'>,
): string {
  const raw = replyTo.previewText
  if (!raw) return raw
  if (replyTo.role !== 'assistant' || replyTo.turnId !== null) return raw
  if (targetMessage !== undefined && !targetMessage.ambientAlert) return raw

  const resolved = locale ?? getI18nSnapshot().locale
  const itemCount = targetMessage?.ambientAlert?.items.length

  if (resolved === 'en') {
    if (itemCount === undefined || itemCount > 1) {
      const multi = ambientQuoteZhMultiPattern.exec(raw)
      if (multi) {
        const source = multi[1]!
        const count = multi[2]!
        const rest = multi[3] ?? ''
        return `[Important Alerts · ${source}] (${count})${rest ? (rest.startsWith(' ') ? rest : ' ' + rest) : ''}`
      }
    }
    if (itemCount === undefined || itemCount === 1) {
      const single = ambientQuoteZhSinglePattern.exec(raw)
      if (single) {
        const source = single[1]!
        const rest = single[2] ?? ''
        return `[Important Alert · ${source}]${rest ? (rest.startsWith(' ') ? rest : ' ' + rest) : ''}`
      }
    }
    return raw
  }

  if (itemCount === undefined || itemCount > 1) {
    const multi = ambientQuoteEnMultiPattern.exec(raw)
    if (multi) {
      const source = multi[1]!
      const count = multi[2]!
      const rest = multi[3] ?? ''
      return `【重要提醒 · ${source}】（共 ${count} 条）${rest}`
    }
  }
  if (itemCount === undefined || itemCount === 1) {
    const single = ambientQuoteEnSinglePattern.exec(raw)
    if (single) {
      const source = single[1]!
      const rest = single[2] ?? ''
      return `【重要提醒 · ${source}】${rest}`
    }
  }
  return raw
}

export function translateSystemNoticeText(raw: string, locale?: SupportedLocale): string {
  const resolved = locale ?? getI18nSnapshot().locale
  if (resolved === 'zh-CN') return raw

  // 1. Dedicated Ambient OAuth & Routine templates FIRST (so routine names ending in `：已停止` are never mangled)
  const ambientMatch = ambientConnectedNoticePattern.exec(raw)
  if (ambientMatch) {
    const capturedSource = ambientMatch[1]!
    const source = capturedSource === '数据源'
      ? translate(resolved, 'chat.notice.defaultSource')
      : capturedSource
    return translate(resolved, 'chat.notice.ambientConnected', { source })
  }

  if (raw.startsWith(routineManualRunPrefix)) {
    return translate(resolved, 'chat.notice.routineManualRun', { name: raw.slice(routineManualRunPrefix.length) })
  }

  if (raw.startsWith(routineScheduledRunPrefix)) {
    return translate(resolved, 'chat.notice.routineScheduledRun', { name: raw.slice(routineScheduledRunPrefix.length) })
  }

  if (raw.endsWith(waitInterruptedSuffix) && raw.length > waitInterruptedSuffix.length) {
    const rawWaitMessage = raw.slice(0, -waitInterruptedSuffix.length)
    const translated = translateWaitMessage(rawWaitMessage, resolved)
    const message = formatWaitInterruptedPrefix(translated)
    return translate(resolved, 'chat.notice.waitInterrupted', { message })
  }

  // 2. Standalone canonical notices
  const standaloneKey = standaloneSystemNoticeKeys.get(raw)
  if (standaloneKey) return translate(resolved, standaloneKey)

  const autoCompactMatch = autoCompactedTokensPattern.exec(raw)
  if (autoCompactMatch) {
    return translate(resolved, 'chat.notice.autoCompactedTokens', { tokens: autoCompactMatch[1]! })
  }

  // 3. Generic single-line `${task.title}：${reason}` worker-lifecycle & compaction notices
  if (raw.includes('\n')) return raw
  const separatorIndex = raw.lastIndexOf('：')
  if (separatorIndex <= 0) return raw

  const rawTitle = raw.slice(0, separatorIndex)
  const rawReason = raw.slice(separatorIndex + 1)

  const compactReasonMatch = manualCompactedTokensPattern.exec(rawReason)
  if (compactReasonMatch) {
    const title = translateDefaultTaskTitle(rawTitle, resolved)
    const reason = translate(resolved, 'chat.notice.reason.compactCompletedTokens', { tokens: compactReasonMatch[1]! })
    return translate(resolved, 'chat.notice.taskStatus', { title, reason })
  }

  const reasonKey = systemNoticeReasonKeys.get(rawReason)
  if (reasonKey) {
    const title = translateDefaultTaskTitle(rawTitle, resolved)
    const reason = translate(resolved, reasonKey)
    return translate(resolved, 'chat.notice.taskStatus', { title, reason })
  }

  return raw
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
