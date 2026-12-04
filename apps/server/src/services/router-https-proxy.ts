import { timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { Duplex } from 'node:stream'
import type { IncomingMessage } from 'node:http'
import { networkInterfaces } from 'node:os'
import { isFakeIp, isPublicAddress } from '../security/ip-policy.ts'
import { connectAddress, connectProxy, connectSequential, upstreamProxy } from '../security/outbound-proxy.ts'

const googleHost = /^(?:(?:[a-z0-9-]+\.)+(?:googleapis\.com|google\.com|gstatic\.com|googleusercontent\.com)|(?:[a-z0-9-]+\.)*antigravity\.google):443$/iu

function localInterfaceAddresses() {
  try {
    return new Set(Object.values(networkInterfaces()).flatMap((entries) => entries?.map(({ address }) => address) ?? []))
  } catch {
    return new Set<string>()
  }
}

async function connectUpstream(authority: string, signal: AbortSignal, localMode: boolean) {
  if (process.env.HACHIMI_ISOLATED === '1') throw new Error('router_proxy_destination')
  const target = new URL('https://' + authority)
  const proxy = upstreamProxy(target)
  if (proxy) return connectProxy(proxy, target, signal)
  const resolved = await lookup(target.hostname, { all: true })
  const local = localInterfaceAddresses()
  const literal = isIP(target.hostname)
  if (!resolved.length || resolved.some(({ address }) => local.has(address) || !(isPublicAddress(address) || (localMode && !literal && isFakeIp(address))))) {
    throw new Error('router_proxy_destination')
  }
  return connectSequential(resolved.map(({ address }) => address), signal, 5000, (address, attempt) => connectAddress(address, 443, attempt))
}

export function createRouterHttpsProxy(key: string, localMode = false, maxActiveTunnels = 64) {
  const active = new Set<Duplex>()
  const authorization = Buffer.from('Basic ' + Buffer.from('router:' + key).toString('base64'))
  return {
    connect(request: IncomingMessage, socket: Duplex, head: Buffer) {
      const supplied = Buffer.from(request.headers['proxy-authorization'] ?? '')
      if (active.size >= maxActiveTunnels || supplied.length !== authorization.length || !timingSafeEqual(supplied, authorization)
        || !request.url || !googleHost.test(request.url) || request.headers.origin || head.length) {
        socket.destroy()
        return
      }
      const abort = new AbortController()
      active.add(socket)
      socket.on('error', () => socket.destroy())
      socket.once('close', () => {
        active.delete(socket)
        abort.abort()
      })
      const timer = setTimeout(() => socket.destroy(), 6000).unref()
      socket.once('close', () => clearTimeout(timer))
      void connectUpstream(request.url, abort.signal, localMode).then((upstream) => {
        if (socket.destroyed) { upstream.destroy(); return }
        upstream.on('error', () => socket.destroy())
        upstream.once('close', () => socket.destroy())
        socket.once('close', () => upstream.destroy())
        clearTimeout(timer)
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        socket.pipe(upstream).pipe(socket)
      }).catch(() => socket.destroy())
    },
    close() {
      for (const socket of active) socket.destroy()
    },
  }
}
