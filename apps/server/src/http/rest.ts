import type { IncomingMessage, ServerResponse } from 'node:http'
import { modelUsagePath, parseModelUsageParams, permissionDecisionSchema } from '@hachimi/protocol'
import { z } from 'zod'
import type { Gateway } from '../services/gateway.ts'
import { serverHealth } from '../services/health.ts'
import { appsRoute, oauthCallback, oauthCallbackPath } from './apps.ts'
import { desktopCapabilitiesRoute, desktopRoute } from './desktop.ts'
import { localizeHttpError, resolvePushTokenLocale, sendLocalizedError } from './http-i18n.ts'
import { WorkbenchError } from '../services/workbench-error.ts'
import { isTaskThreadPath, taskThreadRoute } from './task-threads.ts'
import { isWorkbenchPath, workbenchRoute } from './workbench.ts'
import { integer, readJson, RequestError, sendJson } from './json.ts'
import { isVaultOps, vaultRoute } from './vault.ts'
import { automationRoute, isAutomationPath } from './automation.ts'
import { reminderRoute } from './reminders.ts'
import { createPairingPath, ownerPairingRoute, redeemPairingRoute, redeemPath } from './pairing.ts'
import { agyAuthRoute } from './agy-auth.ts'
import { voiceRoute } from './voice.ts'
import { isAllowedLocalOrigin } from './origin-guard.ts'

const newSession = z.strictObject({ title: z.string().trim().min(1).max(160).default('新会话') })
const newMessage = z.strictObject({ localId: z.string().min(1).max(160), text: z.string().min(1).max(32768) })
const pushToken = z.strictObject({ token: z.string().min(1).max(512) })

function authRequired(request: IncomingMessage, response: ServerResponse) {
  response.setHeader('www-authenticate', 'Bearer')
  sendLocalizedError(request, response, 401, '需要有效的 Bearer Token')
}

function missing(request: IncomingMessage, response: ServerResponse) {
  sendLocalizedError(request, response, 404, '资源不存在')
}

async function sessionRoute(
  request: IncomingMessage, response: ServerResponse, gateway: Gateway, url: URL, id: string, action: string,
) {
  if (request.method === 'GET' && action === 'snapshot') {
    const snapshot = gateway.snapshot(id)
    return snapshot ? sendJson(response, 200, snapshot) : missing(request, response)
  }
  if (request.method === 'GET' && action === 'messages') {
    const afterSeq = integer(url.searchParams, 'after_seq')
    const beforeSeq = integer(url.searchParams, 'before_seq', 1)
    if (afterSeq !== undefined && beforeSeq !== undefined) throw new RequestError(400, '分页方向只能选择一个')
    const limit = integer(url.searchParams, 'limit', 1, 100) ?? 100
    const messages = gateway.messages(id, { afterSeq, beforeSeq, limit })
    return messages ? sendJson(response, 200, { messages }) : missing(request, response)
  }
  if (request.method === 'POST' && action === 'messages') {
    if (!gateway.interactiveEnabled) return sendLocalizedError(request, response, 503, '交互任务已停用')
    const { localId, text } = await readJson(request, newMessage)
    const message = await gateway.postMessage(id, localId, text)
    return message ? sendJson(response, 200, message) : missing(request, response)
  }
  if (request.method === 'POST' && action === 'cancel') {
    const outcome = gateway.cancel(id)
    if (outcome.result === 'missing') return missing(request, response)
    if (outcome.result === 'primary') return sendLocalizedError(request, response, 409, '请升级客户端并指定要停止的任务')
    if (outcome.result === 'idle') return sendLocalizedError(request, response, 409, '没有执行中的任务')
    return sendJson(response, 202, { turnId: outcome.turnId })
  }
  return missing(request, response)
}

function pathPart(value: string) {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new RequestError(400, '路径无效')
  }
}

function requestUrl(value: string | undefined) {
  if (!value?.startsWith('/') || value.startsWith('//')) throw new RequestError(400, '路径无效')
  return new URL('http://localhost' + value)
}

export function createRestHandler(gateway: Gateway) {
  return (request: IncomingMessage, response: ServerResponse) => {
    void route(request, response, gateway).catch((error: unknown) => {
      if (response.destroyed) return
      request.resume()
      if (error instanceof RequestError || error instanceof WorkbenchError) {
        sendJson(response, error.status, { error: localizeHttpError(error.message, request) })
      } else sendLocalizedError(request, response, 500, '请求处理失败')
    })
  }
}

