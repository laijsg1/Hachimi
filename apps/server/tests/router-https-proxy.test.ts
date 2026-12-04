import { once } from 'node:events'
import { lookup } from 'node:dns/promises'
import { createServer, request } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { networkInterfaces } from 'node:os'
import { connect as tls } from 'node:tls'
import { expect, it, vi } from 'vitest'
import * as outboundProxy from '../src/security/outbound-proxy.ts'
import { createRouterCoordServer } from '../src/services/router-coord-server.ts'
import { createRouterHttpsProxy } from '../src/services/router-https-proxy.ts'
import { serveTls, tlsFixture } from './support/tls.ts'

vi.mock('node:os', { spy: true })
vi.mock('node:dns/promises', { spy: true })

it('safely degrades when os.networkInterfaces() throws during direct Router CONNECT validation', async () => {
  const target = await serveTls((_req, res) => res.end('router tunnel'))
  const key = 'fixture-router-key'
  const coord = await createRouterCoordServer({ proxyKey: key })
  const authorization = 'Basic ' + Buffer.from('router:' + key).toString('base64')
  const rawConnect = outboundProxy.connectAddress
  const dial = vi.spyOn(outboundProxy, 'connectAddress').mockImplementation((_address, _port, signal) => rawConnect('127.0.0.1', target.port, signal))
  const previousMacProxy = process.platform === 'darwin' ? outboundProxy.registerMacProxyReader(() => '') : undefined

  function tunnel(authority: string) {
    return new Promise<Socket>((resolve, reject) => {
      const incoming = request({
        host: '127.0.0.1',
        port: coord.port,
        method: 'CONNECT',
        path: authority,
        headers: { 'proxy-authorization': authorization },
        signal: AbortSignal.timeout(2000),
      })
      incoming.once('error', reject)
      incoming.once('connect', (_res, socket: Socket) => resolve(socket))
      incoming.end()
    })
  }

  try {
    for (const envKey of ['HACHIMI_ISOLATED', 'https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY', 'NO_PROXY', 'no_proxy']) {
      vi.stubEnv(envKey, '')
    }
    vi.mocked(networkInterfaces).mockImplementation(() => {
      throw Object.assign(new Error('EAFNOSUPPORT'), { code: 'EAFNOSUPPORT' })
    })
    const resolveAll = lookup as unknown as (hostname: string, options: { all: true }) => Promise<{ address: string; family: number }[]>
    vi.mocked(resolveAll).mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])

    const socket = tls({ socket: await tunnel('dl.google.com:443'), servername: 'mcp.test', ca: tlsFixture.cert })
    try {
      await once(socket, 'secureConnect')
      expect(socket.authorized).toBe(true)
    } finally {
      socket.destroy()
    }
    expect(networkInterfaces).toHaveBeenCalledTimes(1)
    expect(dial).toHaveBeenCalledWith('93.184.216.34', 443, expect.any(AbortSignal))

    vi.mocked(resolveAll).mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }])
    await expect(tunnel('dl.google.com:443')).rejects.toThrow()
    expect(dial).toHaveBeenCalledTimes(1)
  } finally {
    dial.mockRestore()
    vi.mocked(networkInterfaces).mockRestore()
    vi.mocked(lookup).mockRestore()
    if (process.platform === 'darwin') outboundProxy.registerMacProxyReader(previousMacProxy)
    vi.unstubAllEnvs()
    await Promise.all([coord.close(), target.close()])
  }
})

function openTunnel(port: number, authorization: string, authority = 'dl.google.com:443') {
  return new Promise<Socket>((resolve, reject) => {
    const incoming = request({
      host: '127.0.0.1',
      port,
      method: 'CONNECT',
      path: authority,
      headers: { 'proxy-authorization': authorization },
      signal: AbortSignal.timeout(3000),
    })
    incoming.once('error', reject)
    incoming.once('connect', (_res, socket: Socket) => resolve(socket))
    incoming.end()
  })
}

it('allows at least 16 concurrent tunnels with the default cap and enforces maxActiveTunnels with slot reuse', async () => {
  const target = await serveTls((_req, res) => res.end('ok'))
  const key = 'fixture-cap-key'
  const authorization = 'Basic ' + Buffer.from('router:' + key).toString('base64')
  const coord = await createRouterCoordServer({ proxyKey: key })
  const cappedProxy = createRouterHttpsProxy(key, false, 2)
  const cappedServer = createServer()
  cappedServer.on('connect', cappedProxy.connect)
  await new Promise<void>((resolve) => cappedServer.listen(0, '127.0.0.1', resolve))
  const cappedPort = (cappedServer.address() as AddressInfo).port

  const rawConnect = outboundProxy.connectAddress
  const dial = vi.spyOn(outboundProxy, 'connectAddress').mockImplementation((_address, _port, signal) => rawConnect('127.0.0.1', target.port, signal))
  const previousMacProxy = process.platform === 'darwin' ? outboundProxy.registerMacProxyReader(() => '') : undefined

  const heldSockets: Socket[] = []
  try {
    for (const envKey of ['HACHIMI_ISOLATED', 'https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY', 'NO_PROXY', 'no_proxy']) {
      vi.stubEnv(envKey, '')
    }
    vi.mocked(networkInterfaces).mockReturnValue({})
    const resolveAll = lookup as unknown as (hostname: string, options: { all: true }) => Promise<{ address: string; family: number }[]>
    vi.mocked(resolveAll).mockResolvedValue([{ address: '93.184.216.34', family: 4 }])

    const sixteen = await Promise.all(Array.from({ length: 16 }, () => openTunnel(coord.port, authorization)))
    heldSockets.push(...sixteen)
    expect(sixteen).toHaveLength(16)
    for (const socket of sixteen) socket.destroy()

    const first = await openTunnel(cappedPort, authorization)
    const second = await openTunnel(cappedPort, authorization)
    heldSockets.push(first, second)

    await expect(openTunnel(cappedPort, authorization)).rejects.toThrow()

    const closed = once(first, 'close')
    first.destroy()
    await closed

    let reused: Socket | undefined
    await expect.poll(async () => {
      try {
        reused = await openTunnel(cappedPort, authorization)
        return true
      } catch {
        return false
      }
    }, { timeout: 2000, interval: 10 }).toBe(true)
    heldSockets.push(reused!)
    reused!.destroy()
    second.destroy()
  } finally {
    for (const socket of heldSockets) {
      if (!socket.destroyed) socket.destroy()
    }
    cappedProxy.close()
    await new Promise<void>((resolve) => cappedServer.close(() => resolve()))
    dial.mockRestore()
    vi.mocked(networkInterfaces).mockRestore()
    vi.mocked(lookup).mockRestore()
    if (process.platform === 'darwin') outboundProxy.registerMacProxyReader(previousMacProxy)
    vi.unstubAllEnvs()
    await Promise.all([coord.close(), target.close()])
  }
})
