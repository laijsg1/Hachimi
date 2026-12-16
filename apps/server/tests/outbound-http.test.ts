import { once } from 'node:events'
import { createServer } from 'node:net'
import { createSecureServer } from 'node:http2'
import type { ServerHttp2Session } from 'node:http2'
import { PassThrough } from 'node:stream'
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib'
import { afterEach, expect, it, vi } from 'vitest'
import { childEnvironment } from '../src/acp/process-launcher.ts'
import { createOutboundHttp, OutboundError } from '../src/security/outbound-http.ts'
import { readBody } from '../src/security/outbound-response.ts'
import * as proxyTransport from '../src/security/outbound-proxy.ts'
import { connectProxyFixture } from './support/connect-proxy.ts'
import { serveTls, tlsFixture } from './support/tls.ts'

const authorization = 'Bearer outbound-sentinel'
const secureStub = { hostname: 'mcp.test', ca: tlsFixture.cert }
const loopback = async () => ['127.0.0.1']
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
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
  const outbound = createOutboundHttp({ env: {}, resolve: async () => [address] })
  await expect(outbound('https://' + addresses + ':' + target.port, { headers })).rejects.toMatchObject({ code: 'outbound_destination' })
  await expect(outbound(target.url, { headers })).rejects.toMatchObject({ code: 'outbound_destination' })
  const mixed = createOutboundHttp({ env: {}, resolve: async () => ['8.8.8.8', address, '2606:4700:4700::1111'] })
  await expect(mixed(target.url, { headers })).rejects.toMatchObject({ code: 'outbound_destination' })
  const reachableFirst = createOutboundHttp({ env: {}, resolve: async () => ['127.0.0.1', address], testLoopback: secureStub })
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
  vi.stubEnv('HACHIMI_ISOLATED', '1')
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
  const strict = createOutboundHttp({ env: {}, resolve: loopback })
  await expect(strict(url, { http2: true, headers })).rejects.toMatchObject({ code: 'outbound_destination' })
  expect(requests).toEqual([])
  const outbound = createOutboundHttp({ resolve: loopback, testLoopback: secureStub })
  expect((await outbound(url, { http2: true, headers })).body.toString()).toBe('http2 fixture')
  expect(requests).toEqual([{ authority: 'mcp.test:' + port, authorization }])
})

it('uses CONNECT without local DNS and verifies the target TLS name before sending credentials', async () => {
  const target = await countedTls()
  const proxy = await connectProxyFixture(target.port)
  cleanups.push(proxy.close)
  const env = { HTTPS_PROXY: proxy.url.replace('://', '://fixture:proxy@') }
  const resolve = vi.fn(async () => { throw new Error('direct routing is blocked') })
  const outbound = createOutboundHttp({ env, ca: tlsFixture.cert, resolve })
  expect((await outbound(target.url, { headers: { authorization } })).body.toString()).toBe('fixture')
  await expect(outbound(target.url.replace('mcp.test', 'wrong.test'), { headers: { authorization } })).rejects.toMatchObject({ code: 'outbound_failed' })
  for (const host of ['127.0.0.1', '[::1]', '169.254.169.254', 'foo.local.', 'metadata.google.internal', '198.18.0.1']) {
    await expect(outbound('https://' + host)).rejects.toMatchObject({ code: 'outbound_destination' })
  }
  expect(resolve).not.toHaveBeenCalled()
  expect(proxy.requests).toEqual(['mcp.test', 'wrong.test'].map((host) => ({
    authority: host + ':' + target.port, authorization: 'Basic ' + Buffer.from('fixture:proxy').toString('base64'),
  })))
  expect(target.stats()).toEqual({ requests: 1, credentialBytes: authorization.length })
  const bypass = createOutboundHttp({ env: { ...env, NO_PROXY: '.test' }, resolve: loopback })
  await expect(bypass(target.url)).rejects.toMatchObject({ code: 'outbound_destination' })
  const isolated = createOutboundHttp({ env: { ...env, HACHIMI_ISOLATED: '1' }, resolve })
  await expect(isolated(target.url)).rejects.toMatchObject({ code: 'outbound_destination' })
  expect(proxy.requests).toHaveLength(2)
})

