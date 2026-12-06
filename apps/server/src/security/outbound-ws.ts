import { lookup } from 'node:dns/promises'
import { validateHeaderName, validateHeaderValue } from 'node:http'
import { isIP } from 'node:net'
import type { Socket } from 'node:net'
import { WebSocket } from 'ws'
import { isFakeIp, isPublicAddress } from './ip-policy.ts'
import { connectAddress, connectProxy, connectSequential, upstreamProxy } from './outbound-proxy.ts'
import { OutboundError } from './outbound-response.ts'
import { secureOutboundSocket } from './outbound-tls.ts'

const maxWsPayloadBytes = 256 * 1024
const defaultConnectTimeoutMs = 10_000
const maxConnectTimeoutMs = 30_000
const defaultMaxConcurrent = 16
const maxConcurrentCeiling = 64

export class OutboundWsStatusError extends OutboundError {
  readonly statusCode: number

  constructor(statusCode: number) {
    super('outbound_failed')
    this.statusCode = statusCode
  }
}

export type OutboundWsOptions = {
  isolated?: boolean
  localMode?: boolean
  env?: NodeJS.ProcessEnv
  resolve?: (hostname: string, signal: AbortSignal) => Promise<readonly string[]>
  connectTimeoutMs?: number
  maxConcurrent?: number
  ca?: string | Buffer
  testLoopback?: { hostname: string; ca: string | Buffer }
}

export type OutboundWsRequest = {
  headers?: Readonly<Record<string, string>>
  signal?: AbortSignal
  allowLoopbackHttp?: boolean
  connectTimeoutMs?: number
}

function limit(input: number | undefined, fallback: number, ceiling: number) {
  const value = input ?? fallback
  if (!Number.isSafeInteger(value) || value < 1 || value > ceiling) throw new Error('outbound_limit_invalid')
  return value
}

