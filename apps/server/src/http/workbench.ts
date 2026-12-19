import type { IncomingMessage, ServerResponse } from 'node:http'
import { commandWaitActionSchema, cancelTurnRequestSchema, cardRespondRequestSchema, memoryKeySchema, primaryMessageRequestSchema, projectMemoryState,
  sessionConfigPatchSchema, steerRequestSchema } from '@hachimi/protocol'
import { z } from 'zod'
import { maxUploadBytes } from '../services/attachments.ts'
import type { Gateway } from '../services/gateway.ts'
import { sendLocalizedError } from './http-i18n.ts'
import { integer, readJson, RequestError, sendJson } from './json.ts'

const cancelBody = cancelTurnRequestSchema.omit({ expectedTurnId: true })
const steerBody = steerRequestSchema.omit({ expectedTurnId: true })
const configBody = sessionConfigPatchSchema.refine((value) => Boolean(value.model || value.thoughtLevel || value.routingMode))
const attachmentId = z.uuid()

export function page(params: URLSearchParams) {
  const beforeSeq = integer(params, 'before_seq', 1)
  const afterSeq = integer(params, 'after_seq')
  if (beforeSeq !== undefined && afterSeq !== undefined) throw new RequestError(400, '分页方向只能选择一个')
  return { beforeSeq, afterSeq, limit: integer(params, 'limit', 1, 100) ?? 50 }
}

function capabilitiesPath(path: string) {
  return path === '/api/v2/capabilities' || path === '/api/workbench/capabilities'
}

export function isWorkbenchPath(path: string) {
  return capabilitiesPath(path) || path === '/api/v2/model-capabilities' || ['/api/primary/', '/api/memory', '/api/attachments', '/api/cards']
    .some((prefix) => path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : prefix + '/'))
}

function checkUploadLength(request: IncomingMessage) {
  const length = request.headers['content-length']
  if (length !== undefined && (!/^\d+$/u.test(length) || Number(length) > maxUploadBytes)) throw new RequestError(413, '上传请求过大')
}

async function readUpload(request: IncomingMessage) {
  const type = request.headers['content-type'] ?? ''
  const capacity = Number(request.headers['content-length'] ?? maxUploadBytes)
  const buffer = Buffer.allocUnsafe(capacity)
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk)) throw new RequestError(400, '上传请求无效')
    if (size + chunk.length > capacity) throw new RequestError(413, '上传请求过大')
    size += chunk.copy(buffer, size)
  }
  const bytes = buffer.subarray(0, size)
  if (!/^multipart\/form-data(?:\s*;|$)/iu.test(type)) {
    const name = request.headers['x-file-name']
    if (typeof name !== 'string') throw new RequestError(400, '缺少文件名')
    let decoded: string
    try { decoded = decodeURIComponent(name) } catch { throw new RequestError(400, '文件名无效') }
    return { name: decoded, bytes, type }
  }
  try {
    const form = await new Response(bytes, { headers: { 'content-type': type } }).formData()
    const fields = [...form.values()]
    const file = fields[0]
    if (fields.length !== 1 || !(file instanceof File)) throw new Error('expected one file')
    return { name: file.name, bytes: Buffer.from(await file.arrayBuffer()), type: file.type }
  } catch {
    throw new RequestError(400, '表单必须包含一个文件')
  }
}

async function upload(request: IncomingMessage, response: ServerResponse, gateway: Gateway) {
  checkUploadLength(request)
  const { attachments } = gateway.workbench
  const release = attachments.reserveUpload()
  const controller = new AbortController()
  const close = () => { controller.abort(); release() }
  response.once('close', close)
  try {
    if (request.headers.expect === '100-continue') response.writeContinue()
    const { name, bytes, type } = await readUpload(request)
    const result = await attachments.upload(name, bytes, type, controller.signal)
    sendJson(response, 200, result)
  } finally {
    response.removeListener('close', close)
    release()
  }
}

export function parseTaskThreadsVersion(params: URLSearchParams): 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 {
  const value = params.get('taskThreads')
  if (params.get('taskThreadsV8') === '1' || value === '8') return 8
  if (params.get('taskThreadsV7') === '1' || value === '7') return 7
  if (params.get('taskThreadsV6') === '1' || value === '6') return 6
  if (params.get('taskThreadsV5') === '1' || value === '5') return 5
  if (params.get('taskThreadsV4') === '1' || value === '4') return 4
  if (params.get('taskThreadsV3') === '1' || value === '3') return 3
  if (params.get('taskThreadsV2') === '1' || value === '2') return 2
  return value === '1' ? 1 : 0
}

export function memoryItemsFormat(params: URLSearchParams) {
  return params.get('memoryV2') === '1' ? 'v2' : 'items'
}

