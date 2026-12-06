import type { IncomingMessage, ServerResponse } from 'node:http'
import { vpsProvisionRequestSchema } from '@hachimi/protocol'
import type { VpsProvisionRunner } from '../services/vps-provision.ts'
import { localizeHttpError, sendLocalizedError } from './http-i18n.ts'
import { readJson, RequestError, sendJson } from './json.ts'

export const vpsProvisionPath = '/api/local/vps-provision'

function allowed(request: IncomingMessage) {
  const headers = request.headersDistinct
  if (request.socket.remoteAddress !== '127.0.0.1' && request.socket.remoteAddress !== '::1') return false
  if (Object.keys(headers).some((name) => name === 'forwarded' || name.startsWith('x-forwarded-') || name.startsWith('tailscale-'))) return false
  const [host] = headers.host ?? []
  if (headers.host?.length !== 1 || !host || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::[1-9]\d{0,4})?$/u.test(host)) return false
  const origin = headers.origin
  return (!origin || (origin.length === 1 && origin[0] === 'http://' + host))
    && (!headers['sec-fetch-site'] || headers['sec-fetch-site'][0] === 'same-origin')
}

export async function vpsProvisionRoute(request: IncomingMessage, response: ServerResponse, provision?: VpsProvisionRunner) {
  if (request.method === 'POST' || request.headers.expect) response.setHeader('connection', 'close')
  if (request.url !== vpsProvisionPath) return sendLocalizedError(request, response, 404, '资源不存在')
  const eligible = allowed(request)
  if (request.method === 'GET') return sendJson(response, 200, { available: Boolean(provision && eligible) })
  if (!provision || !eligible) return sendLocalizedError(request, response, 404, '资源不存在')
  if (request.method !== 'POST' || request.headers['x-hachimi-local'] !== 'provision-vps'
    || request.headers['content-type'] !== 'application/json') return sendLocalizedError(request, response, 403, '请求来源无效')

  if (Number(request.headers['content-length']) > 8192) throw new RequestError(413, '请求体过大')
  if (request.headers.expect === '100-continue') response.writeContinue()
  const deadline = Promise.withResolvers<never>()
  const timer = setTimeout(() => deadline.reject(new RequestError(408, '请求超时')), 5000).unref()
  const input = await Promise.race([readJson(request, vpsProvisionRequestSchema, 8192), deadline.promise]).finally(() => clearTimeout(timer))
  const disconnected = new AbortController()
  response.once('close', () => disconnected.abort())
  const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(15 * 60_000)])
  response.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  const send = (event: object) => { if (!response.destroyed) response.write(JSON.stringify(event) + '\n') }
  try {
    const pairing = await provision(input, (stage) => send({ stage }), signal)
    send({ pairing })
  } catch (error) {
    send({ error: error instanceof Error ? localizeHttpError(error.message, request) : localizeHttpError('VPS 配置失败', request) })
  } finally {
    response.end()
  }
}
