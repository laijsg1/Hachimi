import type { DesktopMode } from '@hachimi/protocol'
import { gatewayOrigin } from '../storage.ts'
import type { Connection } from '../storage.ts'
import { createGatewayApi } from './gateway-api.ts'

let deviceId: string | undefined

function desktopDevice() {
  if (deviceId) return deviceId
  const generated = crypto.randomUUID()
  try {
    const key = 'hachimi.desktopDevice'
    deviceId = localStorage.getItem(key) || generated
    localStorage.setItem(key, deviceId)
  } catch {
    deviceId = generated
  }
  return deviceId
}

function apiFor(connection: Connection) {
  return createGatewayApi(gatewayOrigin(connection.serverUrl), connection.bearerToken, new AbortController().signal)
}

export async function openDesktop(connection: Connection, mode: DesktopMode) {
  const origin = gatewayOrigin(connection.serverUrl)
  const { ticket } = await apiFor(connection).desktopTicket(mode, desktopDevice())
  const url = new URL('/ws/vnc', origin)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.searchParams.set('ticket', ticket)
  return url.toString()
}

export function releaseDesktop(connection: Connection) {
  return apiFor(connection).releaseDesktop(desktopDevice())
}
