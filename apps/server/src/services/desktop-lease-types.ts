import { createHash } from 'node:crypto'
import type { DesktopBrowserMode, DesktopMode, DesktopTransport } from '@hachimi/protocol'
import type { DesktopControlClient, DesktopControlView } from './desktop-control-client.ts'

export interface DesktopInputGate {
  latestCutover(): number
  isOpen(): boolean
  open(cutoverSeq?: number): void
  close(): void
  releaseHeldInputs(): void
  awaitCutoverMarker(cutoverSeq: number, timeoutMs?: number): Promise<boolean>
  drainServerFence(timeoutMs?: number): Promise<'ok' | 'unsupported' | 'failed'>
}

export type DesktopLeaseState =
  | 'none'
  | 'acquiring'
  | 'ticketed'
  | 'consumed'
  | 'connected'
  | 'switching'
  | 'grace'

export type DeviceLease = {
  leaseId: number
  deviceId: string
  principalId: string
  state: DesktopLeaseState
  targetScopeId: string
  boundTargetId?: string | null
  expectedOwnerId?: string
  expectedIncarnation?: number
  legacy: boolean
  expiresAt: number
  timerGen: number
  socketGen: number
  disconnect?: () => void
  gate?: DesktopInputGate
  pendingSwitch?: number
}

export type Ticket = {
  mode: DesktopMode
  principalId: string
  scopeId: string
  browserEpoch: number
  expiresAtMs: number
  lease?: DeviceLease
}

export const desktopLeaseLifetimeMs = 60_000

export function digestDesktopTicket(ticket: string) {
  return createHash('sha256').update(ticket).digest('hex')
}

export function desktopTarget(value: string) {
  const port = /^127\.0\.0\.1:([1-9]\d{0,4})$/u.exec(value)?.[1]
  if (!port || Number(port) > 65535) throw new Error('VNC 目标必须为 127.0.0.1:<port>')
  return { host: '127.0.0.1', port: Number(port) }
}

export type DesktopLeaseOptions = {
  now?: () => number
  control?: DesktopControlClient
  controllerEpoch?: number
  multiWorker?: boolean
  transport?: DesktopTransport
  initialBrowserMode?: DesktopBrowserMode
  onStateChanged?: (revision: number) => void
  onRebaseWaits?: (params: { now: number; daemonInstanceId: string; previousEpoch: number; browserEpoch: number; views: readonly DesktopControlView[] }) => void
  onExpireWaits?: (params: {
    now: number
    daemonConnected: boolean
    daemonInstanceId?: string
    browserEpoch?: number
    views?: readonly DesktopControlView[]
    activeTakeoverScopeId?: string
  }) => number
}
