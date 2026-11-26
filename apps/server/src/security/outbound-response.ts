import { validateHeaderName, validateHeaderValue } from 'node:http'
import type { IncomingHttpHeaders } from 'node:http'
import { Writable } from 'node:stream'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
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

export async function readBody(response: Readable, encodingHeader: string | undefined, limit: number, signal: AbortSignal, onEvent?: (event: ServerSentEvent) => boolean) {
  const encoding = encodingHeader?.toLowerCase()
  const decoder = encoding === 'gzip' ? createGunzip() : encoding === 'br' ? createBrotliDecompress()
    : encoding === 'deflate' ? createInflate() : undefined
  if (encoding && encoding !== 'identity' && !decoder) throw new OutboundError('outbound_encoding')
  const chunks: Buffer[] = []
  let bytes = 0
  const readEvent = onEvent && createSseReader(onEvent)
  const complete = new Error('outbound_event_received')
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) {
      bytes += chunk.length
      if (bytes > limit) return done(new OutboundError('outbound_response_limit'))
      chunks.push(chunk)
      try {
        done(readEvent?.(chunk) ? complete : undefined)
      } catch {
        done(new OutboundError('outbound_failed'))
      }
    },
  })
  try {
    if (decoder) await pipeline(response, decoder, output, { signal })
    else await pipeline(response, output, { signal })
  } catch (error) {
    if (error !== complete) throw error
  }
  return Buffer.concat(chunks, bytes)
}
