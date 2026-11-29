import { connect as http2 } from 'node:http2'
import type { TLSSocket } from 'node:tls'
import { OutboundError, outboundHeaders, readBody } from './outbound-response.ts'
import type { OutboundResponse } from './outbound-response.ts'
import type { OutboundRequest } from './outbound-http.ts'

export function sendHttp2(url: URL, socket: TLSSocket, options: OutboundRequest, signal: AbortSignal, responseLimit: number) {
  const headers = outboundHeaders(options)
  return new Promise<OutboundResponse>((resolve, reject) => {
    const session = http2(url.origin, { createConnection: () => socket })
    session.once('error', reject)
    try {
      const stream = session.request({
        ...headers, ':method': options.method ?? 'GET', ':path': url.pathname + url.search,
        ':scheme': 'https', ':authority': url.host,
      }, { signal })
      stream.once('error', (error) => { reject(error); session.destroy() })
      stream.once('response', (response) => {
        const { ':status': status = 0, ...headers } = response
        if (status >= 300 && status < 400) {
          reject(new OutboundError('outbound_redirect'))
          session.destroy()
          return
        }
        void readBody(stream, headers['content-encoding'], responseLimit, signal).then((body) => {
          resolve({ status, headers, body })
        }, reject).finally(() => session.destroy())
      })
      stream.end(options.body)
    } catch (error) {
      session.destroy()
      reject(error)
    }
  })
}
