import { once } from 'node:events'
import { isIP } from 'node:net'
import type { Socket } from 'node:net'
import { checkServerIdentity, connect } from 'node:tls'

export async function secureOutboundSocket(tcp: Socket, hostname: string, ca: string | Buffer | undefined,
  http2: boolean | undefined, signal: AbortSignal) {
  const socket = connect({
    socket: tcp, ca,
    rejectUnauthorized: true, servername: isIP(hostname) ? undefined : hostname,
    checkServerIdentity: (_name, cert) => checkServerIdentity(hostname, cert),
    ALPNProtocols: http2 ? ['h2'] : ['http/1.1'],
  })
  try {
    await once(socket, 'secureConnect', { signal })
    if (http2 && socket.alpnProtocol !== 'h2') throw new Error('outbound_http2_unavailable')
    return socket
  } catch (error) {
    socket.destroy()
    tcp.destroy()
    throw error
  }
}
