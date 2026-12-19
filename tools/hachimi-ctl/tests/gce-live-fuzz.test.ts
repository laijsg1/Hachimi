import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import type { request as requestHttps } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { startModelRelay } from '../src/gce-live-fuzz.ts'

it('only relays authenticated completions to the fixed provider, replacing the disposable token', async () => {
  const requests: unknown[] = []
  const server = createServer((req, res) => {
    requests.push([req.url, req.headers.authorization])
    res.end('ok')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No port')
  const send = ((url: URL, options, callback) => request(
    new URL(url.pathname, 'http://127.0.0.1:' + address.port), options, callback,
  )) as typeof requestHttps
  const relay = await startModelRelay('https://provider.invalid/v4/', 'provider-key', send)
  try {
    const endpoint = relay.baseUrl + '/chat/completions'
    const headers = { authorization: 'Bearer ' + relay.token }
    expect((await fetch(endpoint, { headers })).status).toBe(403)
    expect((await fetch(endpoint, { method: 'POST' })).status).toBe(403)
    expect((await fetch(endpoint + '/extra', { headers, method: 'POST' })).status).toBe(403)
    expect(await (await fetch(endpoint, { method: 'POST', headers, body: '{}' })).text()).toBe('ok')
    expect(requests).toEqual([['/v4/chat/completions', 'Bearer provider-key']])
  } finally {
    relay.close()
    server.close()
  }
})

it('counts distinct upstream assistant answers and completed tasks, excluding receipts and private text', async () => {
  const baseDir = await mkdtemp(join(tmpdir(), 'proxy-test-'))
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const address = server.address()
  if (typeof address === 'string' || !address) throw new Error('No address')
  const script = new URL('../skills/ui-stateful-fuzzer/scripts/fuzz-proxy.mjs', import.meta.url)
  const { startFuzzProxy } = await import(script.href)
  const proxy = await startFuzzProxy({ baseDir, target: 'http://127.0.0.1:' + address.port, rewriteHost: true })
  const client = new WebSocket(proxy.proxyUrl.replace('http:', 'ws:') + '/ws')
  try {
    const [upstream] = await once(server, 'connection')
    const answer = { id: 'a', turnId: 'task', role: 'assistant', text: 'private answer' }
    const frames = [
      { type: 'message.created', message: { ...answer, id: 'b', turnId: 'other', kind: 'receipt' } },
      { type: 'message.created', message: { ...answer, id: 'c', turnId: 'other', role: 'user' } },
      { type: 'task.updated', task: { id: 'other', executionStatus: 'completed' } },
      { type: 'message.created', message: { ...answer, turnId: 'failed' } },
      { type: 'task.updated', task: { id: 'failed', executionStatus: 'failed' } },
      { type: 'message.created', message: answer },
      { type: 'message.created', message: answer },
      { type: 'task.updated', task: { id: 'task', executionStatus: 'completed' } },
    ]
    for (const frame of frames) {
      const received = once(client, 'message')
      upstream.send(JSON.stringify(frame))
      await received
    }
    const report = await (await fetch(proxy.controlUrl + '/export', { headers: { 'x-fuzz-token': proxy.controlToken } })).json()
    expect(report).toMatchObject({ assistantReplies: 1, completedTurns: 2 })
    expect(JSON.stringify(report)).not.toContain('private answer')
  } finally {
    client.terminate()
    await proxy.close()
    server.close()
    await rm(baseDir, { recursive: true, force: true })
  }
})
