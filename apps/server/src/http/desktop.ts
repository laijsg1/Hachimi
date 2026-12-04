import type { IncomingMessage, ServerResponse } from 'node:http'
import { desktopFocusRequestSchema, desktopReleaseRequestSchema, desktopTicketRequestSchema } from '@hachimi/protocol'
import type { AuthPrincipal, GatewayAuth } from '../services/auth.ts'
import type { DesktopLease } from '../services/desktop-lease.ts'
import { readJson, sendJson } from './json.ts'

export async function desktopRoute(request: IncomingMessage, response: ServerResponse, desktop: DesktopLease,
  action: 'views' | 'ticket' | 'focus' | 'release', principal: AuthPrincipal, auth: GatewayAuth) {
  const device = (id: string) => principal.kind === 'device' ? principal.id : id
  const unauthorized = () => sendJson(response, 401, { error: 'unauthorized' })
  const lifetime = new AbortController()
  const close = () => lifetime.abort()
  response.once('close', close)
  const { signal } = lifetime
  try {
    if (action === 'views') {
      const views = await desktop.getViews(signal)
      if (!auth.active(principal.id)) return unauthorized()
      return sendJson(response, 200, views)
    }
    if (action === 'ticket') {
      const { deviceId, protocol, mode, ...target } = await readJson(request, desktopTicketRequestSchema)
      if (!auth.active(principal.id)) return unauthorized()
      const legacy = protocol !== 2 && target.scopeId === undefined
      const ticket = await desktop.issueV2({ deviceId: device(deviceId), principalId: principal.id, mode, legacy, signal,
        ...(!legacy && target) })
      if (ticket) return sendJson(response, 200, legacy ? { ticket: ticket.ticket, expiresAtMs: ticket.expiresAtMs } : ticket)
    } else if (action === 'focus') {
      const { deviceId, scopeId, ...target } = await readJson(request, desktopFocusRequestSchema)
      if (!auth.active(principal.id)) return unauthorized()
      const result = await desktop.focusV2({ deviceId: device(deviceId), principalId: principal.id, targetScopeId: scopeId, ...target, signal })
      return result.ok ? sendJson(response, 200, result) : sendJson(response, result.status, { error: result.error })
    } else {
      const { deviceId, leaseId } = await readJson(request, desktopReleaseRequestSchema)
      if (!auth.active(principal.id)) return unauthorized()
      if (desktop.release(device(deviceId), principal.id, leaseId)) return sendJson(response, 204)
    }
    return sendJson(response, 409, { error: '云电脑正由其他设备或任务控制' })
  } finally {
    response.off('close', close)
  }
}