export async function workbenchRoute(request: IncomingMessage, response: ServerResponse, url: URL, gateway: Gateway) {
  const { pathname: path, searchParams } = url
  const { method } = request
  const workbench = gateway.workbench
  const taskThreads = parseTaskThreadsVersion(searchParams)
  if (method === 'GET') {
    if (capabilitiesPath(path)) {
      const capabilities = await gateway.workbenchCapabilities(searchParams.get('waitForModels') !== '0')
      if (searchParams.get('memoryConsolidationV1') === '1') {
        return sendJson(response, 200, capabilities)
      }
      const { memoryConsolidationEnabled: _, ...legacy } = capabilities
      return sendJson(response, 200, legacy)
    }
    if (path === '/api/v2/model-capabilities') {
      return sendJson(response, 200, workbench.modelCapabilities())
    }
    if (path === '/api/primary/bootstrap') return sendJson(response, 200, workbench.bootstrap(
      integer(searchParams, 'limit', 1, 100) ?? 50, integer(searchParams, 'taskLimit', 1, 100) ?? 20, taskThreads,
    ))
    if (path === '/api/primary/messages') return sendJson(response, 200, { messages: workbench.messages(page(searchParams), taskThreads) })
    if (path === '/api/primary/tasks') return sendJson(response, 200, workbench.tasks(
      integer(searchParams, 'limit', 1, 100) ?? 20, integer(searchParams, 'offset') ?? 0, searchParams.get('view') === 'panel',
    ))
    if (path === '/api/primary/waits') return sendJson(response, 200, { waits: gateway.commandWaits.list() })
    if (path === '/api/primary/config') return sendJson(response, 200, workbench.config())
    if (path === '/api/memory') {
      const format = searchParams.get('format') === 'items' ? memoryItemsFormat(searchParams) : 'docs'
      return sendJson(response, 200, projectMemoryState(workbench.memory(), format))
    }
    const id = attachmentId.safeParse(path.match(/^\/api\/attachments\/([^/]+)$/u)?.[1])
    const result = id.success ? await workbench.attachments.read(id.data) : undefined
    if (result) {
      const { file, bytes } = result
      const preview = searchParams.get('preview') === '1'
      if (file.origin === 'report' && !preview) workbench.reportDownloaded(file.id)
      const mime = file.mediaType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
      const activeMarkup = mime === 'text/html' || mime === 'image/svg+xml'
      const disposition = activeMarkup || !preview ? 'attachment' : 'inline'
      response.writeHead(200, {
        'content-type': file.mediaType,
        'content-length': bytes.length,
        'cache-control': preview ? 'private, max-age=3600' : 'no-store',
        'x-content-type-options': 'nosniff',
        ...(activeMarkup && { 'content-security-policy': "sandbox; default-src 'none'" }),
        'content-disposition': `${disposition}; filename*=UTF-8''` + encodeURIComponent(file.name),
      })
      return response.end(bytes)
    }
  }
  if (method === 'POST') {
    if (path === '/api/primary/waits') {
      const { id, sessionId, action } = await readJson(request, commandWaitActionSchema)
      gateway.commandWaits.act(id, sessionId, action)
      return sendJson(response, 200, { ok: true })
    }
    if (path === '/api/memory/consolidate') return sendJson(response, 200, await workbench.consolidateMemory())
    if (path === '/api/attachments') return upload(request, response, gateway)
    if (path === '/api/cards/respond') {
      if (!gateway.interactiveEnabled) throw new RequestError(503, '交互任务已停用')
      const outcome = workbench.respondCard(await readJson(request, cardRespondRequestSchema))
      if (outcome.ok) return sendJson(response, outcome.status, outcome.body)
      if (outcome.status === 409) {
        return sendJson(response, 409, { error: outcome.code, cardState: outcome.cardState })
      }
      return sendLocalizedError(request, response, outcome.status, outcome.message)
    }
    if (path === '/api/primary/messages') {
      if (!gateway.interactiveEnabled) throw new RequestError(503, '交互任务已停用')
      return sendJson(response, 200, workbench.post(await readJson(request, primaryMessageRequestSchema)))
    }
    const action = /^\/api\/primary\/turns\/([^/]+)\/(cancel|steer)$/u.exec(path)
    if (action?.[1]) {
      const body = action[2] === 'steer' ? await readJson(request, steerBody) : await readJson(request, cancelBody)
      const instruction = 'instruction' in body && typeof body.instruction === 'string' ? body.instruction : undefined
      return sendJson(response, 202, workbench.stop(action[1], body.expectedGeneration, instruction))
    }
  }
  if (method === 'DELETE') {
    const segment = /^\/api\/memory\/items\/([^/]+)$/u.exec(path)?.[1]
    let id: string | undefined
    try { if (segment) id = decodeURIComponent(segment) }
    catch { throw new RequestError(400, '记忆条目无效') }
    if (id) return sendJson(response, 200, projectMemoryState(workbench.forgetMemory(id), memoryItemsFormat(searchParams)))
  }
  if (method === 'PATCH') {
    if (path === '/api/primary/config') return sendJson(response, 200, workbench.patchConfig(await readJson(request, configBody)))
    const key = memoryKeySchema.safeParse(path.match(/^\/api\/memory\/([^/]+)$/u)?.[1])
    if (key.success) {
      response.setHeader('allow', '')
      return sendLocalizedError(request, response, 405, '记忆由对话自动维护，不支持手动编辑')
    }
  }
  return sendLocalizedError(request, response, 404, '资源不存在')
}
