import type { IncomingMessage, ServerResponse } from 'node:http'
import { pairingCreateRequestSchema, pairingRedeemRequestSchema } from '@hachimi/protocol'
import type { AuthPrincipal } from '../services/auth.ts'
import { WorkbenchError } from '../services/workbench-error.ts'
import type { Gateway } from '../services/gateway.ts'
import { localizeHttpError, sendLocalizedError } from './http-i18n.ts'
import { readJson, RequestError, sendJson } from './json.ts'

export const redeemPath = '/api/pairing/redeem'
export const createPairingPath = '/api/pairing/create'

function requestOrigin(request: IncomingMessage) {
  const { host, 'x-forwarded-proto': forwarded } = request.headersDistinct
  if (host?.length !== 1 || !host[0] || !/^(?:[\w.-]+|\[[a-f\d:]+\])(?::\d+)?$/iu.test(host[0])) return
  const loopback = request.socket.remoteAddress === '127.0.0.1' || request.socket.remoteAddress === '::1'
  const scheme = loopback && forwarded?.length === 1 && forwarded[0] === 'https' ? 'https://' : 'http://'
  return URL.parse(scheme + host[0])?.origin
}

function boundedPairingBody<Value>(request: IncomingMessage, response: ServerResponse, read: () => Promise<Value>) {
  response.setHeader('connection', 'close')
  if (Number(request.headers['content-length']) > 2048) throw new RequestError(413, '请求体过大')
  if (request.headers.expect === '100-continue') response.writeContinue()
  const deadline = Promise.withResolvers<never>()
  const timer = setTimeout(() => deadline.reject(new RequestError(408, '请求超时')), 5000).unref()
  return Promise.race([read(), deadline.promise]).finally(() => clearTimeout(timer))
}

export async function redeemPairingRoute(request: IncomingMessage, response: ServerResponse, gateway: Gateway) {
  if (request.method === 'POST' || request.headers.expect) response.setHeader('connection', 'close')
  if (request.url !== redeemPath) return sendLocalizedError(request, response, 404, '资源不存在')
  const origin = request.headers.origin
  response.setHeader('vary', 'Origin')
  if (origin !== undefined) {
    if (!gateway.pairing.originAllowed(origin, requestOrigin(request))) {
      return sendJson(response, 403, { error: 'origin_not_allowed' })
    }
    response.setHeader('access-control-allow-origin', origin)
  }
  if (request.method === 'OPTIONS') {
    response.setHeader('access-control-allow-methods', 'POST')
    response.setHeader('access-control-allow-headers', 'content-type, accept-language')
    return sendJson(response, 204)
  }
  if (request.method !== 'POST') return sendLocalizedError(request, response, 404, '资源不存在')
  const retry = gateway.pairing.limit(request.socket.remoteAddress ?? '')
  if (retry !== undefined) {
    response.setHeader('retry-after', String(retry))
    return sendJson(response, 429, { error: 'rate_limited' })
  }
  const input = await boundedPairingBody(request, response, () => readJson(request, pairingRedeemRequestSchema, 2048))
  const device = gateway.pairing.redeem(input)
  return device ? sendJson(response, 201, device) : sendJson(response, 400, { error: 'invalid_pairing' })
}

async function createPairing(
  request: IncomingMessage,
  response: ServerResponse,
  gateway: Gateway,
  source: 'owner-device' | 'ops',
  principal?: AuthPrincipal,
) {
  const input = await boundedPairingBody(request, response, () => readJson(request, pairingCreateRequestSchema, 2048))
  if (principal && !gateway.auth.active(principal.id)) return sendJson(response, 401, { error: 'unauthorized' })
  return sendJson(
    response,
    201,
    gateway.pairing.create(input, { requestOrigin: principal ? requestOrigin(request) : undefined, source }),
  )
}

export function ownerPairingRoute(request: IncomingMessage, response: ServerResponse, gateway: Gateway) {
  if (request.headers.expect) response.setHeader('connection', 'close')
  if (request.url !== createPairingPath) return sendLocalizedError(request, response, 404, '资源不存在')
  if (request.method !== 'POST' && request.method !== 'OPTIONS') return sendLocalizedError(request, response, 404, '资源不存在')
  const principal = request.method === 'POST' ? gateway.auth.authenticate(request.headers.authorization) : null
  if (request.method === 'POST' && (principal?.role !== 'owner' || (!gateway.pairing.localMode && principal.kind !== 'device'))) return sendLocalizedError(request, response, 404, '资源不存在')
  const origin = request.headers.origin
  response.setHeader('vary', 'Origin')
  if (origin !== undefined) {
    if (!gateway.pairing.originAllowed(origin, requestOrigin(request))) return sendJson(response, 403, { error: 'origin_not_allowed' })
    response.setHeader('access-control-allow-origin', origin)
  }
  if (request.method === 'OPTIONS') {
    response.setHeader('access-control-allow-methods', 'POST')
    response.setHeader('access-control-allow-headers', 'authorization, content-type, accept-language')
    return sendJson(response, 204)
  }
  return createPairing(request, response, gateway, 'owner-device', principal ?? undefined)
}

export function opsPairingHandler(gateway: Gateway, port: number) {
  return (request: IncomingMessage, response: ServerResponse) => {
    response.setHeader('connection', 'close')
    if (request.method !== 'POST' || request.url !== createPairingPath) return sendLocalizedError(request, response, 404, '资源不存在')
    const { host, origin, authorization } = request.headersDistinct
    if (host?.length !== 1 || host[0] !== '127.0.0.1:' + port || origin !== undefined) {
      return sendJson(response, 403, { error: 'forbidden' })
    }
    if (!gateway.authorizeVaultOps(authorization?.length === 1 ? authorization[0] : undefined)) return sendJson(response, 401, { error: 'unauthorized' })
    void createPairing(request, response, gateway, 'ops').catch((error: unknown) => {
      request.resume()
      if (response.destroyed) return
      if (error instanceof RequestError || error instanceof WorkbenchError) {
        sendJson(response, error.status, { error: localizeHttpError(error.message, request) })
      } else sendLocalizedError(request, response, 500, '请求处理失败')
    })
  }
}
