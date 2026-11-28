import { once } from 'node:events'
import { createServer } from 'node:net'
import { createSecureServer } from 'node:http2'
import type { ServerHttp2Session } from 'node:http2'
import { gzipSync } from 'node:zlib'
import { afterEach, expect, it, vi } from 'vitest'
import { createOutboundHttp, OutboundError } from '../src/security/outbound-http.ts'
import { serveTls, tlsFixture } from './support/tls.ts'

const authorization = 'Bearer outbound-sentinel'
const secureStub = { hostname: 'mcp.test', ca: tlsFixture.cert }
const loopback = async () => ['127.0.0.1']
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function countedTls() {
  let requests = 0
  let credentialBytes = 0
  const server = await serveTls((req, res) => {
    ++requests
    credentialBytes += Buffer.byteLength(req.headers.authorization ?? '')
    if (req.url === '/oversized') {
      res.writeHead(200, { 'content-encoding': 'gzip' })
      res.end(gzipSync('a'.repeat(2048)))
    } else if (req.url !== '/hang') {
      res.end('fixture')
    }
  })
  cleanups.push(server.close)
  return { ...server, stats: () => ({ requests, credentialBytes }) }
}

it('denies unconfigured isolated destinations before resolving them', async () => {
  const resolve = vi.fn(loopback)
  const outbound = createOutboundHttp({ isolated: true, resolve })
  await expect(outbound('https://public.example.test')).rejects.toThrow(new OutboundError('outbound_destination'))
  await expect(outbound('https://127.0.0.1', { http2: true })).rejects.toMatchObject({ code: 'outbound_destination' })
  expect(resolve).not.toHaveBeenCalled()
})

it('accepts only the explicit IPv4 loopback fixture in isolation', async () => {
  const target = await countedTls()
  const resolve = vi.fn<() => Promise<string[]>>()
    .mockResolvedValueOnce(['127.0.0.1', '8.8.8.8'])
    .mockResolvedValueOnce(['8.8.8.8'])
    .mockResolvedValueOnce(['127.0.0.1', '::1'])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce(['127.0.0.1'])
  const outbound = createOutboundHttp({ isolated: true, resolve, testLoopback: secureStub })
  await expect(outbound(target.url.replace('mcp.test', 'other.test'))).rejects.toMatchObject({ code: 'outbound_destination' })
  expect(resolve).not.toHaveBeenCalled()
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await expect(outbound(target.url)).rejects.toMatchObject({ code: 'outbound_destination' })
  }
  expect(target.stats()).toEqual({ requests: 0, credentialBytes: 0 })
  expect((await outbound(target.url)).body.toString()).toBe('fixture')
  expect(target.stats()).toEqual({ requests: 1, credentialBytes: 0 })
})

it.each([
  '127.0.0.1', '127.2.0.1', '::1', '10.0.0.1', '172.16.0.1', '192.168.0.1', 'fc00::1', 'fd7a:115c:a1e0::1',
  '169.254.169.254', 'fe80::1', '100.64.0.1', '::ffff:127.0.0.1', '0.0.0.2', '::', '224.0.0.1', 'ff02::1',
  '255.255.255.255', '240.0.0.1', '2001:db8::1', '64:ff9b::7f00:1',
])('denies %s as a literal, resolved address and mixed answer before sending credentials', async (address) => {
  const target = await countedTls()
  const addresses = address.includes(':') ? '[' + address + ']' : address
  const headers = { authorization }
  const outbound = createOutboundHttp({ resolve: async () => [address] })
  await expect(outbound('https://' + addresses + ':' + target.port, { headers })).rejects.toMatchObject({ code: 'outbound_destination' })
  await expect(outbound(target.url, { headers })).rejects.toMatchObject({ code: 'outbound_destination' })
  const mixed = createOutboundHttp({ resolve: async () => ['8.8.8.8', address, '2606:4700:4700::1111'] })
  await expect(mixed(target.url, { headers })).rejects.toMatchObject({ code: 'outbound_destination' })
  const reachableFirst = createOutboundHttp({ resolve: async () => ['127.0.0.1', address], testLoopback: secureStub })
  if (address !== '127.0.0.1') await expect(reachableFirst(target.url, { headers })).rejects.toMatchObject({ code: 'outbound_destination' })
  expect(target.stats()).toEqual({ requests: 0, credentialBytes: 0 })
})

