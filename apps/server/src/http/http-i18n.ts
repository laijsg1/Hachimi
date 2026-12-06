import type { IncomingMessage, ServerResponse } from 'node:http'
import { defaultFallbackLocale, parseAcceptLanguage } from '@hachimi/protocol'
import type { SupportedLocale } from '@hachimi/protocol'
import { sendJson } from './json.ts'

const httpErrorEnMap = new Map<string, string>([
  ['需要有效的 Bearer Token', 'Valid Bearer token is required'],
  ['资源不存在', 'Resource not found'],
  ['分页方向只能选择一个', 'Choose only one pagination direction'],
  ['交互任务已停用', 'Interactive tasks are disabled'],
  ['请升级客户端并指定要停止的任务', 'Please upgrade the client and specify the task to stop'],
  ['没有执行中的任务', 'No running task'],
  ['路径无效', 'Invalid path'],
  ['请求处理失败', 'Request failed'],
  ['跨站请求被拒绝', 'Cross-site request rejected'],
  ['模型用量查询参数无效', 'Invalid model usage query parameters'],
  ['审批已过期', 'Approval expired'],
  ['审批已失效或已经处理', 'Approval is stale or already handled'],
  ['审批选项无效', 'Invalid approval option'],
  ['请求内容必须为 JSON', 'Request body must be JSON'],
  ['请求体无效', 'Invalid request body'],
  ['请求体过大', 'Request body too large'],
  ['JSON 无效', 'Invalid JSON'],
  ['请求字段无效', 'Invalid request fields'],
  ['查询参数无效', 'Invalid query parameter'],
  ['请求超时', 'Request timed out'],
  ['请求来源无效', 'Invalid request origin'],
  ['VPS 配置失败', 'VPS provisioning failed'],
  ['提醒调度已停用', 'Reminder scheduling is disabled'],
  ['提醒不存在', 'Reminder not found'],
  ['Cron 表达式或 IANA 时区无效', 'Invalid cron expression or IANA timezone'],
  ['上传请求过大', 'Upload request too large'],
  ['上传请求无效', 'Invalid upload request'],
  ['缺少文件名', 'Missing file name'],
  ['文件名无效', 'Invalid file name'],
  ['表单必须包含一个文件', 'Form must contain a single file'],
  ['记忆条目无效', 'Invalid memory item'],
  ['记忆由对话自动维护，不支持手动编辑', 'Memory is automatically maintained by conversations and cannot be edited manually'],
  ['云电脑正由其他设备或任务控制', 'Cloud desktop is currently controlled by another device or task'],
  ['请升级客户端并使用子任务消息接口', 'Please upgrade the client and use the task thread message API'],
  ['关注查询须为可公开检索的主题、论文编号或公开仓库，且不能包含私有内容', 'Watch query must be a publicly searchable topic, paper ID, or public repository without private content'],
  ['关注标题不能包含私有内容', 'Watch title cannot contain private content'],
  ['关注项目已变更，请刷新后重试', 'Watch item has changed, please refresh and try again'],
  ['关注来源需要已有且启用的感知授权', 'Watch source requires an existing and enabled ambient grant'],
  ['关注项目已达上限，请先取消不需要的关注项目', 'Watch item limit reached, please remove unused watch items first'],
  ['找不到感知授权', 'Ambient grant not found'],
  ['感知授权已变更，请刷新后重试', 'Ambient grant has changed, please refresh and try again'],
  ['localId 已用于不同的消息或子任务', 'localId is already used for a different message or task thread'],
  ['localId 已用于不同的消息', 'localId is already used for a different message'],
  ['附件不可用或已经绑定', 'Attachment is unavailable or already bound'],
  ['执行输入过大', 'Execution input is too large'],
  ['执行器尚未提供指定模型', 'Executor does not provide the specified model'],
  ['执行器尚未提供指定思考档位', 'Executor does not provide the specified thinking level'],
  ['模型路由配置无效', 'Invalid model routing configuration'],
  ['子任务卡片已取消', 'Task thread card has been cancelled'],
  ['子任务已启动，无法取消卡片', 'Task thread has already started and cannot be cancelled'],
  ['子任务尚未启动或已取消', 'Task thread has not started or was cancelled'],
  ['子任务正在执行中，请等待当前任务结束后再试', 'Task thread is currently running, please wait for it to finish and try again'],
  ['子任务会话不存在', 'Task thread session not found'],
  ['Worker 执行器隔离能力尚未启用', 'Worker executor isolation is not enabled'],
  ['云电脑浏览器操作尚未启用', 'Cloud desktop browser automation is not enabled'],
  ['执行器附件能力尚未启用', 'Executor attachment support is not enabled'],
  ['来源消息不存在', 'Source message not found'],
  ['来源消息已有子会话', 'Source message already has a task thread'],
  ['任务已结束或代次已变更', 'Task has ended or generation has changed'],
  ['任务附件不可用', 'Task attachment is unavailable'],
  ['不支持的附件格式', 'Unsupported attachment format'],
  ['附件过大', 'Attachment is too large'],
  ['图片大小或像素数超限', 'Image size or pixel count exceeds limit'],
  ['文本附件过大', 'Text attachment is too large'],
  ['附件存储空间不足', 'Insufficient attachment storage space'],
  ['同时上传的请求过多', 'Too many concurrent upload requests'],
  ['封存文件校验失败', 'Sealed file verification failed'],
  ['运维已禁用 Heartbeat，无法在前端开启', 'Heartbeat is disabled by operations and cannot be enabled from the client'],
  ['自动化例程不支持一次性时间表达式，请使用标准 5 字段 Cron', 'Routines do not support one-time expressions; please use a standard 5-field cron'],
  ['请检查 Cron 表达式与 IANA 时区', 'Please check the cron expression and IANA timezone'],
  ['自动化例程连续触发间隔不能短于 15 分钟', 'Routine triggers must be at least 15 minutes apart'],
  ['公开页面读取地址包含无效编码', 'Public page URL contains invalid encoding'],
  ['公开页面读取地址不能包含凭据', 'Public page URL cannot contain credentials'],
  ['页面未提供可直接读取的 HTML 或纯文本，可使用浏览器检查该来源', 'Page does not provide directly readable HTML or plain text; use the browser to inspect this source'],
  ['页面没有可直接读取的文字，可使用浏览器检查动态内容', 'Page has no directly readable text; use the browser to inspect dynamic content'],
  ['请使用上次读取结果中的 nextOffsetBytes 继续读取', 'Please use nextOffsetBytes from the previous read result to continue reading'],
  ['公开页面发生重定向，出于安全策略无法直接跟随，可使用浏览器检查该来源', 'Public page redirected and cannot be followed directly due to security policy; use the browser to inspect this source'],
  ['无法直接读取公开页面，可使用浏览器检查该来源', 'Unable to read public page directly; use the browser to inspect this source'],
])

