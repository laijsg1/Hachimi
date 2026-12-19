import { EventEmitter, once } from 'node:events'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { waitForCdpEndpoint } from './support/cdp-readiness.ts'

function createFakeContext(connected = true) {
  const emitter = new EventEmitter()
  let isConnected = connected
  return {
    browser: () => ({ isConnected: () => isConnected }),
    on: (event: 'close', listener: () => void) => emitter.on(event, listener),
    off: (event: 'close', listener: () => void) => emitter.off(event, listener),
    closeNow() {
      isConnected = false
      emitter.emit('close')
    },
  }
}

describe('waitForCdpEndpoint', () => {
  const dirs: string[] = []
  const servers: Array<ReturnType<typeof createServer>> = []

  afterEach(async () => {
    await Promise.all(servers.splice(0).map(async (server) => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }))
    await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
  })

  it('rejects immediately when context closes mid-fetch instead of returning endpoint', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-cdp-close-'))
    dirs.push(dir)
    const context = createFakeContext(true)
    const requestReceived = Promise.withResolvers<void>()
    const server = createServer((_req, res) => {
      requestReceived.resolve()
      // Hold response open until context closes, then emit 200 to ensure post-close check rejects too.
      res.on('close', () => undefined)
      context.closeNow()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"Browser":"Chrome"}')
    })
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing port')
    await fs.writeFile(path.join(dir, 'DevToolsActivePort'), `${address.port}\n/devtools/browser/test\n`)

    const pending = waitForCdpEndpoint(dir, context, 5000)
    await requestReceived.promise
    await expect(pending).rejects.toThrow(/Browser context exited before CDP endpoint became ready/u)
  })

  it('includes last probe error on timeout deterministically after probe completion', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-cdp-diagnostic-'))
    dirs.push(dir)
    const context = createFakeContext(true)
    let fakeNow = 10_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow)
    const server = createServer((_req, res) => {
      // Advance clock past the 120ms deadline once the 503 response has been dispatched.
      res.on('finish', () => { fakeNow += 200 })
      res.writeHead(503)
      res.end('unavailable')
    })
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing port')
    await fs.writeFile(path.join(dir, 'DevToolsActivePort'), `${address.port}\n`)

    try {
      await expect(waitForCdpEndpoint(dir, context, 120)).rejects.toThrow(/last probe error: HTTP 503/u)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('strictly enforces real-time deadline when DevToolsActivePort never appears', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-cdp-deadline-'))
    dirs.push(dir)
    const context = createFakeContext(true)

    const started = Date.now()
    await expect(waitForCdpEndpoint(dir, context, 120)).rejects.toThrow(/Timed out waiting for CDP endpoint/u)
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('propagates non-ENOENT filesystem errors immediately without waiting for timeout', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hachimi-cdp-eisdir-'))
    dirs.push(dir)
    await fs.mkdir(path.join(dir, 'DevToolsActivePort'))
    const context = createFakeContext(true)

    const started = Date.now()
    await expect(waitForCdpEndpoint(dir, context, 5000)).rejects.toMatchObject({ code: 'EISDIR' })
    expect(Date.now() - started).toBeLessThan(1000)
  })
})