async function route(request: IncomingMessage, response: ServerResponse, gateway: Gateway) {
  const url = requestUrl(request.url)
  const { pathname } = url
  const { method } = request
  const rawPath = request.url?.split('?', 1)[0]
  if (pathname === redeemPath || rawPath === redeemPath) {
    if (pathname !== rawPath) return missing(request, response)
    return redeemPairingRoute(request, response, gateway)
  }
  if (pathname === createPairingPath || rawPath === createPairingPath) {
    if (pathname !== rawPath) return missing(request, response)
    return ownerPairingRoute(request, response, gateway)
  }
  if (method === 'GET' && rawPath === oauthCallbackPath && pathname === oauthCallbackPath) {
    return oauthCallback(request, response, gateway.apps)
  }
  if (gateway.localMode && !isAllowedLocalOrigin(request.headers.origin, request.headers.host)) {
    return sendLocalizedError(request, response, 403, '跨站请求被拒绝')
  }
  const isApi = (path: string | undefined) => path === '/api' || path?.startsWith('/api/')
  if (rawPath === pathname && isApi(pathname) && request.headers.origin) {
    response.setHeader('access-control-allow-origin', '*')
    if (method === 'OPTIONS' && request.headers['access-control-request-method']) {
      response.setHeader('access-control-allow-methods', 'GET, POST, PATCH, DELETE')
      response.setHeader('access-control-allow-headers', 'authorization, content-type, accept-language, x-file-name, x-hachimi-ambient-version')
      return sendJson(response, 204)
    }
  }
  const vaultOps = isVaultOps(pathname, method)
  const principal = vaultOps ? null : gateway.auth.authenticate(request.headers.authorization)
  const authorized = vaultOps ? gateway.authorizeVaultOps(request.headers.authorization) : principal
  if ((isApi(rawPath) || isApi(pathname)) && !authorized) {
    if (request.headers.expect) response.setHeader('connection', 'close')
    return authRequired(request, response)
  }
  if (rawPath !== pathname) throw new RequestError(400, '路径无效')
  if (principal) {
    const locale = resolvePushTokenLocale(request)
    if (locale) gateway.recordUserLocale?.(locale)
  }
  if (method === 'GET' && pathname === '/health') return sendJson(response, 200, serverHealth())
  if (!isApi(pathname)) return missing(request, response)
  if (principal && method === 'GET' && pathname === modelUsagePath) {
    const query = parseModelUsageParams(url.searchParams)
    if (!query) throw new RequestError(400, '模型用量查询参数无效')
    return sendJson(response, 200, gateway.getModelUsageSummary(query))
  }
  if (principal && method === 'GET' && pathname === '/api/agy/usage') {
    return sendJson(response, 200, await gateway.agyAuth.usage(principal, url.searchParams.get('refresh') === '1'))
  }
  if (principal && pathname.startsWith('/api/agy/auth/')) return agyAuthRoute(request, response, pathname, gateway.agyAuth, principal)
  if (principal && method === 'GET' && pathname === '/api/devices') return sendJson(response, 200, gateway.pairing.list(principal))
  const device = /^\/api\/devices\/([^/]+)$/u.exec(pathname)
  if (principal && method === 'DELETE' && device?.[1]) {
    await gateway.pairing.revoke(principal, pathPart(device[1]))
    return sendJson(response, 204)
  }
  const deferredBody = (method === 'POST' && pathname === '/api/attachments') || (method === 'PATCH' && pathname.startsWith('/api/memory/'))
  if (request.headers.expect === '100-continue' && !deferredBody) response.writeContinue()

  if (pathname.startsWith('/api/apps/')) return appsRoute(request, response, url, gateway.apps)
  if (principal && pathname.startsWith('/api/voice/')) return voiceRoute(request, response, url, gateway.voice, principal)
  if (pathname.startsWith('/api/vault/')) return vaultRoute(request, response, gateway, pathname)
  if (isTaskThreadPath(pathname)) return taskThreadRoute(request, response, url, gateway)
  if (isWorkbenchPath(pathname)) return workbenchRoute(request, response, url, gateway)
  if (method === 'GET' && pathname === '/api/capabilities') return sendJson(response, 200, { desktopEnabled: Boolean(gateway.desktop) })
  if (principal && method === 'GET' && pathname === '/api/desktop/capabilities') {
    return desktopCapabilitiesRoute(response, gateway, request)
  }
  if (principal && gateway.desktop && method === 'GET') {
    if (pathname === '/api/desktop/views') {
      return desktopRoute(request, response, gateway.desktop, 'views', principal, gateway.auth, gateway.desktopTakeover)
    }
    if (pathname === '/api/desktop/waits') {
      return desktopRoute(request, response, gateway.desktop, 'waits', principal, gateway.auth, gateway.desktopTakeover)
    }
  }
  if (principal && method === 'POST' && gateway.desktop) {
    if (pathname === '/api/desktop/focus') return desktopRoute(request, response, gateway.desktop, 'focus', principal, gateway.auth, gateway.desktopTakeover)
    if (pathname === '/api/desktop/view-focus') return desktopRoute(request, response, gateway.desktop, 'view_focus', principal, gateway.auth, gateway.desktopTakeover)
    if (pathname === '/api/desktop/ticket') return desktopRoute(request, response, gateway.desktop, 'ticket', principal, gateway.auth, gateway.desktopTakeover)
    if (pathname === '/api/desktop/release') return desktopRoute(request, response, gateway.desktop, 'release', principal, gateway.auth, gateway.desktopTakeover)
    if (pathname === '/api/desktop/resume') return desktopRoute(request, response, gateway.desktop, 'resume', principal, gateway.auth, gateway.desktopTakeover)
    if (pathname === '/api/desktop/waits/cancel') return desktopRoute(request, response, gateway.desktop, 'cancel_wait', principal, gateway.auth, gateway.desktopTakeover)
  }
  if (principal && method === 'POST' && pathname === '/api/ws-ticket') return sendJson(response, 200, gateway.auth.issueTicket(Date.now(), principal))
  if (isAutomationPath(pathname)) return automationRoute(request, response, pathname, gateway)
  if (pathname === '/api/reminders') return reminderRoute(request, response, gateway.reminders)
  const reminder = /^\/api\/reminders\/([^/]+)$/u.exec(pathname)
  if (reminder?.[1]) return reminderRoute(request, response, gateway.reminders, pathPart(reminder[1]))

  const file = /^\/api\/(workspace\/files|reports)\/([^/]+)$/u.exec(pathname)
  if (method === 'GET' && file?.[2]) {
    const name = pathPart(file[2])
    const report = await gateway.report(name)
    if (!report || (file[1] === 'reports' && !('attachmentId' in report))) return missing(request, response)
    if ('attachmentId' in report && url.searchParams.get('preview') !== '1') gateway.workbench.reportDownloaded(report.attachmentId)
    const baseType = report.mediaType.split(';', 1)[0]?.trim().toLowerCase()
    const sandboxed = baseType === 'text/html' || baseType === 'image/svg+xml'
    response.writeHead(200, {
      'content-type': report.mediaType, 'content-length': report.bytes.length, 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...(sandboxed ? { 'content-security-policy': "sandbox; default-src 'none'" } : {}),
      'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent('fileName' in report ? String(report.fileName) : name),
    })
    response.end(report.bytes)
    return
  }

  if (pathname === '/api/sessions') {
    if (method === 'GET') {
      const changedSince = integer(url.searchParams, 'changed_since') ?? 0
      return sendJson(response, 200, { sessions: gateway.listSessions(changedSince) })
    }
    if (method === 'POST') {
      const { title } = await readJson(request, newSession)
      return sendJson(response, 201, gateway.createSession(title))
    }
  }
  const session = /^\/api\/sessions\/([^/]+)\/(snapshot|messages|cancel)$/u.exec(pathname)
  if (session?.[1] && session[2]) return sessionRoute(request, response, gateway, url, pathPart(session[1]), session[2])

  const permission = /^\/api\/permissions\/([^/]+)\/resolve$/u.exec(pathname)
  if (method === 'POST' && permission?.[1]) {
    const decision = await readJson(request, permissionDecisionSchema)
    const resolution = await gateway.resolvePermission(pathPart(permission[1]), decision)
    switch (resolution.result) {
      case 'missing': return missing(request, response)
      case 'expired': return sendLocalizedError(request, response, 410, '审批已过期')
      case 'stale': return sendLocalizedError(request, response, 409, '审批已失效或已经处理')
      case 'invalid_option': return sendLocalizedError(request, response, 400, '审批选项无效')
      case 'resolved': return sendJson(response, 200, resolution.permission)
    }
  }

  if (principal && method === 'POST' && pathname === '/api/push-tokens') {
    const { token } = await readJson(request, pushToken)
    if (!gateway.registerPushToken(token, principal, resolvePushTokenLocale(request))) return authRequired(request, response)
    return sendJson(response, 204)
  }
  const token = /^\/api\/push-tokens\/([^/]+)$/u.exec(pathname)
  if (principal && method === 'DELETE' && token?.[1]) {
    gateway.deletePushToken(pathPart(token[1]), principal)
    return sendJson(response, 204)
  }
  return missing(request, response)
}
