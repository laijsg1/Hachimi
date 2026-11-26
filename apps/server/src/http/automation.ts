import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  createRoutineSchema, heartbeatPatchRequestSchema, routinePreviewRequestSchema, runNowRequestSchema, updateRoutineSchema,
} from '@hachimi/protocol'
import type { Gateway } from '../services/gateway.ts'
import { readJson, RequestError, sendJson } from './json.ts'

export function isAutomationPath(path: string) {
  return path === '/api/heartbeat' || path === '/api/routines' || path.startsWith('/api/routines/')
}

export async function automationRoute(request: IncomingMessage, response: ServerResponse, path: string, gateway: Gateway) {
  const { method } = request
  const { routines, heartbeat } = gateway
  if (path === '/api/heartbeat') {
    if (method === 'GET') return sendJson(response, 200, await heartbeat.status())
    if (method === 'PATCH') return sendJson(response, 200, await heartbeat.patch(await readJson(request, heartbeatPatchRequestSchema)))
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