const dynamicHttpErrorPatterns: ReadonlyArray<{ pattern: RegExp; translate: (match: RegExpExecArray) => string }> = [
  {
    pattern: /^自动化例程每 24 小时最多执行 (\d+) 次，请降低频率$/u,
    translate: (match) => `Routines can run at most ${match[1]} times per 24 hours; please reduce the frequency`,
  },
  {
    pattern: /^公开页面返回 HTTP (\d+)$/u,
    translate: (match) => `Public page returned HTTP ${match[1]}`,
  },
]

function hasConcreteLanguagePreference(header: string | undefined): boolean {
  if (!header) return false
  for (const item of header.split(',')) {
    const [rawTag, ...params] = item.split(';')
    const tag = rawTag?.trim()
    if (!tag || tag === '*') continue
    let valid = true
    let seenQ = false
    for (const rawParam of params) {
      const param = rawParam.trim()
      if (!param) continue
      const match = /^q\s*=\s*(.*)$/iu.exec(param)
      if (!match) continue
      if (seenQ) {
        valid = false
        break
      }
      seenQ = true
      const rawQ = match[1]?.trim() ?? ''
      if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/u.test(rawQ)) {
        valid = false
        break
      }
      const parsed = Number(rawQ)
      if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
        valid = false
        break
      }
    }
    if (valid) return true
  }
  return false
}

export function readAcceptLanguageHeader(request: IncomingMessage): string | undefined {
  const raw = request.headers['accept-language']
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  return trimmed || undefined
}

export function resolvePushTokenLocale(request: IncomingMessage): SupportedLocale | undefined {
  const header = readAcceptLanguageHeader(request)
  if (!hasConcreteLanguagePreference(header)) return undefined
  return parseAcceptLanguage(header) ?? defaultFallbackLocale
}

export function resolveOauthCallbackLocale(request: IncomingMessage): SupportedLocale {
  return parseAcceptLanguage(readAcceptLanguageHeader(request)) ?? defaultFallbackLocale
}

export function resolveHttpErrorLocale(request: IncomingMessage): SupportedLocale {
  const header = readAcceptLanguageHeader(request)
  if (!hasConcreteLanguagePreference(header)) return 'zh-CN'
  return parseAcceptLanguage(header) ?? defaultFallbackLocale
}

export function localizeHttpError(message: string, request?: IncomingMessage): string {
  if (!request || resolveHttpErrorLocale(request) === 'zh-CN') return message
  const exact = httpErrorEnMap.get(message)
  if (exact !== undefined) return exact
  for (const { pattern, translate } of dynamicHttpErrorPatterns) {
    const match = pattern.exec(message)
    if (match) return translate(match)
  }
  return message
}

export function sendLocalizedError(request: IncomingMessage | undefined, response: ServerResponse, status: number, message: string) {
  sendJson(response, status, { error: localizeHttpError(message, request) })
}
