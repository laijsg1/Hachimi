import type { IncomingMessage, ServerResponse } from 'node:http'
import { cancelTurnRequestSchema, primaryMessageRequestSchema, steerRequestSchema, taskThreadCreateSchema } from '@hachimi/protocol'
import type { Gateway } from '../services/gateway.ts'
import { integer, readJson, RequestError, sendJson } from './json.ts'
import { page } from './workbench.ts'

const creationPath = '/api/task-threads'
const cancelBody = cancelTurnRequestSchema.omit({ expectedTurnId: true })
const steerBody = steerRequestSchema.omit({ expectedTurnId: true })

export function isTaskThreadPath(path: string) {
  return path === creationPath || path.startsWith(creationPath + '/')
}

export async function taskThreadRoute(request: IncomingMessage, response: ServerResponse, url: URL, gateway: Gateway) {
  const { pathname, searchParams } = url
  const { taskThreads } = gateway
  const { method } = request
  const posting = () => {
    if (!gateway.interactiveEnabled) throw new RequestError(503, '交互任务已停用')
  }
  if (pathname === creationPath) {
    if (method === 'GET') return sendJson(response, 200, taskThreads.list())
    if (method === 'POST') {
      posting()
      return sendJson(response, 200, taskThreads.create(await readJson(request, taskThreadCreateSchema)))
    }
  }
  const origin = /^\/api\/task-threads\/source\/([a-zA-Z0-9_-]{1,160})$/u.exec(pathname)?.[1]
  if (method === 'GET' && origin) {
    return sendJson(response, 200, searchParams.get('title') === '1' ? await taskThreads.sourceTitle(origin) : taskThreads.source(origin, true))
  }
  const route = /^\/api\/task-threads\/([a-f0-9-]{36})\/(bootstrap|messages|tasks|source|stop|turns\/([a-f0-9-]{36})\/(cancel|steer))$/u.exec(pathname)
  if (!route?.[1]) return sendJson(response, 404, { error: '资源不存在' })
  const [, id, endpoint, turnId, action] = route
  if (method === 'GET' && endpoint === 'source') return sendJson(response, 200, taskThreads.source(id, false))
  if (method === 'GET' && endpoint === 'bootstrap') {
    return sendJson(response, 200, taskThreads.bootstrap(id, integer(searchParams, 'limit', 1, 100) ?? 50,
      integer(searchParams, 'taskLimit', 1, 100) ?? 20))
  }
  if (method === 'GET' && endpoint === 'tasks') {
    return sendJson(response, 200, taskThreads.tasks(id, integer(searchParams, 'limit', 1, 100) ?? 20,
      integer(searchParams, 'offset', 0, Number.MAX_SAFE_INTEGER) ?? 0, searchParams.get('view') === 'panel'))
  }
  if (method === 'GET' && endpoint === 'messages') return sendJson(response, 200, { messages: taskThreads.messages(id, page(searchParams)) })
  if (method === 'POST' && endpoint === 'messages') {
    posting()
    return sendJson(response, 200, taskThreads.post(id, await readJson(request, primaryMessageRequestSchema)))
  }
  if (method === 'POST' && endpoint === 'stop') {
    const body = await readJson(request, cancelTurnRequestSchema)
    return sendJson(response, 202, taskThreads.stop(id, body.expectedTurnId, body.expectedGeneration))
  }
  if (method === 'POST' && turnId && action) {
    const body = action === 'steer' ? await readJson(request, steerBody) : await readJson(request, cancelBody)
    const instruction = 'instruction' in body && typeof body.instruction === 'string' ? body.instruction : undefined
    return sendJson(response, 202, taskThreads.stop(id, turnId, body.expectedGeneration, instruction))
  }
  return sendJson(response, 404, { error: '资源不存在' })
}
