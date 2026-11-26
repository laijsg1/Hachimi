import type { IncomingMessage, ServerResponse } from 'node:http'
import { desktopDeviceSchema, desktopTicketRequestSchema } from '@hachimi/protocol'
import type { DesktopLease } from '../services/desktop-lease.ts'
import { readJson, sendJson } from './json.ts'

export async function desktopRoute(request: IncomingMessage, response: ServerResponse, desktop: DesktopLease, action: 'ticket' | 'release') {
  if (action === 'ticket') {
    const { deviceId, mode } = await readJson(request, desktopTicketRequestSchema)
    const ticket = desktop.issue(deviceId, mode)
    if (ticket) return sendJson(response, 200, ticket)
  } else {
    const { deviceId } = await readJson(request, desktopDeviceSchema)
    if (desktop.release(deviceId)) return sendJson(response, 204)
  }
  return sendJson(response, 409, { error: '云电脑正由其他设备或任务控制' })
}
