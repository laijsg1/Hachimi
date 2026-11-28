import { Resolver } from 'node:dns/promises'
import { request } from 'node:https'
import type { RequestOptions } from 'node:https'
import { isIP } from 'node:net'
import { checkServerIdentity } from 'node:tls'
import type { TLSSocket } from 'node:tls'
import { isPublicAddress } from './ip-policy.ts'

import { OutboundError, outboundHeaders, readBody } from './outbound-response.ts'
import type { OutboundResponse } from './outbound-response.ts'
import type { ServerSentEvent } from './outbound-sse.ts'
import { sendHttp2 } from './outbound-http2.ts'

export { OutboundError }

const maximumTimeoutMs = 120_000
const maximumResponseBytes = 8 * 1024 * 1024

type OutboundOptions = {
  isolated?: boolean
  resolve?: (hostname: string, signal: AbortSignal) => Promise<readonly string[]>
  connectTimeoutMs?: number
  totalTimeoutMs?: number
  maxResponseBytes?: number
  maxConcurrent?: number
  testLoopback?: { hostname: string; ca: string | Buffer }
}
export type OutboundRequest = {
  http2?: boolean
  maxResponseBytes?: number
  totalTimeoutMs?: number
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  headers?: Readonly<Record<string, string>>
  body?: string
  signal?: AbortSignal
  onEvent?: (event: ServerSentEvent) => boolean
  beforeSend?: () => Readonly<Record<string, string>> | undefined
}

export function outboundUrl(input: string) {
  try {
    const url = new URL(input)
    const authority = /^https:\/\/([^/?#\\]+)/iu.exec(input)?.[1]
    if (!authority || authority.includes('@') || /[\u0000-\u0020\u007f\\]/u.test(input)
      || url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error()
    return url
  } catch {
    throw new OutboundError('outbound_url')
  }
}

async function resolveAddresses(hostname: string, signal: AbortSignal) {
  const absent = (error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENODATA') return []
    throw new OutboundError('outbound_dns')
  }
  const resolver = new Resolver()
  const abort = () => resolver.cancel()
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    const [ipv4, ipv6] = await Promise.all([resolver.resolve4(hostname).catch(absent), resolver.resolve6(hostname).catch(absent)])
    return [...ipv4, ...ipv6]
  } finally {
    resolver.cancel()
    signal.removeEventListener('abort', abort)
  }
}

function untilAborted<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    void pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

function send(url: URL, hostname: string, ip: string, ca: string | Buffer | undefined, options: OutboundRequest,
  signal: AbortSignal, connectTimeout: number, responseLimit: number) {
  return new Promise<OutboundResponse>((resolve, reject) => {
    const family = isIP(ip)
    const connection: RequestOptions & { autoSelectFamily: false } = {
      method: options.method ?? 'GET', agent: false, signal, family, autoSelectFamily: false, ca,
      rejectUnauthorized: true, servername: isIP(hostname) ? '' : hostname,
      checkServerIdentity: (_name, cert) => checkServerIdentity(hostname, cert),
      lookup(_host, _lookupOptions, callback) { callback(null, ip, family) },
    }
    const req = request(url, connection, (response) => {
      const status = response.statusCode ?? 0
      if (status >= 300 && status < 400) {
        response.destroy()
        reject(new OutboundError('outbound_redirect'))
        return
      }
      void readBody(response, response.headers['content-encoding'], responseLimit, signal,
        status === 200 && /^text\/event-stream(?:;|$)/iu.test(response.headers['content-type'] ?? '') ? options.onEvent : undefined).then((body) =>
        resolve({ status, body, headers: response.headers }), (error: unknown) => {
        response.destroy()
        reject(error)
      })
    })
    const timer = setTimeout(() => req.destroy(new OutboundError('outbound_timeout')), connectTimeout)
    req.once('error', (error) => { clearTimeout(timer); reject(error) })
    req.once('close', () => clearTimeout(timer))
    req.once('socket', (socket: TLSSocket) => socket.once('secureConnect', () => {
      clearTimeout(timer)
      try {
        signal.throwIfAborted()
        for (const [name, value] of Object.entries(outboundHeaders(options))) req.setHeader(name, value)
        req.end(options.body)
      } catch (error) {
        reject(error)
        req.destroy()
      }
    }))
  })
}

function limit(input: number | undefined, fallback: number, ceiling: number) {
  const value = input ?? fallback
  if (!Number.isSafeInteger(value) || value < 1 || value > ceiling) throw new Error('outbound_limit_invalid')
  return value
}

export function createOutboundHttp(options: OutboundOptions = {}) {
  const connectTimeout = limit(options.connectTimeoutMs, 5000, 30_000)
  const totalTimeout = limit(options.totalTimeoutMs, 20_000, maximumTimeoutMs)
  const responseLimit = limit(options.maxResponseBytes, 1024 * 1024, maximumResponseBytes)
  const concurrency = limit(options.maxConcurrent, 16, 64)
  const resolve = options.resolve ?? resolveAddresses
  let active = 0
  return async (input: string, requestOptions: OutboundRequest = {}) => {
    const url = outboundUrl(input)
    const hostname = url.hostname.replace(/^\[|\]$/gu, '')
    const loopback = options.testLoopback?.hostname === hostname ? options.testLoopback : undefined
    if (options.isolated && !loopback) throw new OutboundError('outbound_destination')
    if (active >= concurrency) throw new OutboundError('outbound_busy')
    const requestTimeout = limit(requestOptions.totalTimeoutMs, totalTimeout, maximumTimeoutMs)
    const requestLimit = limit(requestOptions.maxResponseBytes, responseLimit, maximumResponseBytes)
    ++active
    const deadline = AbortSignal.timeout(requestTimeout)
    const signal = requestOptions.signal ? AbortSignal.any([deadline, requestOptions.signal]) : deadline
    try {
      signal.throwIfAborted()
      const addresses = isIP(hostname) ? [hostname] : await untilAborted(resolve(hostname, signal), signal)
      if (!addresses.length || addresses.some((ip) => !(loopback && ip === '127.0.0.1') && (options.isolated || !isPublicAddress(ip)))) {
        throw new OutboundError('outbound_destination')
      }
      const transport = requestOptions.http2 ? sendHttp2 : send
      return await transport(url, hostname, addresses[0]!, loopback?.ca, requestOptions, signal, connectTimeout, requestLimit)
    } catch (error) {
      if (deadline.aborted) throw new OutboundError('outbound_timeout')
      if (error instanceof OutboundError) throw error
      throw new OutboundError('outbound_failed')
    } finally {
      --active
    }
  }
}

export type OutboundHttp = ReturnType<typeof createOutboundHttp>
