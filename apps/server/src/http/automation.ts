import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  ambientGrantChangeSchema, watchApprovalSchema, createRoutineSchema, heartbeatPatchRequestSchema, routinePreviewRequestSchema, runNowRequestSchema, updateRoutineSchema,
} from '@hachimi/protocol'
import type { AmbientResponse, HeartbeatStatusResponse } from '@hachimi/protocol'
import type { Gateway } from '../services/gateway.ts'
import { localizeActiveHours, localizeAmbientLabel, localizeAmbientScopeHint, localizeHeartbeatPauseReason } from './http-i18n.ts'
import { readJson, RequestError, sendJson } from './json.ts'

function localizeHeartbeat(status: HeartbeatStatusResponse, request: IncomingMessage): HeartbeatStatusResponse {
  return status.pauseReason === null
    ? status
    : { ...status, pauseReason: localizeHeartbeatPauseReason(status.pauseReason, request) }
}

function localizeAmbientState<T extends AmbientResponse>(state: T, request: IncomingMessage): T {
  const grants = state.grants.map((grant) => ({
    ...grant,
    label: grant.connectorKind === 'chat' ? localizeAmbientLabel(grant.label, request) : grant.label,
    scopeHint: localizeAmbientScopeHint(grant.scopeHint, request),
    ...(grant.upgradeAvailable && {
      upgradeAvailable: {
        ...grant.upgradeAvailable,
        scopeHint: localizeAmbientScopeHint(grant.upgradeAvailable.scopeHint, request),
      },
    }),
  }))
  return {
    ...state,
    activeHours: localizeActiveHours(state.activeHours, request),
    grants,
  }
}

export function isAutomationPath(path: string) {
  return path === '/api/ambient' || path.startsWith('/api/ambient/') || path === '/api/heartbeat' || path === '/api/routines' || path.startsWith('/api/routines/') || /^\/api\/reminders\/[^/]+\/run-now$/u.test(path)
}

export async function automationRoute(request: IncomingMessage, response: ServerResponse, path: string, gateway: Gateway) {
  const { method } = request
  if (path === '/api/ambient' || path.startsWith('/api/ambient/')) return ambientRoute(request, response, path, gateway.ambient)
  const reminder = /^\/api\/reminders\/([a-f0-9-]+)\/run-now$/u.exec(path)?.[1]
  if (reminder && method === 'POST') {
    const { idempotencyKey } = await readJson(request, runNowRequestSchema)
    const runId = gateway.reminders.runNow(reminder, idempotencyKey)
    if (runId === null) throw new RequestError(503, '提醒调度已停用')
    if (runId) return sendJson(response, 200, { runId })
    throw new RequestError(404, '提醒不存在')
  }
  const { routines, heartbeat } = gateway
  if (path === '/api/heartbeat') {
    if (method === 'GET') return sendJson(response, 200, localizeHeartbeat(await heartbeat.status(), request))
    if (method === 'PATCH') return sendJson(response, 200, localizeHeartbeat(await heartbeat.patch(await readJson(request, heartbeatPatchRequestSchema)), request))
  } else if (path === '/api/routines') {
    if (method === 'GET') return sendJson(response, 200, { routines: routines.list() })
    if (method === 'POST') return sendJson(response, 201, routines.create(await readJson(request, createRoutineSchema)))
  } else if (path === '/api/routines/preview') {
    if (method === 'POST') return sendJson(response, 200, routines.preview(await readJson(request, routinePreviewRequestSchema)))
  } else {
    const match = /^\/api\/routines\/([a-f0-9-]+)(\/run-now)?$/u.exec(path)
    if (match?.[1]) {
      const [, id, runNow] = match
      if (runNow) {
        if (method === 'POST') {
          const { idempotencyKey } = await readJson(request, runNowRequestSchema)
          const run = routines.runNow(id, idempotencyKey)
          if (run) return sendJson(response, 200, run)
        }
      } else {
        if (method === 'DELETE' && routines.delete(id)) return sendJson(response, 204)
        if (method === 'PATCH') {
          const routine = routines.update(id, await readJson(request, updateRoutineSchema))
          if (routine) return sendJson(response, 200, routine)
        }
      }
    }
  }
  throw new RequestError(404, '资源不存在')
}

async function ambientRoute(request: IncomingMessage, response: ServerResponse, path: string, ambient: Gateway['ambient']) {
  if (request.method === 'GET' && path === '/api/ambient') {
    const url = new URL(request.url ?? path, 'http://localhost')
    const state = ambient.list()
    if (url.searchParams.get('v') === '2' || request.headers['x-hachimi-ambient-version'] === '2') {
      return sendJson(response, 200, localizeAmbientState(state, request))
    }
    const chatGrantIds = new Set(state.grants.filter((grant) => grant.connectorKind === 'chat').map((grant) => grant.id))
    const grants = state.grants
      .filter((grant) => grant.connectorKind !== 'chat')
      .map(({ backfill: _backfill, upgradeAvailable: _upgrade, ...grant }) => ({
        ...grant,
        scopeHint: localizeAmbientScopeHint(grant.scopeHint, request),
      }))
    const watches = state.watches
      .filter((watch) => !chatGrantIds.has(watch.sourceGrantId))
      .map(({ origin: _origin, ...watch }) => (watch.entityKind === 'news' ? { ...watch, entityKind: 'topic' } : watch))
    return sendJson(response, 200, { ...state, activeHours: localizeActiveHours(state.activeHours, request), grants, watches })
  }
  const source = /^\/api\/ambient\/sources\/([a-f0-9-]+)$/u.exec(path)?.[1]
  if (source && request.method === 'PATCH') {
    ambient.grant(source, await readJson(request, ambientGrantChangeSchema))
    return sendJson(response, 204)
  }
  const watch = /^\/api\/ambient\/watches\/([a-f0-9-]+)$/u.exec(path)?.[1]
  if (watch && request.method === 'POST') {
    const { resolvedPublicQuery } = await readJson(request, watchApprovalSchema)
    ambient.watch(watch, resolvedPublicQuery)
    return sendJson(response, 204)
  }
  if (watch && request.method === 'DELETE') {
    ambient.watch(watch)
    return sendJson(response, 204)
  }
  throw new RequestError(404, '资源不存在')
}
