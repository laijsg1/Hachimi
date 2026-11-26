import { connect as http2 } from 'node:http2'
import { connect, isIP } from 'node:net'
import { checkServerIdentity, connect as tls } from 'node:tls'
import { OutboundError, outboundHeaders, readBody } from './outbound-response.ts'
import type { OutboundResponse } from './outbound-response.ts'
import type { OutboundRequest } from './outbound-http.ts'

export function sendHttp2(url: URL, hostname: string, ip: string, ca: string | Buffer | undefined, options: OutboundRequest,
  signal: AbortSignal, connectTimeout: number, responseLimit: number) {
  return new Promise<OutboundResponse>((resolve, reject) => {
    const tcp = connect({ host: ip, port: Number(url.port || 443), signal })
    tcp.once('error', reject)
    const socket = tls({
      socket: tcp, ca,
      rejectUnauthorized: true, servername: isIP(hostname) ? undefined : hostname,
      checkServerIdentity: (_name, cert) => checkServerIdentity(hostname, cert), ALPNProtocols: ['h2'],
    })
    const timer = setTimeout(() => socket.destroy(new OutboundError('outbound_timeout')), connectTimeout)
    socket.once('error', reject)
    socket.once('close', () => {
      clearTimeout(timer)
      reject(new OutboundError('outbound_failed'))
    })
    socket.once('secureConnect', () => {
      clearTimeout(timer)
      try {
        signal.throwIfAborted()
        if (socket.alpnProtocol !== 'h2') throw new OutboundError('outbound_failed')
        const headers = outboundHeaders(options)
        const session = http2(url.origin, { createConnection: () => socket })
        session.once('error', reject)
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
        reject(error)
        socket.destroy()
      }
    })
  })
}
