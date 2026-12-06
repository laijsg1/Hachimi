import type {
  DesktopFocusRequest, DesktopMode, DesktopResumeRequest, DesktopTicketRequest, DesktopTransport, DesktopViewFocusRequest,
} from '@hachimi/protocol'
import { t } from '../i18n/index.ts'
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

function apiFor(connection: Connection, signal = new AbortController().signal) {
  return createGatewayApi(gatewayOrigin(connection.serverUrl), connection.bearerToken, signal)
}

export function socketUrl(connection: Connection, ticket: string, transport: DesktopTransport = 'vnc') {
  const path = transport === 'screencast' ? '/ws/browser' : '/ws/vnc'
  const url = new URL(path, gatewayOrigin(connection.serverUrl))
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.searchParams.set('ticket', ticket)
  return url.toString()
}

export async function openDesktop(connection: Connection, mode: DesktopMode) {
  const { ticket } = await apiFor(connection).desktopTicket(mode, desktopDevice())
  return socketUrl(connection, ticket)
}

type DesktopTarget = Pick<DesktopTicketRequest, 'scopeId' | 'expectedOwnerId' | 'expectedIncarnation'>

export async function openDesktopV2(
  connection: Connection,
  mode: DesktopMode,
  target?: DesktopTarget,
  transport: DesktopTransport = 'vnc',
) {
  const { ticket, leaseId, scopeId, revision } = await apiFor(connection).desktopTicketV2({ deviceId: desktopDevice(), mode, ...target })
  if (mode === 'takeover' && leaseId === undefined) throw new Error(t('desktop.error.missingLease'))
  return { url: socketUrl(connection, ticket, transport), mode, leaseId, scopeId, revision, transport }
}

export function fetchDesktopCapabilities(connection: Connection, signal?: AbortSignal) {
  return apiFor(connection, signal).desktopCapabilities(signal)
}

export function fetchDesktopViews(connection: Connection, signal?: AbortSignal) {
  return apiFor(connection, signal).desktopViews()
}

export function fetchDesktopWaits(connection: Connection, signal?: AbortSignal) {
  return apiFor(connection, signal).desktopWaits(signal)
}

export function focusDesktopView(connection: Connection, params: Omit<DesktopFocusRequest, 'deviceId'>) {
  return apiFor(connection).desktopFocus({ ...params, deviceId: desktopDevice() })
}

export function viewFocusDesktopView(connection: Connection, params: DesktopViewFocusRequest) {
  return apiFor(connection).desktopViewFocus(params)
}

export function releaseDesktop(connection: Connection, leaseId?: number, resumeWaitId?: string) {
  return apiFor(connection).releaseDesktop(desktopDevice(), leaseId, resumeWaitId)
}

export function resumeDesktop(connection: Connection, params: Omit<DesktopResumeRequest, 'deviceId'>) {
  return apiFor(connection).resumeDesktop({ ...params, deviceId: desktopDevice() })
}

export function cancelDesktopWait(connection: Connection, waitId: string) {
  return apiFor(connection).cancelDesktopWait({ waitId })
}
