import { lookup } from 'node:dns/promises'
import { request } from 'node:https'
import { BlockList, isIP } from 'node:net'
import type { TLSSocket } from 'node:tls'
import { isPublicAddress } from './ip-policy.ts'

import { OutboundError, outboundHeaders, readBody } from './outbound-response.ts'
import type { OutboundResponse } from './outbound-response.ts'
import type { ServerSentEvent } from './outbound-sse.ts'
import { connectAddress, connectProxy, connectSequential, upstreamProxy } from './outbound-proxy.ts'
import { secureOutboundSocket } from './outbound-tls.ts'
import { sendHttp2 } from './outbound-http2.ts'

export { OutboundError }

const fakeIp = new BlockList()
fakeIp.addSubnet('198.18.0.0', 15)

const maximumTimeoutMs = 120_000
const maximumResponseBytes = 8 * 1024 * 1024

type OutboundOptions = {
  isolated?: boolean
  localMode?: boolean
  env?: NodeJS.ProcessEnv
  resolve?: (hostname: string, signal: AbortSignal) => Promise<readonly string[]>
  connectTimeoutMs?: number
  totalTimeoutMs?: number
  maxResponseBytes?: number
  maxConcurrent?: number
  ca?: string | Buffer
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

async function resolveAddresses(hostname: string) {
  try { return (await lookup(hostname, { all: true })).map(({ address }) => address) }
  catch { throw new OutboundError('outbound_dns') }
}

function untilAborted<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    void pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

function send(url: URL, socket: TLSSocket, options: OutboundRequest, signal: AbortSignal, responseLimit: number) {
  const headers = { ...outboundHeaders(options), connection: 'close' }
  return new Promise<OutboundResponse>((resolve, reject) => {
    const req = request(url, {
      method: options.method ?? 'GET', signal, headers, createConnection: () => socket,
    }, (response) => {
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
    req.once('error', reject)
    req.end(options.body)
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
    const isolated = options.isolated || process.env.HACHIMI_ISOLATED === '1' || options.env?.HACHIMI_ISOLATED === '1'
    const literal = isIP(hostname)
    if ((isolated && !loopback) || (literal && !isPublicAddress(hostname) && !(loopback && hostname === '127.0.0.1'))
      || (!literal && (!hostname.replace(/\.$/u, '').includes('.') || /(?:^|\.)(?:localhost|local|internal|localdomain)\.?$/iu.test(hostname)))) throw new OutboundError('outbound_destination')
    if (active >= concurrency) throw new OutboundError('outbound_busy')
    const requestTimeout = limit(requestOptions.totalTimeoutMs, totalTimeout, maximumTimeoutMs)
    const requestLimit = limit(requestOptions.maxResponseBytes, responseLimit, maximumResponseBytes)
    ++active
    const deadline = AbortSignal.timeout(requestTimeout)
    const signal = requestOptions.signal ? AbortSignal.any([deadline, requestOptions.signal]) : deadline
    try {
      signal.throwIfAborted()
      const proxy = loopback ? undefined : upstreamProxy(url, isolated, options.env)
      const addresses = proxy || literal ? [hostname] : await untilAborted(resolve(hostname, signal), signal)
      if (!proxy && (!addresses.length || addresses.some((ip) => !(loopback && ip === '127.0.0.1')
        && (isolated || !(isPublicAddress(ip) || (options.localMode && !literal && isIP(ip) === 4 && fakeIp.check(ip))))))) {
        throw new OutboundError('outbound_destination')
      }
      const socket = await connectSequential(addresses, signal, connectTimeout, async (ip, attempt) => {
        try {
          const tcp = proxy ? await connectProxy(proxy, url, attempt) : await connectAddress(ip, Number(url.port || 443), attempt)
          return await secureOutboundSocket(tcp, hostname, loopback?.ca ?? options.ca, requestOptions.http2, attempt)
        } catch (error) {
          if (attempt.aborted && !signal.aborted) throw new OutboundError('outbound_timeout')
          throw error
        }
      })
      try {
        signal.throwIfAborted()
        return await (requestOptions.http2 ? sendHttp2 : send)(url, socket, requestOptions, signal, requestLimit)
      } finally {
        socket.destroy()
      }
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
