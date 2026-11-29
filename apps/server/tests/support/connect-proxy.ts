import { once } from 'node:events'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import type { Socket } from 'node:net'

export async function connectProxyFixture(port: number) {
  const requests: { authority?: string; authorization?: string }[] = []
  const sockets = new Set<Socket>()
  const server = createServer((_req, res) => res.writeHead(405).end())
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  server.on('connect', (request, socket, head) => {
    requests.push({ authority: request.url, authorization: request.headers['proxy-authorization'] })
    const peer = connect(port, '127.0.0.1')
    peer.on('error', () => socket.destroy())
    socket.on('error', () => peer.destroy())
    socket.once('close', () => peer.destroy())
    peer.once('close', () => socket.destroy())
    peer.once('connect', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) peer.write(head)
      socket.pipe(peer).pipe(socket)
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Proxy did not bind')
  return {
    url: 'http://127.0.0.1:' + address.port, requests,
    async close() {
      const closed = once(server, 'close')
      server.close()
      for (const socket of sockets) socket.destroy()
      await closed
    },
  }
}