it('permits a Fake-IP DNS answer only in local mode and falls back across addresses before sending', async () => {
  const target = await countedTls()
  const rawConnect = proxyTransport.connectAddress
  const dial = vi.spyOn(proxyTransport, 'connectAddress').mockImplementation((address, port, signal) => {
    if (address.startsWith('198.19.')) return rawConnect('127.0.0.1', port, signal)
    return Promise.reject(new Error('IPv6 unreachable'))
  })
  const resolve = vi.fn(async () => ['2606:4700:4700::1111', '198.19.0.49'])
  const options = { env: {}, ca: tlsFixture.cert, resolve }
  await expect(createOutboundHttp(options)(target.url)).rejects.toMatchObject({ code: 'outbound_destination' })
  const local = createOutboundHttp({ ...options, localMode: true })
  await expect(local('https://198.19.0.49:' + target.port)).rejects.toMatchObject({ code: 'outbound_destination' })
  expect(dial).not.toHaveBeenCalled()
  expect((await local(target.url)).status).toBe(200)
  expect(dial.mock.calls.map(([host]) => host)).toEqual(['2606:4700:4700::1111', '198.19.0.49'])
  expect(target.stats()).toEqual({ requests: 1, credentialBytes: 0 })
})

it('parses macOS scutil proxy settings, caches for 5s and disables lookup in isolation', () => {
  const scutil = [
    '<dictionary> {',
    '  ExceptionsList : <array> {',
    '    0 : 127.0.0.1',
    '    1 : *.internal.test',
    '    2 : <local>',
    '  }',
    '  HTTPSEnable : 1',
    '  HTTPSProxy : 127.0.0.1',
    '  HTTPSPort : 7897',
    '}',
  ].join('\n')
  expect(proxyTransport.parseScutilProxy(scutil)).toEqual({
    https: 'http://127.0.0.1:7897', http: undefined, all: undefined, exceptions: ['127.0.0.1', '*.internal.test'],
  })
  if (process.platform !== 'darwin') return
  let port = 7897
  const reads = vi.fn(() => 'HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : ' + port + '\nExceptionsList : <array> {\n  0 : bypass.example\n}\n')
  const previous = proxyTransport.registerMacProxyReader(reads)
  let now = 10_000
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  try {
    vi.stubEnv('https_proxy', '')
    vi.stubEnv('HTTPS_PROXY', '')
    vi.stubEnv('http_proxy', '')
    vi.stubEnv('HTTP_PROXY', '')
    vi.stubEnv('all_proxy', '')
    vi.stubEnv('ALL_PROXY', '')
    vi.stubEnv('HACHIMI_ISOLATED', '')
    expect(proxyTransport.upstreamProxy(new URL('https://example.com'))?.href).toBe('http://127.0.0.1:7897/')
    expect(proxyTransport.upstreamProxy(new URL('https://bypass.example'))).toBeUndefined()
    port = 8899
    now += 4000
    expect(proxyTransport.upstreamProxy(new URL('https://example.com'))?.href).toBe('http://127.0.0.1:7897/')
    expect(reads).toHaveBeenCalledTimes(1)
    now += 2000
    expect(proxyTransport.upstreamProxy(new URL('https://example.com'))?.href).toBe('http://127.0.0.1:8899/')
    expect(reads).toHaveBeenCalledTimes(2)
    expect(proxyTransport.upstreamProxy(new URL('https://example.com'), true)).toBeUndefined()
    vi.stubEnv('HACHIMI_ISOLATED', '1')
    expect(proxyTransport.upstreamProxy(new URL('https://example.com'))).toBeUndefined()
  } finally {
    clock.mockRestore()
    proxyTransport.registerMacProxyReader(previous)
  }
})

