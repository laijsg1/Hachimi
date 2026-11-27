import type { IncomingMessage, ServerResponse } from 'node:http'
import { desktopDeviceSchema, desktopTicketRequestSchema } from '@hachimi/protocol'
import type { AuthPrincipal, GatewayAuth } from '../services/auth.ts'
import type { DesktopLease } from '../services/desktop-lease.ts'
import { readJson, sendJson } from './json.ts'

export async function desktopRoute(request: IncomingMessage, response: ServerResponse, desktop: DesktopLease, action: 'ticket' | 'release', principal: AuthPrincipal, auth: GatewayAuth) {
  if (action === 'ticket') {
    const { deviceId, mode } = await readJson(request, desktopTicketRequestSchema)
    if (!auth.active(principal.id)) return sendJson(response, 401, { error: 'unauthorized' })
    const ticket = desktop.issue(principal.kind === 'device' ? principal.id : deviceId, mode, principal.id)
    if (ticket) return sendJson(response, 200, ticket)
  } else {
    const { deviceId } = await readJson(request, desktopDeviceSchema)
    if (!auth.active(principal.id)) return sendJson(response, 401, { error: 'unauthorized' })
    if (desktop.release(principal.kind === 'device' ? principal.id : deviceId, principal.id)) return sendJson(response, 204)
  }
  return sendJson(response, 409, { error: '云电脑正由其他设备或任务控制' })
}
