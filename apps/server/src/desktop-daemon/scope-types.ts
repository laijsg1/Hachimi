import type { CDPSession, Dialog, FileChooser, Page } from 'playwright-core'
import type { DesktopFileHandoff } from './file-handoff.ts'
import type { LocalBrowserManager } from './local-browser.ts'
import type { X11WindowController } from './x11-client.ts'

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

const rawPlaywrightNoise = /BrowserType\.launchPersistentContext|Call log:|Browser logs:|--disable-features=|[╔╚║═]/iu

/** Sanitizes daemon/Playwright errors into a short single-line message (<= 160 chars). */
export function sanitizeDesktopErrorMessage(error: unknown, fallback: string, maxLength = 160): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  if (!raw.trim()) return fallback
  if (rawPlaywrightNoise.test(raw) || raw.includes('\n')) {
    const firstLine = raw.split(/\r?\n/u).map((line) => line.trim()).find(Boolean) ?? ''
    if (!firstLine || rawPlaywrightNoise.test(firstLine) || /\s--[a-z0-9-]+/u.test(firstLine)) {
      return fallback
    }
    return firstLine.length > maxLength ? `${firstLine.slice(0, maxLength - 1)}…` : firstLine
  }
  const normalized = raw.replace(/\s+/gu, ' ').trim()
  if (!normalized || /\s--[a-z0-9-]+/u.test(normalized)) return fallback
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 1)}…` : normalized
}

export type UrlSecurityPolicy = {
  deniedPorts: ReadonlySet<number>
  deniedHosts?: ReadonlySet<string>
}

export type BrowserMode = 'headless' | 'external'

export type FocusStrategy = 'x11' | 'cdp-direct'

export type TakeoverState = {
  scopeTakeoverGen: number
  browserRestartGen: number
  globalTakeoverGen: number
}

function normalizePolicyHost(rawHost: string): string {
  return rawHost.trim().toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.$/u, '')
}

function isLoopbackHost(rawHost: string): boolean {
  const host = normalizePolicyHost(rawHost)
  if (!host) return false
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (host === '0.0.0.0' || host === '::1' || host === '::') return true
  if (/^127(?:\.\d{1,3}){3}$/u.test(host)) return true
  if (/^::ffff:(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|0:0)$/u.test(host)) return true
  return false
}

function effectiveUrlPort(parsed: URL): number {
  if (parsed.port) return Number.parseInt(parsed.port, 10)
  return parsed.protocol === 'https:' ? 443 : 80
}

function isBlockedLocalPort(parsed: URL, policy?: UrlSecurityPolicy): boolean {
  if (!policy || policy.deniedPorts.size === 0) return false
  const port = effectiveUrlPort(parsed)
  if (!policy.deniedPorts.has(port)) return false
  const host = normalizePolicyHost(parsed.hostname)
  if (isLoopbackHost(host)) return true
  if (!policy.deniedHosts || policy.deniedHosts.size === 0) return false
  if (policy.deniedHosts.has(host)) return true
  for (const denied of policy.deniedHosts) {
    if (normalizePolicyHost(denied) === host) return true
  }
  return false
}

/** Returns true only for http:, https:, or exact about:blank URLs not targeting a denied local port. */
export function isAllowedWorkerUrl(rawUrl: string, policy?: UrlSecurityPolicy): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    return !isBlockedLocalPort(parsed, policy)
  }
  return parsed.href === 'about:blank'
}

/** Validates that a Worker target URL uses http:, https:, or exact about:blank and avoids denied local ports. */
export function assertAllowedWorkerUrl(rawUrl: string, policy?: UrlSecurityPolicy): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new DesktopDaemonError('forbidden_url_scheme', 403, `Invalid URL: ${rawUrl}`)
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    if (isBlockedLocalPort(parsed, policy)) {
      throw new DesktopDaemonError(
        'forbidden_local_port',
        403,
        `Port ${effectiveUrlPort(parsed)} on local host is forbidden in worker scope`,
      )
    }
    return parsed
  }
  if (parsed.href === 'about:blank') {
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

export type ObservedPageState = {
  url: string
  title: string
  ariaHash: string
  docEpoch: number
  loaderId: string
  frameId: string
  takeoverGen: number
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
  lastObservedPage?: ObservedPageState | null
  lastTakeoverAriaRejectKey?: string | null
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
  evicting?: boolean
  windowIds: Set<number>
  targetIds: Set<string>
  xids: Set<number>
  activeTargetId: string | null
  inFlightOps: number
  laneRevision: number
  takeoverGen: number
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
  fencedScopeId?: string | null
  browserMode?: BrowserMode
  views: DesktopViewSnapshot[]
}

export type DaemonControlEvent =
  | { type: 'views_changed'; browserEpoch: number; views: DesktopViewSnapshot[]; focusedScopeId?: string | null }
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

export type ViewFocusRequest = {
  controllerEpoch: number
  controlSeq: number
  browserEpoch: number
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

export type DesktopScopeControllerOptions = (
  | { cdpEndpoint: string; localBrowser?: undefined }
  | { localBrowser: LocalBrowserManager; cdpEndpoint?: undefined }
) & {
  lazyStart?: boolean
  focusStrategy?: FocusStrategy
  x11?: X11WindowController
  files?: DesktopFileHandoff
  reconnectIntervalMs?: number
  focusVerifyTimeoutMs?: number
  maxWorkerScopes?: number
  scopeIdleTtlMs?: number
}
