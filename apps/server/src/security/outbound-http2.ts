import { connect as http2 } from 'node:http2'
import type { IncomingHttpHeaders, IncomingHttpStatusHeader } from 'node:http2'
import type { TLSSocket } from 'node:tls'
import { OutboundError, outboundHeaders, readBody } from './outbound-response.ts'
import type { OutboundResponse } from './outbound-response.ts'
import type { OutboundRequest } from './outbound-http.ts'

function ignoreError() {}

export function sendHttp2(url: URL, socket: TLSSocket, options: OutboundRequest, signal: AbortSignal, responseLimit: number) {
  const headers = outboundHeaders(options)
  return new Promise<OutboundResponse>((resolve, reject) => {
    let headersReceived = false
    let settled = false
    const session = http2(url.origin, { createConnection: () => socket })
    let stream: ReturnType<typeof session.request> | undefined

    function teardown() {
      signal.removeEventListener('abort', onAbort)
      session.off('error', onSessionError)
      session.off('close', onSessionClose)
      session.off('goaway', onSessionGoaway)
      session.on('error', ignoreError)
      if (stream) {
        stream.off('error', onStreamError)
        stream.off('aborted', onStreamAborted)
        stream.off('close', onStreamClose)
        stream.off('frameError', onStreamFrameError)
        stream.off('response', onResponse)
        stream.on('error', ignoreError)
        if (!stream.destroyed) stream.destroy()
      }
      if (!session.destroyed) session.destroy()
    }

    function succeed(result: OutboundResponse) {
      if (settled) return
      settled = true
      teardown()
      resolve(result)
    }

    function fail(error: unknown) {
      if (settled) return
      settled = true
      teardown()
      reject(error)
    }

    function onAbort() {
      if (headersReceived) return
      fail(signal.reason ?? new OutboundError('outbound_timeout'))
    }

    function onSessionError(error: unknown) {
      if (headersReceived) return
      fail(error)
    }

    function onSessionClose() {
      if (headersReceived) return
      fail(new OutboundError('outbound_failed'))
    }

    function onSessionGoaway(errorCode: number, lastStreamID: number) {
      if (errorCode !== 0 || (stream?.id !== undefined && lastStreamID < stream.id)) {
        fail(new OutboundError('outbound_failed'))
      }
    }

    function onStreamError(error: unknown) {
      if (headersReceived) return
      fail(error)
    }

    function onStreamAborted() {
      if (headersReceived) return
      fail(new OutboundError('outbound_failed'))
    }

    function onStreamClose() {
      if (headersReceived) return
      fail(new OutboundError('outbound_failed'))
    }

    function onStreamFrameError() {
      fail(new OutboundError('outbound_failed'))
    }

    function onResponse(response: IncomingHttpHeaders & IncomingHttpStatusHeader) {
      if (settled || !stream) return
      headersReceived = true
      signal.removeEventListener('abort', onAbort)
      const { ':status': status = 0, ...responseHeaders } = response
      if (status >= 300 && status < 400) {
        fail(new OutboundError('outbound_redirect'))
        return
      }
      const activeStream = stream
      const encoding = typeof responseHeaders['content-encoding'] === 'string' ? responseHeaders['content-encoding'] : undefined
      void readBody(activeStream, encoding, responseLimit, signal).then((body) => {
        if (activeStream.rstCode !== 0) {
          fail(new OutboundError('outbound_failed'))
          return
        }
        succeed({ status, headers: responseHeaders, body })
      }, fail)
    }

    session.on('error', onSessionError)
    session.on('close', onSessionClose)
    session.on('goaway', onSessionGoaway)
    signal.addEventListener('abort', onAbort, { once: true })

    if (signal.aborted) {
      onAbort()
      return
    }

    try {
      stream = session.request({
        ...headers, ':method': options.method ?? 'GET', ':path': url.pathname + url.search,
        ':scheme': 'https', ':authority': url.host,
      }, { signal })
      stream.on('error', onStreamError)
      stream.on('aborted', onStreamAborted)
      stream.on('close', onStreamClose)
      stream.on('frameError', onStreamFrameError)
      stream.once('response', onResponse)
      stream.end(options.body)
    } catch (error) {
      fail(error)
    }
  })
}
