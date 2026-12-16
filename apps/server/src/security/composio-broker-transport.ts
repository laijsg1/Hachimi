import { request } from 'node:http'
import { createOutboundHttp, outboundUrl } from './outbound-http.ts'
import type { OutboundHttp, OutboundRequest } from './outbound-http.ts'
import { OutboundError, outboundHeaders, readBody } from './outbound-response.ts'
import type { OutboundResponse } from './outbound-response.ts'

const responseLimit = 8 * 1024 * 1024
const requestTimeout = 60_000

function ignoreError() {}

export function composioBrokerTransport(base: string, outbound?: OutboundHttp) {
  const url = URL.parse(base)
  if (!url || (base !== url.origin && base !== url.origin + '/')) throw new Error('composio_broker_origin_invalid')
  const issuer = url.origin
    if (url.protocol === 'https:') {
      outboundUrl(base)
      const send = outbound ?? createOutboundHttp()
      return {
        issuer,
        send: (path: string, options: OutboundRequest) => send(issuer + path, {
          ...options,
          maxResponseBytes: Math.min(options.maxResponseBytes ?? responseLimit, responseLimit),
          totalTimeoutMs: Math.min(options.totalTimeoutMs ?? requestTimeout, requestTimeout),
        }),
      }
    }
    if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('composio_broker_origin_invalid')
    }
    return {
      issuer,
      send(path: string, options: OutboundRequest) {
        const limitBytes = Math.min(options.maxResponseBytes ?? responseLimit, responseLimit)
        const timeoutMs = Math.min(options.totalTimeoutMs ?? requestTimeout, requestTimeout)
        if (!Number.isSafeInteger(limitBytes) || limitBytes < 1) throw new Error('outbound_limit_invalid')
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error('outbound_limit_invalid')
        const timeout = AbortSignal.timeout(timeoutMs)
        const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout
        return new Promise<OutboundResponse>((resolve, reject) => {
          let headersReceived = false
          let settled = false
          let req: ReturnType<typeof request> | undefined

          function finish(callback: () => void) {
            if (settled) return
            settled = true
            signal.removeEventListener('abort', onAbort)
            if (req) {
              req.off('error', onReqError)
              req.off('close', onReqClose)
              req.on('error', ignoreError)
            }
            callback()
          }

          function onReqError(error: unknown) {
            if (headersReceived) return
            finish(() => reject(error))
          }

          function onReqClose() {
            if (headersReceived) return
            finish(() => reject(new OutboundError('outbound_failed')))
          }

          function onAbort() {
            if (headersReceived) return
            req?.on('error', ignoreError)
            req?.destroy()
            finish(() => reject(signal.reason ?? new OutboundError('outbound_timeout')))
          }

          if (signal.aborted) {
            onAbort()
            return
          }
          signal.addEventListener('abort', onAbort, { once: true })

          try {
            req = request(issuer + path, { agent: false, method: options.method, signal }, (response) => {
              if (settled) {
                response.on('error', ignoreError)
                response.destroy()
                return
              }
              headersReceived = true
              signal.removeEventListener('abort', onAbort)
              req?.off('close', onReqClose)
              const status = response.statusCode ?? 0
              if (status >= 300 && status < 400) {
                response.on('error', ignoreError)
                response.destroy()
                finish(() => reject(new OutboundError('outbound_redirect')))
                return
              }
              void readBody(response, response.headers['content-encoding'], limitBytes, signal).then((body) =>
                finish(() => resolve({ status, body, headers: response.headers })), (error: unknown) => {
                response.on('error', ignoreError)
                response.destroy()
                finish(() => reject(error))
              })
            })
            req.on('error', onReqError)
            req.on('close', onReqClose)
            req.once('socket', (socket) => socket.once('connect', () => {
              if (settled || !req) return
              try {
                signal.throwIfAborted()
                for (const [name, value] of Object.entries(outboundHeaders(options))) req.setHeader(name, value)
                req.end(options.body)
              } catch (error) {
                req.on('error', ignoreError)
                req.destroy()
                finish(() => reject(error))
              }
            }))
          } catch (error) {
            req?.on('error', ignoreError)
            req?.destroy()
            finish(() => reject(error))
          }
        })
    },
  }
}
