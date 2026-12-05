import type { CDPSession, Dialog, FileChooser, Page } from 'playwright-core'

export class DesktopDaemonError extends Error {
  readonly code: string
  readonly status: number
  readonly retryable: boolean

  constructor(code: string, status = 400, message?: string, retryable = false) {
    super(message ?? code)
    this.code = code
    this.status = status
    this.retryable = retryable
  }
}

/** Returns true only for http:, https:, or exact about:blank URLs. */
export function isAllowedWorkerUrl(rawUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    return true
  }
  return parsed.href === 'about:blank'
}

/** Validates that a Worker target URL uses http:, https:, or exact about:blank. */
export function assertAllowedWorkerUrl(rawUrl: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new DesktopDaemonError('forbidden_url_scheme', 403, `Invalid URL: ${rawUrl}`)
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.href === 'about:blank') {
    return parsed
  }
  throw new DesktopDaemonError(
    'forbidden_url_scheme',
    403,
    `URL scheme "${parsed.protocol}" is not allowed in worker scope`,
  )
}

export type ConsoleEntry = {
  type: string
  text: string
  timestampMs: number
}

export type NetworkEntry = {
  method: string
  url: string
  status: number | null
  resourceType: string
  timestampMs: number
}

export type TargetSnapshotState = {
  refs: Map<string, string>
  targetId: string
  frameId: string
  loaderId: string
  docContextId: string
  snapshotGen: number
  takeoverGen: number
  docEpoch: number
}

export type TrackedTarget = {
  targetId: string
  cdpWindowId: number
  page: Page
  cdp: CDPSession
  scopeId: string
  mainFrameId: string
  frameIds: Set<string>
  loaderId: string
  docContextId: string
  docEpoch: number
  snapshotGen: number
  lastSnapshot: TargetSnapshotState | null
  createdAtMs: number
}

export type ScopeRecord = {
  scopeId: string
  label: string
  kind: 'main' | 'worker'
  ownerId: string
  incarnation: number
  grantGen: number
  grantActive: boolean
  windowIds: Set<number>
  targetIds: Set<string>
  xids: Set<number>
  activeTargetId: string | null
  inFlightOps: number
  laneRevision: number
  lastActiveAtMs: number
  needsAttention: boolean
  pendingDialogs: Dialog[]
  pendingFileChooser: FileChooser | null
  consoleMessages: ConsoleEntry[]
  networkRequests: NetworkEntry[]
  laneTail: Promise<void>
}

export type DesktopViewSnapshot = {
  scopeId: string
  label: string
  kind: 'main' | 'worker'
  ownerId: string
  incarnation: number
  tabCount: number
  activeUrl: string
  activeTitle: string
  needsAttention: boolean
  windowAlive: boolean
  lastActiveAtMs: number
}

export type DaemonStatusSnapshot = {
  daemonInstanceId: string
  browserEpoch: number
  controllerEpoch: number
  controlSeq: number
  cdpConnected: boolean
  cdpState: 'connecting' | 'connected' | 'reconnecting'
  daemonFence: 'open' | 'fenced' | 'cdp_suspended'
  daemonFenceOwner: number
  takeoverGen: number
  focusedScopeId: string | null
  views: DesktopViewSnapshot[]
}

export type DaemonControlEvent =
  | { type: 'views_changed'; browserEpoch: number; views: DesktopViewSnapshot[] }
  | { type: 'cdp_disconnected'; browserEpoch: number }
  | { type: 'cdp_reconnected'; browserEpoch: number; sameBrowser: boolean }
  | { type: 'browser_restarted'; browserEpoch: number }

export type CachedControlResult = {
  seq: number
  fingerprint: string
  result: unknown
}

export type FenceRequest = {
  controllerEpoch: number
  controlSeq: number
  browserEpoch: number
  leaseId: number
  targetScopeId: string
  expectedOwnerId?: string
  expectedIncarnation?: number
  drainTimeoutMs?: number
}

export type FocusRequest = {
  controllerEpoch: number
  controlSeq: number
  browserEpoch: number
  leaseId: number
  targetScopeId: string
  expectedOwnerId?: string
  expectedIncarnation?: number
}

export type UnfenceRequest = {
  controllerEpoch: number
  controlSeq: number
  browserEpoch: number
  leaseId: number
  restoreMain?: boolean
}

export type ReconcileRequest = {
  controllerEpoch: number
  allowEqualEpoch?: boolean
  expectedTakeoverGen?: number
  retireThroughSeq?: number
}

export type ScopeActivateRequest = {
  scopeId: string
  label: string
  ownerId: string
  grantGen: number
}

export type ScopeRevokeRequest = {
  scopeId: string
  grantGen: number
  closeWindows?: boolean
}
