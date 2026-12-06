import type { IncomingMessage, ServerResponse } from 'node:http'
import { agyAuthCancelRequestSchema, agyAuthCompleteRequestSchema, agyAuthLogoutRequestSchema, agyAuthStartRequestSchema } from '@hachimi/protocol'
import type { AuthPrincipal } from '../services/auth.ts'
import type { createAgyAuth } from '../services/agy-auth.ts'
import { sendLocalizedError } from './http-i18n.ts'
import { readJson, sendJson } from './json.ts'

export async function agyAuthRoute(request: IncomingMessage, response: ServerResponse, path: string,
  auth: ReturnType<typeof createAgyAuth>, principal: AuthPrincipal) {
  if (request.method === 'GET' && path === '/api/agy/auth/status') return sendJson(response, 200, await auth.status(principal))
  if (request.method !== 'POST') return sendLocalizedError(request, response, 404, '资源不存在')
  if (principal.role !== 'owner') return sendJson(response, 403, { error: 'forbidden' })
  if (request.headers.expect === '100-continue') response.writeContinue()
  switch (path) {
    case '/api/agy/auth/login/start': {
      const { mode } = await readJson(request, agyAuthStartRequestSchema, 4096)
      return sendJson(response, 201, await auth.start(mode, principal))
    }
    case '/api/agy/auth/login/complete': {
      const { attemptId, code } = await readJson(request, agyAuthCompleteRequestSchema, 16384)
      return sendJson(response, 202, await auth.complete(attemptId, code, principal))
    }
    case '/api/agy/auth/login/cancel': {
      const { attemptId } = await readJson(request, agyAuthCancelRequestSchema, 4096)
      await auth.cancel(attemptId, principal)
      return sendJson(response, 204)
    }
    case '/api/agy/auth/logout':
      await readJson(request, agyAuthLogoutRequestSchema, 4096)
      await auth.logout(principal)
      return sendJson(response, 204)
    default: return sendLocalizedError(request, response, 404, '资源不存在')
  }
}
