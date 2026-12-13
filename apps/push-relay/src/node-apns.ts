import { connect } from 'node:http2'
import type { ClientHttp2Session } from 'node:http2'
import {
  ApnsUnreachableError,
  buildApnsHeaders,
  readApnsReason,
  type ApnsSendInput,
  type ApnsUpstreamResult,
} from './apns-upstream.ts'

const apnsTimeoutMs = 6000
const maxApnsResponseBytes = 1024

export function createNodeApnsSender() {
  const sessions = new Map<string, ClientHttp2Session>()

  function connection(origin: string): ClientHttp2Session {
    const existing = sessions.get(origin)
    if (existing && !existing.closed && !existing.destroyed) return existing
    const current = connect(origin)
    current.unref()
    sessions.set(origin, current)
    current.on('error', () => current.destroy())
    current.on('goaway', () => current.close())
    current.once('close', () => {
      if (sessions.get(origin) === current) sessions.delete(origin)
    })
    return current
  }

  async function send(input: ApnsSendInput): Promise<ApnsUpstreamResult> {
    const timeout = AbortSignal.timeout(apnsTimeoutMs)
    const signal = input.signal ? AbortSignal.any([timeout, input.signal]) : timeout
    if (signal.aborted) throw new ApnsUnreachableError()
    const session = connection(input.origin)
    const headers = {
      ...buildApnsHeaders(input),
      ':method': 'POST',
      ':path': `/3/device/${input.deviceToken}`,
    }

    return new Promise<ApnsUpstreamResult>((resolve, reject) => {
      let settled = false
      const fail = () => {
        if (settled) return
        settled = true
        reject(new ApnsUnreachableError())
      }
      let stream
      try {
        stream = session.request(headers, { signal })
      } catch {
        fail()
        return
      }
      let status = 0
      let rawBody = ''
      stream.setEncoding('utf8')
      stream.on('response', (responseHeaders) => {
        status = responseHeaders[':status'] ?? 0
      })
      stream.on('data', (chunk: string) => {
        if (rawBody.length < maxApnsResponseBytes) {
          rawBody = (rawBody + chunk).slice(0, maxApnsResponseBytes)
        }
      })
      stream.once('error', fail)
      stream.once('close', () => {
        if (!settled) fail()
      })
      stream.once('end', () => {
        if (settled) return
        if (!status) return fail()
        settled = true
        resolve({ status, reason: readApnsReason(rawBody) })
      })
      stream.end(input.serializedPayload)
    })
  }

  function close(): void {
    for (const session of sessions.values()) {
      session.destroy()
    }
    sessions.clear()
  }

  return { send, close }
}
