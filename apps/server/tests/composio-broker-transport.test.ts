import { once } from 'node:events'
import { createServer } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { expect, it, vi } from 'vitest'
import { composioBrokerTransport } from '../src/security/composio-broker-transport.ts'
import { createOutboundHttp } from '../src/security/outbound-http.ts'
import { serveTls, tlsFixture } from './support/tls.ts'

vi.mock('node:https', { spy: true })

it.each([
  'http://composio.example.test', 'http://127.0.0.2:18790', 'http://localhost:18790', 'http://127.0.0.1:18790/v1',
  'https://composio.example.test?x=1', 'https://user:pass@composio.example.test',
])('rejects a broker URL outside the supported origins: %s', (url) => {
  expect(() => composioBrokerTransport(url)).toThrow('composio_broker_origin_invalid')
})

it('denies a public broker in isolation without DNS, TLS connections or credentials', async () => {
  vi.mocked(httpsRequest).mockClear()
  const resolve = vi.fn(async () => ['8.8.8.8'])
  const beforeSend = vi.fn(() => ({ authorization: 'Bearer fixture' }))
  const transport = composioBrokerTransport('https://broker.example.test', createOutboundHttp({ isolated: true, resolve }))
  await expect(transport.send('/v1/toolkits', { beforeSend })).rejects.toMatchObject({ code: 'outbound_destination' })
  expect(resolve).not.toHaveBeenCalled()
  expect(httpsRequest).not.toHaveBeenCalled()
  expect(beforeSend).not.toHaveBeenCalled()
})

it('injects the installation bearer and retains the broker response budget on HTTPS', async () => {
  const authorization = 'Bearer fixture'
  const body = JSON.stringify({ value: 'x'.repeat(1024 * 1024) })
  const sent: (string | undefined)[] = []
  const server = await serveTls((request, response) => {
    sent.push(request.headers.authorization)
    response.writeHead(200, { 'content-type': 'application/json' }).end(body)
  })
  try {
    const transport = composioBrokerTransport(server.url, createOutboundHttp({
      resolve: async () => ['127.0.0.1'], testLoopback: { hostname: 'mcp.test', ca: tlsFixture.cert },
    }))
    const result = await transport.send('/v1/toolkits', { beforeSend: () => ({ authorization }) })
    expect(result.status).toBe(200)
    expect(result.body.byteLength).toBe(Buffer.byteLength(body))
    expect(sent).toEqual([authorization])
  } finally {
    await server.close()
  }
})

it('refuses loopback redirects and attaches authorization only once', async () => {
  const paths: (string | undefined)[] = []
  const server = createServer((request, response) => {
    paths.push(request.url)
    response.writeHead(302, { location: '/unexpected' }).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('fixture_broker_address')
    const transport = composioBrokerTransport('http://127.0.0.1:' + address.port + '/', createOutboundHttp({ isolated: true }))
    const beforeSend = vi.fn(() => ({ authorization: 'Bearer fixture' }))
    await expect(transport.send('/v1/toolkits', { beforeSend })).rejects.toThrow('outbound_redirect')
    expect(beforeSend).toHaveBeenCalledTimes(1)
    expect(paths).toEqual(['/v1/toolkits'])
  } finally {
    const closed = once(server, 'close')
    server.close()
    await closed
  }
})
