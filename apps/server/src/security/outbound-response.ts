import { validateHeaderName, validateHeaderValue } from 'node:http'
import type { IncomingHttpHeaders } from 'node:http'
import type { Readable } from 'node:stream'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import { createSseReader } from './outbound-sse.ts'
import type { ServerSentEvent } from './outbound-sse.ts'
import type { OutboundRequest } from './outbound-http.ts'

export type OutboundResponse = { status: number; body: Buffer; headers: IncomingHttpHeaders }

export class OutboundError extends Error {
  readonly code: 'outbound_url' | 'outbound_destination' | 'outbound_dns' | 'outbound_busy'
    | 'outbound_timeout' | 'outbound_redirect' | 'outbound_response_limit' | 'outbound_encoding' | 'outbound_failed'

  constructor(code: OutboundError['code']) {
    super(code)
    this.code = code
  }
}

export function outboundHeaders(options: OutboundRequest) {
  const headers: Record<string, string> = { 'accept-encoding': 'gzip, deflate, br' }
  function add(values: Readonly<Record<string, string>> | undefined) {
    for (const [name, value] of Object.entries(values ?? {})) {
      if (/^(?:host|connection|proxy-.*|upgrade|expect|transfer-encoding|content-length)$/iu.test(name)) {
        throw new OutboundError('outbound_failed')
      }
      validateHeaderName(name)
      validateHeaderValue(name, value)
      headers[name.toLowerCase()] = value
    }
  }
  add(options.headers)
  add(options.beforeSend?.())
  if (options.body !== undefined) headers['content-length'] = String(Buffer.byteLength(options.body))
  return headers
}

function ignoreError() {}

function hasAbnormalReset(stream: Readable) {
  const rstCode = (stream as { rstCode?: number }).rstCode
  return typeof rstCode === 'number' && rstCode !== 0
}

function isIncompleteHttpMessage(stream: Readable) {
  return (stream as { complete?: boolean }).complete === false
}

export function readBody(
  response: Readable,
  encodingHeader: string | undefined,
  limit: number,
  signal: AbortSignal,
  onEvent?: (event: ServerSentEvent) => boolean,
): Promise<Buffer> {
  const encoding = encodingHeader?.toLowerCase()
  const decoder = encoding === 'gzip' ? createGunzip() : encoding === 'br' ? createBrotliDecompress()
    : encoding === 'deflate' ? createInflate() : undefined
  if (encoding && encoding !== 'identity' && !decoder) {
    return Promise.reject(new OutboundError('outbound_encoding'))
  }
  const source = decoder ?? response
  const chunks: Buffer[] = []
  let bytes = 0
  const readEvent = onEvent && createSseReader(onEvent)
  const trackHttp2Close = 'rstCode' in response

  return new Promise<Buffer>((resolve, reject) => {
    let settled = false
    let upstreamEnded = response.readableEnded && !isIncompleteHttpMessage(response) && !hasAbnormalReset(response)
    let upstreamClosed = !trackHttp2Close || Boolean((response as { closed?: boolean }).closed)
    let decoderFinished = !decoder || decoder.writableFinished
    let decoderEnded = !decoder || decoder.readableEnded

    function cleanup(destroyStreams: boolean) {
      signal.removeEventListener('abort', onAbort)
      response.off('error', onResponseError)
      response.off('aborted', onResponseAborted)
      response.off('end', onResponseEnd)
      response.off('close', onResponseClose)
      if (decoder) {
        decoder.off('error', onDecoderError)
        decoder.off('finish', onDecoderFinish)
        decoder.off('end', onDecoderEnd)
        decoder.off('close', onDecoderClose)
      }
      source.off('data', onData)
      if (destroyStreams) {
        response.on('error', ignoreError)
        if (decoder) {
          decoder.on('error', ignoreError)
          response.unpipe(decoder)
          if (!decoder.destroyed) decoder.destroy()
        }
        if (!response.destroyed) response.destroy()
      }
    }

    function succeed(destroyStreams = false) {
      if (settled) return
      settled = true
      cleanup(destroyStreams)
      resolve(Buffer.concat(chunks, bytes))
    }

    function fail(error: unknown) {
      if (settled) return
      settled = true
      cleanup(true)
      reject(error)
    }

    function tryComplete() {
      if (settled) return
      if (hasAbnormalReset(response)) {
        fail(new OutboundError('outbound_failed'))
        return
      }
      if (upstreamEnded && upstreamClosed && decoderFinished && decoderEnded) {
        if (isIncompleteHttpMessage(response)) {
          fail(new OutboundError('outbound_failed'))
          return
        }
        succeed(false)
      }
    }

    function onAbort() {
      fail(signal.reason ?? new OutboundError('outbound_timeout'))
    }

    function onResponseError(error: unknown) {
      fail(error)
    }

    function onResponseAborted() {
      fail(new OutboundError('outbound_failed'))
    }

    function onResponseEnd() {
      if (isIncompleteHttpMessage(response) || hasAbnormalReset(response)) {
        fail(new OutboundError('outbound_failed'))
        return
      }
      upstreamEnded = true
      tryComplete()
    }

    function onResponseClose() {
      if (settled) return
      if (hasAbnormalReset(response) || isIncompleteHttpMessage(response) || !upstreamEnded) {
        fail(new OutboundError('outbound_failed'))
        return
      }
      upstreamClosed = true
      tryComplete()
    }

    function onDecoderError(error: unknown) {
      fail(error)
    }

    function onDecoderFinish() {
      decoderFinished = true
      tryComplete()
    }

    function onDecoderEnd() {
      decoderEnded = true
      tryComplete()
    }

    function onDecoderClose() {
      if (settled) return
      if (!decoderEnded || !decoderFinished) {
        fail(new OutboundError('outbound_failed'))
      }
    }

    function onData(chunk: Buffer | string) {
      if (settled) return
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buffer.length
      if (bytes > limit) {
        fail(new OutboundError('outbound_response_limit'))
        return
      }
      chunks.push(buffer)
      if (readEvent) {
        let done: boolean
        try {
          done = readEvent(buffer)
        } catch {
          fail(new OutboundError('outbound_failed'))
          return
        }
        if (done) succeed(true)
      }
    }

    response.on('error', onResponseError)
    response.on('aborted', onResponseAborted)
    response.on('end', onResponseEnd)
    response.on('close', onResponseClose)
    if (decoder) {
      decoder.on('error', onDecoderError)
      decoder.on('finish', onDecoderFinish)
      decoder.on('end', onDecoderEnd)
      decoder.on('close', onDecoderClose)
    }
    signal.addEventListener('abort', onAbort, { once: true })

    if (signal.aborted) {
      onAbort()
      return
    }
    if (hasAbnormalReset(response) || (response.destroyed && !upstreamEnded)) {
      fail(new OutboundError('outbound_failed'))
      return
    }

    source.on('data', onData)
    if (decoder) response.pipe(decoder)
    tryComplete()
  })
}
