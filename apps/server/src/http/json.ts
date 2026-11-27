import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ZodType } from 'zod'

export class RequestError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export function sendJson(response: ServerResponse, status: number, value?: unknown) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(value === undefined ? undefined : JSON.stringify(value))
}

export async function readJson<Value>(request: IncomingMessage, schema: ZodType<Value>, limit = 65536) {
  if (!/^application\/json(?:\s*;|$)/iu.test(request.headers['content-type'] ?? '')) {
    throw new RequestError(415, '请求内容必须为 JSON')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk)) throw new RequestError(400, '请求体无效')
    size += chunk.length
    if (size > limit) throw new RequestError(413, '请求体过大')
    chunks.push(chunk)
  }
  let value: unknown
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new RequestError(400, 'JSON 无效')
  }
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new RequestError(400, '请求字段无效')
  return parsed.data
}

export function integer(params: URLSearchParams, name: string, lower = 0, upper = Number.MAX_SAFE_INTEGER) {
  const values = params.getAll(name)
  if (!values.length) return
  const value = values[0] ?? ''
  const number = Number(value)
  if (values.length !== 1 || !/^\d+$/u.test(value) || !Number.isSafeInteger(number) || number < lower || number > upper) {
    throw new RequestError(400, '查询参数无效')
  }
  return number
}