it('dynamically toggles macOS scutil proxy on, off, and to a new port for both outbound and spawned ACP env', () => {
  if (process.platform !== 'darwin') return
  let scutilOutput = [
    '<dictionary> {',
    '  ExceptionsList : <array> {',
    '    0 : bypass.example',
    '    1 : <local>',
    '  }',
    '  HTTPSEnable : 1',
    '  HTTPSProxy : 127.0.0.1',
    '  HTTPSPort : 7897',
    '  HTTPEnable : 1',
    '  HTTPProxy : 127.0.0.1',
    '  HTTPPort : 7897',
    '}',
  ].join('\n')
  const previous = proxyTransport.registerMacProxyReader(() => scutilOutput)
  let now = 50_000
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
  try {
    for (const key of proxyTransport.proxyKeys) vi.stubEnv(key, '')
    vi.stubEnv('HACHIMI_ISOLATED', '')
    const launch = { executable: '/usr/local/bin/agy', args: ['acp'], cwd: '/tmp' }
    expect(proxyTransport.upstreamProxy(new URL('https://example.com'))?.href).toBe('http://127.0.0.1:7897/')
    expect(childEnvironment(launch)).toMatchObject({
      HTTPS_PROXY: 'http://127.0.0.1:7897',
      https_proxy: 'http://127.0.0.1:7897',
      HTTP_PROXY: 'http://127.0.0.1:7897',
      http_proxy: 'http://127.0.0.1:7897',
      NO_PROXY: 'bypass.example,127.0.0.1,localhost,::1',
    })

    scutilOutput = '<dictionary> {\n  HTTPSEnable : 0\n  HTTPEnable : 0\n  SOCKSEnable : 0\n}\n'
    now += 5001
    expect(proxyTransport.upstreamProxy(new URL('https://example.com'))).toBeUndefined()
    const disabledEnv = childEnvironment(launch)
    expect(disabledEnv.HTTPS_PROXY).toBeUndefined()
    expect(disabledEnv.https_proxy).toBeUndefined()
    expect(disabledEnv.HTTP_PROXY).toBeUndefined()
    expect(disabledEnv.ALL_PROXY).toBeUndefined()
    expect(disabledEnv.NO_PROXY).toBe('127.0.0.1,localhost,::1')

    scutilOutput = 'HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7899\n'
    now += 5001
    expect(proxyTransport.upstreamProxy(new URL('https://example.com'))?.href).toBe('http://127.0.0.1:7899/')
    expect(childEnvironment(launch)).toMatchObject({
      HTTPS_PROXY: 'http://127.0.0.1:7899',
      HTTP_PROXY: 'http://127.0.0.1:7899',
      NO_PROXY: '127.0.0.1,localhost,::1',
    })
  } finally {
    clock.mockRestore()
    proxyTransport.registerMacProxyReader(previous)
  }
})

it('rejects oversized Brotli, Gzip, and plain responses promptly without leaking concurrency slots', async () => {
  const bigHtml = '<html><body>' + 'x'.repeat(2 * 1024 * 1024) + '</body></html>'
  const compressedBr = brotliCompressSync(Buffer.from(bigHtml))
  const compressedGzip = gzipSync(Buffer.from(bigHtml))
  const server = await serveTls((req, res) => {
    if (req.url === '/br-big') {
      res.writeHead(200, { 'content-encoding': 'br', 'content-type': 'text/html' })
      res.end(compressedBr)
    } else if (req.url === '/gzip-big') {
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'text/html' })
      res.end(compressedGzip)
    } else if (req.url === '/plain-big') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end(bigHtml)
    } else {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok')
    }
  })
  cleanups.push(server.close)
  const outbound = createOutboundHttp({
    resolve: loopback, testLoopback: secureStub, maxResponseBytes: 1024 * 1024, maxConcurrent: 1, totalTimeoutMs: 5000,
  })
  for (const path of ['/br-big', '/gzip-big', '/plain-big']) {
    await expect(outbound(server.url + path)).rejects.toMatchObject({ code: 'outbound_response_limit' })
    expect((await outbound(server.url + '/ok')).body.toString()).toBe('ok')
  }
})

it('rejects early decoder EOF followed by upstream error and truncated compressed streams', async () => {
  for (const [encoding, payload] of [
    ['br', brotliCompressSync(Buffer.from('hello world'))],
    ['deflate', deflateSync(Buffer.from('hello world'))],
  ] as const) {
    const src = new PassThrough()
    const reading = readBody(src, encoding, 1024, new AbortController().signal)
    await new Promise<void>((resolve) => src.write(payload, () => resolve()))
    await new Promise<void>((resolve) => src.write(Buffer.from('trailing-garbage'), () => resolve()))
    src.destroy(new Error('upstream_failed_after_decoder_end'))
    await expect(reading).rejects.toThrow('upstream_failed_after_decoder_end')
  }

  for (const [encoding, truncated] of [
    ['br', brotliCompressSync(Buffer.from('hello world '.repeat(200))).subarray(0, 10)],
    ['gzip', gzipSync(Buffer.from('hello world '.repeat(200))).subarray(0, 10)],
    ['deflate', deflateSync(Buffer.from('hello world '.repeat(200))).subarray(0, 10)],
  ] as const) {
    const src = new PassThrough()
    const reading = readBody(src, encoding, 1024 * 1024, new AbortController().signal)
    src.end(truncated)
    await expect(reading).rejects.toThrow()
  }

  // Premature upstream close without readable end MUST reject even when complete === true
  const premature = Object.assign(new PassThrough(), { complete: true })
  const prematureReading = readBody(premature, undefined, 1024, new AbortController().signal)
  premature.destroy()
  await expect(prematureReading).rejects.toMatchObject({ code: 'outbound_failed' })
})