it('rejects insecure schemes, userinfo and private redirects without reaching the target', async () => {
  const target = await countedTls()
  let redirects = 0
  const source = await serveTls((_req, res) => {
    ++redirects
    res.writeHead(302, { location: 'https://127.0.0.1:' + target.port })
    res.end()
  })
  cleanups.push(source.close)
  const outbound = createOutboundHttp({ resolve: loopback, testLoopback: secureStub })
  for (const input of [target.url.replace('https:', 'http:'), target.url.replace('mcp.test', 'user:pass@mcp.test'),
    target.url.replace('mcp.test', '@mcp.test')]) {
    await expect(outbound(input, { headers: { authorization } })).rejects.toMatchObject({ code: 'outbound_url' })
  }
  await expect(outbound(source.url, { headers: { authorization } })).rejects.toMatchObject({ code: 'outbound_redirect' })
  expect(redirects).toBe(1)
  expect(target.stats()).toEqual({ requests: 0, credentialBytes: 0 })
})

it('pins DNS once, verifies the original TLS name and ignores environment proxy configuration', async () => {
  const target = await countedTls()
  const proxy = await countedTls()
  for (const variable of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    vi.stubEnv(variable, 'http://127.0.0.1:' + proxy.port)
  }
  vi.stubEnv('NO_PROXY', '')
  vi.stubEnv('NODE_USE_ENV_PROXY', '1')
  const resolve = vi.fn(loopback)
  const outbound = createOutboundHttp({ resolve, testLoopback: secureStub })
  const response = await outbound(target.url, { headers: { authorization } })
  expect(response.body.toString()).toBe('fixture')
  expect(resolve).toHaveBeenCalledExactlyOnceWith('mcp.test', expect.any(AbortSignal))
  const wrongName = createOutboundHttp({ resolve: loopback, testLoopback: { ...secureStub, hostname: 'different.test' } })
  await expect(wrongName(target.url.replace('mcp.test', 'different.test'), { headers: { authorization } }))
    .rejects.toMatchObject({ code: 'outbound_failed' })
  expect(target.stats()).toEqual({ requests: 1, credentialBytes: authorization.length })
  expect(proxy.stats()).toEqual({ requests: 0, credentialBytes: 0 })
})

it('enforces decompressed byte size, connection and total timeouts, and concurrency', async () => {
  const target = await countedTls()
  const raw = createServer((socket) => { socket.resume() })
  const sockets = new Set<import('node:net').Socket>()
  raw.on('connection', (socket) => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  raw.listen(0, '127.0.0.1')
  await once(raw, 'listening')
  const { port } = raw.address() as { port: number }
  cleanups.push(async () => {
    const closed = once(raw, 'close')
    raw.close()
    for (const socket of sockets) socket.destroy()
    await closed
  })
  const outbound = createOutboundHttp({ resolve: loopback, testLoopback: secureStub, maxResponseBytes: 64,
    connectTimeoutMs: 100, totalTimeoutMs: 350, maxConcurrent: 1 })
  await expect(outbound(target.url + '/oversized')).rejects.toMatchObject({ code: 'outbound_response_limit' })
  await expect(outbound('https://mcp.test:' + port)).rejects.toMatchObject({ code: 'outbound_timeout' })
  const first = outbound(target.url + '/hang')
  const result = expect(first).rejects.toMatchObject({ code: 'outbound_timeout' })
  await expect(outbound(target.url)).rejects.toMatchObject({ code: 'outbound_busy' })
  await result
  expect(target.stats()).toEqual({ requests: 2, credentialBytes: 0 })
})

it('uses the same pinned HTTPS policy and original TLS hostname for HTTP/2', async () => {
  const server = createSecureServer(tlsFixture)
  const sessions = new Set<ServerHttp2Session>()
  const requests: { authority?: string; authorization?: string }[] = []
  server.on('session', (session) => {
    sessions.add(session)
    session.once('close', () => sessions.delete(session))
  })
  server.on('stream', (stream, headers) => {
    requests.push({ authority: headers[':authority'], authorization: headers.authorization })
    stream.respond({ ':status': 200, 'content-encoding': 'gzip' })
    stream.end(gzipSync('http2 fixture'))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  cleanups.push(async () => {
    const closed = once(server, 'close')
    server.close()
    for (const session of sessions) session.destroy()
    await closed
  })
  const url = 'https://mcp.test:' + port
  const headers = { authorization }
  const strict = createOutboundHttp({ resolve: loopback })
  await expect(strict(url, { http2: true, headers })).rejects.toMatchObject({ code: 'outbound_destination' })
  expect(requests).toEqual([])
  const outbound = createOutboundHttp({ resolve: loopback, testLoopback: secureStub })
  expect((await outbound(url, { http2: true, headers })).body.toString()).toBe('http2 fixture')
  expect(requests).toEqual([{ authority: 'mcp.test:' + port, authorization }])
})
