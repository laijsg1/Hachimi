import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  desktopCancelWaitRequestSchema,
  desktopCapabilitiesSchema, desktopFocusRequestSchema, desktopReleaseRequestSchema,
  desktopResumeRequestSchema, desktopTicketRequestSchema, desktopViewFocusRequestSchema,
  desktopViewFocusResponseSchema,
} from '@hachimi/protocol'
import type { DesktopTakeoverWait } from '@hachimi/protocol'
import type { AuthPrincipal, GatewayAuth } from '../services/auth.ts'
import type { DesktopLease } from '../services/desktop-lease.ts'
import type { Gateway } from '../services/gateway.ts'
import { localizeHttpError, sendLocalizedError } from './http-i18n.ts'
import { readJson, sendJson } from './json.ts'

export function desktopCapabilitiesRoute(response: ServerResponse, gateway: Gateway, request?: IncomingMessage) {
  const caps = typeof gateway.desktopCapabilities === 'function'
    ? gateway.desktopCapabilities()
    : gateway.desktop
      ? (gateway.desktop.transport === 'screencast'
        ? { transport: 'screencast' as const, nativeWindowSupported: false, browserMode: gateway.desktop.getBrowserMode() }
        : { transport: 'vnc' as const, nativeWindowSupported: false, browserMode: 'external' as const })
      : undefined
  if (!caps) return sendLocalizedError(request, response, 404, '资源不存在')
  return sendJson(response, 200, desktopCapabilitiesSchema.parse(caps))
}

export type DesktopTakeoverService = {
  listWaits: (now?: number) => DesktopTakeoverWait[]
  findWait: (waitId: string) => { id: string; scopeId: string } | undefined
  reconcileWaits: (params: {
    now: number
    daemonConnected: boolean
    daemonInstanceId?: string
    browserEpoch?: number
    views?: readonly { scopeId: string; incarnation: number; windowAlive: boolean }[]
    activeTakeoverScopeId?: string
  }) => number
  cancelWait: (waitId: string, now?: number) => boolean
  resumeWait: (params: {
    waitId: string
    scopeId: string
    daemonInstanceId: string
    browserEpoch: number
    scopeIncarnation: number
    windowAlive: boolean
  }) => { ok: true; turnId: string } | { ok: false; error: string }
}

function resumeErrorStatus(error: string): number {
  return error === 'takeover_wait_missing' ? 404 : 409
}