it('rejects HTTP/2 partial responses terminated by RST_STREAM(CANCEL) and destroys the session', async () => {
  const { constants } = await import('node:http2')
  const server = createSecureServer(tlsFixture)
  const sessions = new Set<ServerHttp2Session>()
  let serverSessionClosed = false
  server.on('session', (session) => {
    sessions.add(session)
    session.once('close', () => {
      serverSessionClosed = true
      sessions.delete(session)
    })
  })
  server.on('stream', (stream, headers) => {
    stream.on('error', () => {})
    if (headers[':path'] === '/rst') {
      stream.respond({ ':status': 200 }, { waitForTrailers: true })
      stream.write('partial-body', () => {
        stream.close(constants.NGHTTP2_CANCEL)
      })
    } else if (headers[':path'] === '/silent-close') {
      stream.session?.destroy()
    } else {
      stream.respond({ ':status': 200 })
      stream.end('ok')
    }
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
  const outbound = createOutboundHttp({ resolve: loopback, testLoopback: secureStub, totalTimeoutMs: 5000 })
  await expect(outbound(`https://mcp.test:${port}/rst`, { http2: true })).rejects.toMatchObject({ code: 'outbound_failed' })
  await expect.poll(() => serverSessionClosed).toBe(true)
  await expect(outbound(`https://mcp.test:${port}/silent-close`, { http2: true })).rejects.toMatchObject({ code: 'outbound_failed' })
})

it('succeeds on delayed Brotli flush after request close and rejects pre-header silent socket close on HTTP/1.1', async () => {
  const delayedPayload = brotliCompressSync(Buffer.from('delayed-brotli-ok-'.repeat(64)))
  const server = await serveTls((req, res) => {
    if (req.url === '/delayed-br') {
      res.writeHead(200, { 'content-encoding': 'br', 'content-type': 'text/plain' })
      res.write(delayedPayload.subarray(0, 12), () => {
        setImmediate(() => res.end(delayedPayload.subarray(12)))
      })
    } else if (req.url === '/silent-close') {
      req.socket.destroy()
    } else {
      res.end('ok')
    }
  })
  cleanups.push(server.close)
  const outbound = createOutboundHttp({ resolve: loopback, testLoopback: secureStub, totalTimeoutMs: 5000 })
  const delayed = await outbound(server.url + '/delayed-br')
  expect(delayed.status).toBe(200)
  expect(delayed.body.toString()).toBe('delayed-brotli-ok-'.repeat(64))
  await expect(outbound(server.url + '/silent-close')).rejects.toMatchObject({ code: 'outbound_failed' })
})

it('preserves SSE early completion, handles SSE callback exceptions, and guards late stream errors', async () => {
  const server = await serveTls((req, res) => {
    if (req.url === '/sse-complete') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.end('event: done\ndata: first\n\nevent: ignored\ndata: second\n\n')
    } else if (req.url === '/sse-throw') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: boom\n\n')
    }
  })
  cleanups.push(server.close)
  const outbound = createOutboundHttp({ resolve: loopback, testLoopback: secureStub, totalTimeoutMs: 5000 })
  const seen: string[] = []
  const sseRes = await outbound(server.url + '/sse-complete', {
    onEvent(event) {
      seen.push(`${event.type}:${event.data}`)
      return event.type === 'done'
    },
  })
  expect(sseRes.status).toBe(200)
  expect(seen).toEqual(['done:first'])

  await expect(outbound(server.url + '/sse-throw', {
    onEvent() { throw new Error('callback_boom') },
  })).rejects.toMatchObject({ code: 'outbound_failed' })

  // Late stream error after teardown must not cause uncaughtException
  const src = new PassThrough()
  const reading = readBody(src, undefined, 4, new AbortController().signal)
  src.write(Buffer.from('12345678'))
  await expect(reading).rejects.toMatchObject({ code: 'outbound_response_limit' })
  expect(() => src.emit('error', new Error('late_error_after_destroy'))).not.toThrow()
})