export function outboundWsUrl(input: string, allowLoopbackHttp = false) {
  try {
    const url = new URL(input)
    const authority = /^(wss?):\/\/([^/?#\\]+)/iu.exec(input)?.[2]
    if (!authority || authority.includes('@') || /[\u0000-\u0020\u007f\\]/u.test(input)
      || url.username || url.password || url.hash) {
      throw new Error('invalid')
    }
    if (url.protocol === 'wss:') return url
    if (allowLoopbackHttp && url.protocol === 'ws:' && (url.hostname === '127.0.0.1' || url.hostname === '[::1]')) {
      return url
    }
    throw new Error('protocol')
  } catch {
    throw new OutboundError('outbound_url')
  }
}

function outboundWsHeaders(values: Readonly<Record<string, string>> | undefined) {
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(values ?? {})) {
    if (/^(?:host|connection|proxy-.*|upgrade|expect|transfer-encoding|content-length|sec-websocket-.*)$/iu.test(name)) {
      throw new OutboundError('outbound_failed')
    }
    validateHeaderName(name)
    validateHeaderValue(name, value)
    headers[name.toLowerCase()] = value
  }
  return headers
}

async function resolveAddresses(hostname: string) {
  try {
    return (await lookup(hostname, { all: true })).map(({ address }) => address)
  } catch {
    throw new OutboundError('outbound_dns')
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

function openWebSocket(
  url: URL,
  socket: Socket,
  headers: Record<string, string>,
  handshakeTimeout: number,
  signal: AbortSignal,
  deadline: AbortSignal,
) {
  return new Promise<WebSocket>((resolve, reject) => {
    let settled = false
    const ws = new WebSocket(url.href, {
      headers,
      perMessageDeflate: false,
      maxPayload: maxWsPayloadBytes,
      followRedirects: false,
      handshakeTimeout,
      createConnection: () => socket,
    })

    const cleanup = () => {
      ws.off('open', onOpen)
      ws.off('unexpected-response', onUnexpected)
      ws.off('error', onError)
      ws.off('close', onClose)
      signal.removeEventListener('abort', onAbort)
    }

    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      ws.on('error', () => undefined)
      ws.terminate()
      socket.destroy()
      reject(error)
    }

    const onOpen = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve(ws)
    }

    const onUnexpected = (_req: unknown, res: { statusCode?: number; resume: () => void }) => {
      res.resume()
      const status = res.statusCode ?? 0
      fail(status >= 300 && status < 400 ? new OutboundError('outbound_redirect') : new OutboundWsStatusError(status))
    }

    const onError = () => {
      fail(deadline.aborted ? new OutboundError('outbound_timeout') : new OutboundError('outbound_failed'))
    }

    const onClose = () => {
      fail(deadline.aborted ? new OutboundError('outbound_timeout') : new OutboundError('outbound_failed'))
    }

    const onAbort = () => {
      fail(deadline.aborted ? new OutboundError('outbound_timeout') : signal.reason)
    }

    ws.once('open', onOpen)
    ws.once('unexpected-response', onUnexpected)
    ws.once('error', onError)
    ws.once('close', onClose)
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function createOutboundWs(options: OutboundWsOptions = {}) {
  const defaultTimeout = limit(options.connectTimeoutMs, defaultConnectTimeoutMs, maxConnectTimeoutMs)
  const concurrency = limit(options.maxConcurrent, defaultMaxConcurrent, maxConcurrentCeiling)
  const resolve = options.resolve ?? resolveAddresses
  let active = 0

  return async (input: string, requestOptions: OutboundWsRequest = {}): Promise<WebSocket> => {
    const url = outboundWsUrl(input, requestOptions.allowLoopbackHttp)
    const headers = outboundWsHeaders(requestOptions.headers)
    const hostname = url.hostname.replace(/^\[|\]$/gu, '')
    const isLoopbackPlainWs = url.protocol === 'ws:'
    const loopback = options.testLoopback?.hostname === hostname ? options.testLoopback : undefined
    const isolated = options.isolated || process.env.HACHIMI_ISOLATED === '1' || options.env?.HACHIMI_ISOLATED === '1'

    if (!isLoopbackPlainWs) {
      const literal = isIP(hostname)
      if ((isolated && !loopback)
        || (literal && !isPublicAddress(hostname) && !(loopback && hostname === '127.0.0.1'))
        || (!literal && (!hostname.replace(/\.$/u, '').includes('.')
          || /(?:^|\.)(?:localhost|local|internal|localdomain)\.?$/iu.test(hostname)))) {
        throw new OutboundError('outbound_destination')
      }
    }

    if (active >= concurrency) throw new OutboundError('outbound_busy')
    const timeout = limit(requestOptions.connectTimeoutMs, defaultTimeout, maxConnectTimeoutMs)
    active += 1
    let released = false
    const release = () => {
      if (released) return
      released = true
      active -= 1
    }

    const deadline = AbortSignal.timeout(timeout)
    const signal = requestOptions.signal ? AbortSignal.any([deadline, requestOptions.signal]) : deadline
    const startedAt = performance.now()
    let socket: Socket | undefined
    try {
      signal.throwIfAborted()
      if (isLoopbackPlainWs) {
        socket = await connectSequential([hostname], signal, timeout, async (ip, attempt) => {
          try {
            return await connectAddress(ip, Number(url.port || 80), attempt)
          } catch (error) {
            if (attempt.aborted && !signal.aborted) throw new OutboundError('outbound_timeout')
            throw error
          }
        })
      } else {
        const literal = isIP(hostname)
        const proxy = loopback ? undefined : upstreamProxy(url, isolated, options.env)
        const addresses = proxy || literal ? [hostname] : await untilAborted(resolve(hostname, signal), signal)
        if (!proxy && (!addresses.length || addresses.some((ip) => !(loopback && ip === '127.0.0.1')
          && (isolated || !(isPublicAddress(ip) || (options.localMode && !literal && isFakeIp(ip))))))) {
          throw new OutboundError('outbound_destination')
        }
        socket = await connectSequential(addresses, signal, timeout, async (ip, attempt) => {
          try {
            const tcp = proxy
              ? await connectProxy(proxy, url, attempt)
              : await connectAddress(ip, Number(url.port || 443), attempt)
            return await secureOutboundSocket(tcp, hostname, loopback?.ca ?? options.ca, false, attempt)
          } catch (error) {
            if (attempt.aborted && !signal.aborted) throw new OutboundError('outbound_timeout')
            throw error
          }
        })
      }

      signal.throwIfAborted()
      const remaining = Math.max(1, Math.ceil(timeout - (performance.now() - startedAt)))
      const ws = await openWebSocket(url, socket, headers, remaining, signal, deadline)
      ws.once('close', release)
      return ws
    } catch (error) {
      socket?.destroy()
      release()
      if (deadline.aborted) throw new OutboundError('outbound_timeout')
      if (error instanceof OutboundError) throw error
      throw new OutboundError('outbound_failed')
    }
  }
}

export type OutboundWs = ReturnType<typeof createOutboundWs>