export async function desktopRoute(
  request: IncomingMessage,
  response: ServerResponse,
  desktop: DesktopLease,
  action: 'views' | 'waits' | 'ticket' | 'focus' | 'view_focus' | 'release' | 'resume' | 'cancel_wait',
  principal: AuthPrincipal,
  auth: GatewayAuth,
  takeover?: DesktopTakeoverService,
) {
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
    if (action === 'waits') {
      if (desktop.control) {
        const authority = await desktop.getLiveAuthority(signal)
        if (!auth.active(principal.id)) return unauthorized()
        if (authority.connected) {
          const expired = takeover?.reconcileWaits({
            now: Date.now(),
            daemonConnected: true,
            daemonInstanceId: authority.daemonInstanceId,
            browserEpoch: authority.browserEpoch,
            views: authority.views,
            activeTakeoverScopeId: desktop.getActiveTakeoverScopeId(),
          }) ?? 0
          if (expired > 0) desktop.notifyWaitsChanged()
        } else {
          takeover?.reconcileWaits({
            now: Date.now(),
            daemonConnected: false,
            activeTakeoverScopeId: desktop.getActiveTakeoverScopeId(),
          })
        }
      } else {
        const expired = takeover?.reconcileWaits({
          now: Date.now(),
          daemonConnected: false,
          daemonInstanceId: 'local',
          browserEpoch: 1,
          activeTakeoverScopeId: desktop.getActiveTakeoverScopeId(),
        }) ?? 0
        if (expired > 0) desktop.notifyWaitsChanged()
        if (!auth.active(principal.id)) return unauthorized()
      }
      const waits = takeover?.listWaits(Date.now()) ?? []
      return sendJson(response, 200, { waits, revision: desktop.getRevision() })
    }
    if (action === 'ticket') {
      const { deviceId, protocol, mode, ...target } = await readJson(request, desktopTicketRequestSchema)
      if (!auth.active(principal.id)) return unauthorized()
      const legacy = protocol !== 2 && target.scopeId === undefined
      const ticket = await desktop.issueV2({
        deviceId: device(deviceId), principalId: principal.id, mode, legacy, signal,
        isAuthorized: () => auth.active(principal.id),
        ...(!legacy && target),
      })
      if (!auth.active(principal.id)) return unauthorized()
      if (ticket) return sendJson(response, 200, legacy ? { ticket: ticket.ticket, expiresAtMs: ticket.expiresAtMs } : ticket)
    } else if (action === 'focus') {
      const { deviceId, scopeId, ...target } = await readJson(request, desktopFocusRequestSchema)
      if (!auth.active(principal.id)) return unauthorized()
      const result = await desktop.focusV2({ deviceId: device(deviceId), principalId: principal.id, targetScopeId: scopeId, ...target, signal })
      return result.ok ? sendJson(response, 200, result) : sendJson(response, result.status, { error: result.error })
    } else if (action === 'view_focus') {
      const { scopeId, ...target } = await readJson(request, desktopViewFocusRequestSchema)
      if (!auth.active(principal.id)) return unauthorized()
      const result = await desktop.viewFocus({ targetScopeId: scopeId, ...target, signal })
      if (!auth.active(principal.id)) return unauthorized()
      return result.ok
        ? sendJson(response, 200, desktopViewFocusResponseSchema.parse(result))
        : sendJson(response, result.status, { error: result.error })
    } else if (action === 'release') {
      const { deviceId, leaseId, resumeWaitId } = await readJson(request, desktopReleaseRequestSchema)
      if (!auth.active(principal.id)) return unauthorized()
      if (!resumeWaitId) {
        const rel = await desktop.releaseV2(device(deviceId), principal.id, leaseId)
        if (rel.ok) return sendJson(response, 204)
      } else {
        if (!takeover) return sendJson(response, 503, { error: 'desktop_takeover_unavailable' })
        const preWait = takeover.findWait(resumeWaitId)
        if (!preWait) return sendJson(response, 404, { error: 'takeover_wait_missing' })
        const outcome = await desktop.releaseAndRun(
          device(deviceId),
          principal.id,
          leaseId,
          { awaitUnfence: true, expectedScopeId: preWait.scopeId, signal },
          async (rel) => {
            if (!rel.ok) {
              if (rel.scopeMismatch) {
                return { status: 409 as const, body: { error: 'takeover_scope_mismatch' } }
              }
              return rel.unfenceFailed
                ? { status: 503 as const, body: { error: 'desktop_unfence_failed' } }
                : { status: 409 as const, body: { error: localizeHttpError('云电脑正由其他设备或任务控制', request) } }
            }
            if (!rel.released || !rel.unfenced) {
              return { status: 409 as const, body: { error: 'takeover_lease_stale' } }
            }
            if (!auth.active(principal.id)) {
              return { status: 401 as const, body: { error: 'unauthorized' } }
            }
            const authority = await desktop.getLiveAuthority(signal)
            if (!auth.active(principal.id)) {
              return { status: 401 as const, body: { error: 'unauthorized' } }
            }
            if (!authority.connected || authority.daemonFence !== 'open') {
              return { status: 503 as const, body: { error: 'desktop_released_resume_unavailable', released: true } }
            }
            const wait = takeover.findWait(resumeWaitId)
            if (!wait) {
              return { status: 404 as const, body: { error: 'takeover_wait_missing' } }
            }
            if (wait.scopeId !== rel.scopeId) {
              return { status: 409 as const, body: { error: 'takeover_scope_mismatch' } }
            }
            const view = authority.views.find((candidate) => candidate.scopeId === wait.scopeId)
            const scopeIncarnation = desktop.control ? (view?.incarnation ?? -1) : (view?.incarnation ?? 0)
            const windowAlive = desktop.control ? Boolean(view?.windowAlive) : (view ? view.windowAlive : true)
            const resumed = takeover.resumeWait({
              waitId: resumeWaitId,
              scopeId: wait.scopeId,
              daemonInstanceId: authority.daemonInstanceId,
              browserEpoch: authority.browserEpoch,
              scopeIncarnation,
              windowAlive,
            })
            if (!resumed.ok) {
              return { status: resumeErrorStatus(resumed.error), body: { error: resumed.error } }
            }
            return { status: 200 as const, body: { ok: true as const, resumed: true, turnId: resumed.turnId } }
          },
        )
        return sendJson(response, outcome.status, outcome.body)
      }
    } else if (action === 'resume') {
      const { waitId, scopeId } = await readJson(request, desktopResumeRequestSchema)
      if (!auth.active(principal.id)) return unauthorized()
      if (!takeover) return sendJson(response, 503, { error: 'desktop_takeover_unavailable' })
      const outcome = await desktop.runWithoutTakeover(async () => {
        if (desktop.manualControl()) {
          return { status: 409 as const, body: { error: localizeHttpError('云电脑正由其他设备或任务控制', request) } }
        }
        const authority = await desktop.getLiveAuthority(signal)
        if (!auth.active(principal.id)) {
          return { status: 401 as const, body: { error: 'unauthorized' } }
        }
        if (!authority.connected || authority.daemonFence !== 'open') {
          return { status: 503 as const, body: { error: 'desktop_unavailable' } }
        }
        const view = authority.views.find((candidate) => candidate.scopeId === scopeId)
        const scopeIncarnation = desktop.control ? (view?.incarnation ?? -1) : (view?.incarnation ?? 0)
        const windowAlive = desktop.control ? Boolean(view?.windowAlive) : (view ? view.windowAlive : true)
        const resumed = takeover.resumeWait({
          waitId,
          scopeId,
          daemonInstanceId: authority.daemonInstanceId,
          browserEpoch: authority.browserEpoch,
          scopeIncarnation,
          windowAlive,
        })
        if (!resumed.ok) {
          return { status: resumeErrorStatus(resumed.error), body: { error: resumed.error } }
        }
        return { status: 200 as const, body: { ok: true as const, resumed: true, turnId: resumed.turnId } }
      })
      return sendJson(response, outcome.status, outcome.body)
    } else {
      const { waitId } = await readJson(request, desktopCancelWaitRequestSchema)
      if (!auth.active(principal.id)) return unauthorized()
      takeover?.cancelWait(waitId, Date.now())
      return sendJson(response, 204)
    }
    return sendLocalizedError(request, response, 409, '云电脑正由其他设备或任务控制')
  } finally {
    response.off('close', close)
  }
}
