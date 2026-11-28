import { timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { createConnection } from 'node:net'
import type { Duplex } from 'node:stream'
import type { IncomingMessage } from 'node:http'
import { networkInterfaces } from 'node:os'
import { isPublicAddress } from '../security/ip-policy.ts'

const googleHost = /^(?:[a-z0-9-]+\.)+(?:googleapis\.com|google\.com|gstatic\.com|googleusercontent\.com):443$/iu

export function createRouterHttpsProxy(key: string) {
  const active = new Set<Duplex>()
  const authorization = Buffer.from('Basic ' + Buffer.from('router:' + key).toString('base64'))
  return {
    connect(request: IncomingMessage, socket: Duplex, head: Buffer) {
      const supplied = Buffer.from(request.headers['proxy-authorization'] ?? '')
      if (active.size >= 12 || supplied.length !== authorization.length || !timingSafeEqual(supplied, authorization)
        || !request.url || !googleHost.test(request.url) || request.headers.origin || head.length) {
        socket.destroy()
        return
      }
      active.add(socket)
      socket.on('error', () => socket.destroy())
      socket.once('close', () => active.delete(socket))
      const hostname = request.url.slice(0, -4)
      socket.setMaxListeners(20)
      const timer = setTimeout(() => socket.destroy(), 6000).unref()
      socket.once('close', () => clearTimeout(timer))
      void lookup(hostname, { all: true }).then((addresses) => {
        const local = new Set(Object.values(networkInterfaces()).flatMap((entries) => entries?.map(({ address }) => address) ?? []))
        const chosen = addresses.find(({ address }) => isPublicAddress(address) && !local.has(address))
        if (socket.destroyed || !chosen || addresses.some(({ address }) => !isPublicAddress(address) || local.has(address))) {
          socket.destroy()
          return
        }
        const upstream = createConnection({ host: chosen.address, port: 443, family: chosen.family })
        upstream.on('error', () => socket.destroy())
        upstream.once('close', () => socket.destroy())
        socket.once('close', () => upstream.destroy())
        upstream.once('connect', () => {
          clearTimeout(timer)
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          socket.pipe(upstream).pipe(socket)
        })
      }).catch(() => socket.destroy())
    },
    close() {
      for (const socket of active) socket.destroy()
    },
  }
}
