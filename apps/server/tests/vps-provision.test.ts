import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { encodePairingBundle, vpsProvisionRequestSchema } from '@hachimi/protocol'
import { expect, test, vi } from 'vitest'
import { vpsProvisionPath, vpsProvisionRoute } from '../src/http/vps-provision.ts'
import { RequestError, sendJson } from '../src/http/json.ts'
import { gatewayOptions } from '../src/services/gateway.ts'
import { pairingFromOutput, vpsProvisionRunner } from '../src/services/vps-provision.ts'
import type { VpsProvisionRunner } from '../src/services/vps-provision.ts'

const pairing = encodePairingBundle({ v: 1, url: 'https://vps.example', code: 'synthetic', label: 'VPS' })
const input = { host: '203.0.113.7', user: 'ubuntu', port: 2222, keyPath: '~/.ssh/my key' }
const headers = { 'content-type': 'application/json', 'x-hachimi-local': 'provision-vps' }
const isolatedEnv = { HACHIMI_ISOLATED: '1', HACHIMI_APNS_URL: 'http://127.0.0.1:18790' }

async function fixture(provision?: VpsProvisionRunner) {
  const server = createServer((req, res) => {
    void vpsProvisionRoute(req, res, provision).catch((error: unknown) => {
      sendJson(res, error instanceof RequestError ? error.status : 500)
    })
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Test port not available')
  const origin = 'http://127.0.0.1:' + address.port
  return {
    origin,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    async post(body: object, extraHeaders = {}) {
      return new Promise<{ status?: number; body: string }>((resolve, reject) => {
        const req = request(origin + vpsProvisionPath, { method: 'POST', headers: { ...headers, ...extraHeaders } }, (res) => {
          const chunks: string[] = []
          res.setEncoding('utf8')
          res.on('data', (chunk: string) => chunks.push(chunk))
          res.on('end', () => resolve({ status: res.statusCode, body: chunks.join('') }))
          res.on('error', reject)
        })
        req.on('error', reject)
        req.end(JSON.stringify(body))
      })
    },
  }
}

test('local provisioning validates requests before invoking the runner and streams pairing progress', async () => {
  const run = vi.fn<VpsProvisionRunner>(async (_, progress) => {
    progress('connecting')
    progress('installing')
    progress('pairing')
    return pairing
  })
  const server = await fixture(run)
  try {
    expect(await (await fetch(server.origin + vpsProvisionPath)).json()).toEqual({ available: true })
    for (const unsafe of [{ host: 'x;id' }, { host: '-F' }, { user: 'root@hostname' }, { port: 0 }, { keyPath: '-F' }, { keyPath: '/a\nb' }]) {
      expect((await server.post({ ...input, ...unsafe })).status).toBe(400)
    }
    for (const extra of [{ host: 'vps.example' }, { origin: 'http://localhost.evil.test' }, { 'x-forwarded-for': '203.0.113.2' },
      { 'sec-fetch-site': 'cross-site' }, { 'tailscale-user-login': 'remote-user' }]) {
      expect((await server.post(input, extra)).status).toBe(404)
    }
    expect((await server.post(input, { 'x-hachimi-local': 'wrong' })).status).toBe(403)
    expect(run).not.toHaveBeenCalled()
    const response = await server.post(input, { origin: server.origin, 'sec-fetch-site': 'same-origin' })
    expect(response.status).toBe(200)
    expect(response.body.trim().split('\n').map((line) => JSON.parse(line))).toEqual([
      { stage: 'connecting' }, { stage: 'installing' }, { stage: 'pairing' }, { pairing },
    ])
    expect(run).toHaveBeenCalledExactlyOnceWith(input, expect.any(Function), expect.any(AbortSignal))
  } finally {
    await server.close()
  }
})

test('the provision route is disabled on VPS and runner errors have a terminal event', async () => {
  expect(gatewayOptions({}).vpsProvision).toBeUndefined()
  expect(typeof gatewayOptions({ HACHIMI_LOCAL_MODE: '1' }).vpsProvision).toBe('function')
  expect(typeof gatewayOptions({ HACHIMI_VPS_PROVISION_ENABLED: '1' }).vpsProvision).toBe('function')
  const disabled = await fixture()
  const failed = await fixture(async () => { throw new Error('模拟 SSH 失败') })
  try {
    const unavailable = await fetch(disabled.origin + vpsProvisionPath)
    expect(unavailable.status).toBe(200)
    expect(await unavailable.json()).toEqual({ available: false })
    const forwarded = await fetch(failed.origin + vpsProvisionPath, { headers: { 'x-forwarded-proto': 'https' } })
    expect(await forwarded.json()).toEqual({ available: false })
    expect((await disabled.post(input)).status).toBe(404)
    const response = await failed.post(input)
    expect(JSON.parse(response.body)).toEqual({ error: '模拟 SSH 失败' })
  } finally {
    await Promise.all([disabled.close(), failed.close()])
  }
})

test('validates one canonical pairing bundle and accepts IPv6 in brackets', () => {
  expect(vpsProvisionRequestSchema.parse({ ...input, host: '[2001:db8::2]' }).host).toBe('[2001:db8::2]')
  expect(pairingFromOutput('Login banner\r\n' + pairing + '\nExpires soon')).toBe(pairing)
  expect(() => pairingFromOutput(pairing + '\n' + pairing)).toThrow('有效配对码')
  expect(() => pairingFromOutput('hachimi-pair-v1:invalid')).toThrow('有效配对码')
})

test('isolated VPS provisioning requires a pairing fixture', () => {
  expect(() => vpsProvisionRunner({}, true)).toThrow('隔离模式下禁止发起真实 SSH 部署')
  expect(gatewayOptions({ ...isolatedEnv, HACHIMI_LOCAL_MODE: '1' }).vpsProvision).toBeUndefined()
})

test('gateway environment isolation applies to its default HTTPS transport', async () => {
  const { outbound } = gatewayOptions(isolatedEnv)
  await expect(outbound!('https://public.example.test')).rejects.toMatchObject({ code: 'outbound_destination' })
})
