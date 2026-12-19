import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  cancelTurnRequestSchema, projectMessageV2Legacy, projectMessageV2V3, projectMessageV2V4, projectMessageV2V5,
  projectMessageV2V6, projectMessageV2V7, projectTaskThreadMessage, projectTaskThreadMessageV1, projectTaskThreadV1,
  sessionConfigPatchSchema, steerRequestSchema, taskThreadCompactRequestSchema, taskThreadCreateSchema,
  taskThreadMessageRequestSchema, taskThreadStartRequestSchema,
} from '@hachimi/protocol'
import type { Gateway } from '../services/gateway.ts'
import { sendLocalizedError } from './http-i18n.ts'
import { integer, readJson, RequestError, sendJson } from './json.ts'
import { page, parseTaskThreadsVersion } from './workbench.ts'

const creationPath = '/api/task-threads'
const cancelBody = cancelTurnRequestSchema.omit({ expectedTurnId: true })
const steerBody = steerRequestSchema.omit({ expectedTurnId: true })
const configBody = sessionConfigPatchSchema.refine((value) => Boolean(value.model || value.thoughtLevel || value.routingMode))

export function isTaskThreadPath(path: string) {
  return path === creationPath || path.startsWith(creationPath + '/')
}

export async function taskThreadRoute(request: IncomingMessage, response: ServerResponse, url: URL, gateway: Gateway) {
  const { pathname, searchParams } = url
  const { taskThreads } = gateway
  const level = parseTaskThreadsVersion(searchParams)
  const legacyThreadView = level < 2
  const projectMessage = level === 0 ? projectTaskThreadMessage : level === 1 ? projectTaskThreadMessageV1 : level === 2 ? projectMessageV2Legacy : projectMessageV2V3
  const respond = <T extends object>(status: number, body: T) => {
    if (!legacyThreadView) return sendJson(response, status, body)
    if ('taskThread' in body && body.taskThread && typeof body.taskThread === 'object') {
      return sendJson(response, status, {
        ...body,
        taskThread: projectTaskThreadV1(body.taskThread as Parameters<typeof projectTaskThreadV1>[0]),
      })
    }
    if ('taskThreads' in body && Array.isArray(body.taskThreads)) {
      return sendJson(response, status, {
        ...body,
        taskThreads: body.taskThreads.map((thread) => projectTaskThreadV1(thread as Parameters<typeof projectTaskThreadV1>[0])),
      })
    }
    return sendJson(response, status, body)
  }
  const { method } = request
  const posting = () => {
    if (!gateway.interactiveEnabled) throw new RequestError(503, '交互任务已停用')
  }
  if (pathname === creationPath) {
    if (method === 'GET') return respond(200, taskThreads.list())
    if (method === 'POST') {
      posting()
      return respond(200, taskThreads.create(await readJson(request, taskThreadCreateSchema)))
    }
  }
  const origin = /^\/api\/task-threads\/source\/([a-zA-Z0-9_-]{1,160})$/u.exec(pathname)?.[1]
  if (method === 'GET' && origin) {
    return sendJson(response, 200, searchParams.get('title') === '1' ? await taskThreads.sourceTitle(origin) : taskThreads.source(origin, true))
  }
  const route = /^\/api\/task-threads\/([a-f0-9-]{36})\/(bootstrap|messages|items|tasks|source|stop|config|start|dismiss|compact|turns\/([a-f0-9-]{36})\/(cancel|steer))$/u.exec(pathname)
  if (!route?.[1]) return sendLocalizedError(request, response, 404, '资源不存在')
  const [, id, endpoint, turnId, action] = route
  if (method === 'GET' && endpoint === 'source') return sendJson(response, 200, taskThreads.source(id, false))
  if (method === 'GET' && endpoint === 'bootstrap') {
    const effectiveLevel = level >= 8 && !taskThreads.itemsSupported() ? 7 : level
    const snapshot = taskThreads.bootstrap(id, integer(searchParams, 'limit', 1, 100) ?? 50,
      integer(searchParams, 'taskLimit', 1, 100) ?? 20, effectiveLevel >= 8)
    return respond(200, effectiveLevel >= 3 ? {
      ...snapshot,
      ...(effectiveLevel === 3 && { tailMessages: snapshot.tailMessages.map(projectMessageV2V3) }),
      ...(effectiveLevel === 4 && { tailMessages: snapshot.tailMessages.map(projectMessageV2V4) }),
      ...(effectiveLevel === 5 && { tailMessages: snapshot.tailMessages.map(projectMessageV2V5) }),
      ...(effectiveLevel === 6 && { tailMessages: snapshot.tailMessages.map(projectMessageV2V6) }),
      ...(effectiveLevel === 7 && { tailMessages: snapshot.tailMessages.map(projectMessageV2V7) }),
      taskThreadsLevel: effectiveLevel,
      activeTurnStreams: taskThreads.activeTurnStreams(id),
    } : { ...snapshot, tailMessages: snapshot.tailMessages.map(projectMessage) })
  }
  if (method === 'GET' && endpoint === 'items') {
    const itemPage = { ...page(searchParams), limit: integer(searchParams, 'limit', 1, 100) ?? 100 }
    return sendJson(response, 200, taskThreads.items(id, itemPage))
  }
  if (method === 'GET' && endpoint === 'tasks') {
    return sendJson(response, 200, taskThreads.tasks(id, integer(searchParams, 'limit', 1, 100) ?? 20,
      integer(searchParams, 'offset', 0, Number.MAX_SAFE_INTEGER) ?? 0, searchParams.get('view') === 'panel'))
  }
  if (method === 'GET' && endpoint === 'messages') {
    const messages = taskThreads.messages(id, page(searchParams))
    return sendJson(response, 200, {
      messages: level >= 8 ? messages
        : level === 7 ? messages.map(projectMessageV2V7)
        : level === 6 ? messages.map(projectMessageV2V6)
        : level === 5 ? messages.map(projectMessageV2V5)
        : level === 4 ? messages.map(projectMessageV2V4)
        : messages.map(projectMessage),
    })
  }
  if (method === 'POST' && endpoint === 'messages') {
    posting()
    return sendJson(response, 200, taskThreads.post(id, await readJson(request, taskThreadMessageRequestSchema)))
  }
  if (method === 'PATCH' && endpoint === 'config') {
    return sendJson(response, 200, taskThreads.patchConfig(id, await readJson(request, configBody)))
  }
  if (method === 'POST' && endpoint === 'start') {
    posting()
    const hasContentType = typeof request.headers['content-type'] === 'string' && request.headers['content-type'].trim() !== ''
    const body = hasContentType || (request.headers['content-length'] && request.headers['content-length'] !== '0')
      ? await readJson(request, taskThreadStartRequestSchema)
      : {}
    return sendJson(response, 200, taskThreads.start(id, body))
  }
  if (method === 'POST' && endpoint === 'dismiss') {
    return sendJson(response, 200, taskThreads.dismiss(id))
  }
  if (method === 'POST' && endpoint === 'compact') {
    posting()
    return sendJson(response, 200, taskThreads.compact(id, await readJson(request, taskThreadCompactRequestSchema)))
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
  return sendLocalizedError(request, response, 404, '资源不存在')
}
