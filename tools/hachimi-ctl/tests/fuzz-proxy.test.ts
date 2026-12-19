import { once } from 'node:events'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { startFuzzProxy } from '../src/fuzz-proxy.ts'
import { readTraceArtifact, redactSensitiveObject, redactSensitiveText, redactUrlQuery, writeTraceArtifact } from '../src/fuzz-trace.ts'

async function startMockUpstream() {
  let replyToNativePing = true
  const wssMain = new WebSocketServer({ noServer: true, autoPong: false })
  const wssVnc = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => (protocols.has('binary') ? 'binary' : false),
  })
  const mainSockets: WebSocket[] = []
  const receivedMain: string[] = []
  const receivedPings: Buffer[] = []

  wssMain.on('connection', (socket) => {
    mainSockets.push(socket)
    socket.on('ping', (data) => {
      receivedPings.push(Buffer.from(data))
      if (replyToNativePing) socket.pong(data)
    })
    socket.on('message', (data, isBinary) => {
      if (isBinary) return
      const text = data.toString('utf8')
      receivedMain.push(text)
      try {
        const parsed = JSON.parse(text) as { type?: string; sentAtMs?: number }
        if (parsed.type === 'ping') {
          socket.send(JSON.stringify({ version: 2, kind: 'ephemeral', type: 'pong', sentAtMs: parsed.sentAtMs ?? 1 }))
        }
      } catch {
        // Ignore non-JSON test frames.
      }
    })
  })

  wssVnc.on('connection', (socket) => {
    socket.send(Buffer.from('RFB 003.008\n', 'ascii'), { binary: true })
    socket.on('message', (data, isBinary) => {
      if (isBinary) socket.send(data, { binary: true })
    })
  })

  const server = createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?', 1)[0]
    if (pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok' }))
      return
    }
    if (pathname === '/api/ws-ticket') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ticket: 'canary_ws_ticket_001' }))
      return
    }
    if (pathname === '/mcp-oauth/callback') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<h1>OAuth OK</h1>')
      return
    }
    res.writeHead(404).end('not found')
  })

  server.on('upgrade', (req, socket, head) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (parsedUrl.pathname === '/ws') {
      if (parsedUrl.searchParams.get('ticket') === 'reject_401') {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
        return
      }
      wssMain.handleUpgrade(req, socket, head, (ws) => wssMain.emit('connection', ws, req))
      return
    }
    if (parsedUrl.pathname === '/ws/vnc') {
      wssVnc.handleUpgrade(req, socket, head, (ws) => wssVnc.emit('connection', ws, req))
      return
    }
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Mock upstream failed to bind')

  return {
    url: `http://127.0.0.1:${address.port}`,
    mainSockets,
    receivedMain,
    receivedPings,
    setReplyToNativePing: (enabled: boolean) => { replyToNativePing = enabled },
    async close() {
      for (const ws of mainSockets) ws.terminate()
      wssMain.close()
      wssVnc.close()
      const closed = once(server, 'close')
      server.close()
      await closed
    },
  }
}

async function openClientWs(url: string, protocols?: string | string[]): Promise<WebSocket> {
  const ws = protocols ? new WebSocket(url, protocols) : new WebSocket(url)
  await once(ws, 'open')
  return ws
}

function nextJsonFrame(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const onMessage = (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      if (isBinary) return
      cleanup()
      resolve(JSON.parse(data.toString()) as Record<string, unknown>)
    }
    const onClose = () => {
      cleanup()
      reject(new Error('WebSocket closed before expected frame'))
    }
    const cleanup = () => {
      ws.off('message', onMessage)
      ws.off('close', onClose)
    }
    ws.on('message', onMessage)
    ws.once('close', onClose)
  })
}

async function waitFor<T>(predicate: () => T | undefined | false, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = predicate()
    if (value) return value
    await new Promise((resolve) => setImmediate(resolve))
  }
  throw new Error('Timed out waiting for condition')
}

describe('fuzz-proxy and fuzz-trace', () => {
  it('holds and releases server->client frames in strict FIFO order with manual release', async () => {
    const upstream = await startMockUpstream()
    const proxy = await startFuzzProxy({ targetUrl: upstream.url })
    const ws = await openClientWs(`ws://127.0.0.1:${proxy.port}/ws?ticket=canary_ticket_alpha&appState=active`)
    try {
      const received: Array<Record<string, unknown>> = []
      ws.on('message', (data, isBinary) => {
        if (!isBinary) received.push(JSON.parse(data.toString()) as Record<string, unknown>)
      })

      const serverSocket = await waitFor(() => upstream.mainSockets.at(-1))
      const barrier = proxy.hold({ direction: 'server->client', type: 'stream.delta' })

      serverSocket.send(JSON.stringify({ type: 'stream.delta', seq: 1, text: 'first' }))
      serverSocket.send(JSON.stringify({ type: 'stream.delta', seq: 2, text: 'second' }))
      serverSocket.send(JSON.stringify({ type: 'message.created', seq: 3, text: 'final' }))

      const matched = await barrier.reached
      expect(matched).toMatchObject({ holdId: barrier.id, matched: true, direction: 'server->client', frameType: 'stream.delta' })
      expect(received).toEqual([])

      const outcome = barrier.release()
      expect(outcome).toMatchObject({ holdId: barrier.id, releasedBy: 'manual', matchedFrameType: 'stream.delta' })
      expect(outcome!.matchedCount).toBeGreaterThanOrEqual(1)

      await waitFor(() => received.length === 3)
      expect(received.map((frame) => frame.seq)).toEqual([1, 2, 3])
      expect(proxy.step().recentHoldOutcomes.at(-1)?.releasedBy).toBe('manual')
      expect(proxy.step().hardErrors).toEqual([])
    } finally {
      ws.close()
      await proxy.close()
      await upstream.close()
    }
  })

  it('auto-releases a held frame on timeout and rejects cleanly on reachTimeoutMs when unmatched', async () => {
    const upstream = await startMockUpstream()
    const proxy = await startFuzzProxy({ targetUrl: upstream.url })
    const ws = await openClientWs(`ws://127.0.0.1:${proxy.port}/ws?ticket=canary_ticket_timeout&appState=active`)
    try {
      const serverSocket = await waitFor(() => upstream.mainSockets.at(-1))
      const barrier = proxy.hold({ direction: 'server->client', type: 'preview.chunk', timeoutMs: 80 })
      const framePromise = nextJsonFrame(ws)

      serverSocket.send(JSON.stringify({ type: 'preview.chunk', text: 'delayed-by-timeout' }))
      await barrier.reached

      const delivered = await framePromise
      expect(delivered).toMatchObject({ type: 'preview.chunk', text: 'delayed-by-timeout' })
      expect(proxy.step().recentHoldOutcomes.at(-1)).toMatchObject({
        holdId: barrier.id,
        releasedBy: 'timeout',
        matchedFrameType: 'preview.chunk',
      })

      const unmatched = proxy.hold({ type: 'never.arrives', reachTimeoutMs: 60 })
      await expect(unmatched.reached).rejects.toThrow(/timed out after 60ms/u)
      expect(proxy.step().activeHolds).toEqual([])
    } finally {
      ws.close()
      await proxy.close()
      await upstream.close()
    }
  })

  it('scopes holds by task/session/state metadata and forwards native+JSON ping/pong with autoPong disabled', async () => {
    const upstream = await startMockUpstream()
    const proxy = await startFuzzProxy({ targetUrl: upstream.url })
    const ws = await openClientWs(`ws://127.0.0.1:${proxy.port}/ws?ticket=canary_ticket_scope&appState=active`)
    try {
      const received: Array<Record<string, unknown>> = []
      const pongs: Buffer[] = []
      ws.on('message', (data, isBinary) => {
        if (!isBinary) received.push(JSON.parse(data.toString()) as Record<string, unknown>)
      })
      ws.on('pong', (payload) => pongs.push(Buffer.from(payload)))

      const serverSocket = await waitFor(() => upstream.mainSockets.at(-1))

      // Verify autoPong=false: when upstream withholds pong, proxy MUST NOT synthesize a pong!
      upstream.setReplyToNativePing(false)
      ws.ping(Buffer.from('no-pong-probe'))
      await waitFor(() => upstream.receivedPings.some((b) => b.toString('utf8') === 'no-pong-probe'))
      // Confirm round-trip after ping using an app-level JSON ping/pong so we don't need fixed waits
      ws.send(JSON.stringify({ version: 2, kind: 'ephemeral', type: 'ping', sentAtMs: 111 }))
      await waitFor(() => received.some((frame) => frame.type === 'pong' && frame.sentAtMs === 111))
      expect(pongs.filter((b) => b.toString('utf8') === 'no-pong-probe')).toHaveLength(0)

      // Re-enable upstream pong -> client receives EXACTLY 1 pong (no duplicate from autoPong)
      upstream.setReplyToNativePing(true)
      const barrier = proxy.hold({
        direction: 'server->client',
        type: 'task.updated',
        sessionId: 'sess-target',
        turnId: 'task-42',
      })

      // Unrelated session passes through
      serverSocket.send(JSON.stringify({ type: 'session.updated', session: { id: 'sess-other' } }))
      await waitFor(() => received.some((frame) => frame.type === 'session.updated'))

      // Target task.updated (sessionId under task.sessionId, turnId under task.id) engages the barrier
      serverSocket.send(JSON.stringify({ type: 'task.updated', task: { id: 'task-42', sessionId: 'sess-target', status: 'running' } }))
      serverSocket.send(JSON.stringify({ type: 'dot.state', sessionId: 'sess-target', state: { turnId: 'task-42', kind: 'working' } }))
      await barrier.reached
      expect(received.some((frame) => frame.type === 'task.updated')).toBe(false)

      // Native WS ping produces exactly 1 pong while barrier is held
      ws.ping(Buffer.from('hb-native'))
      await waitFor(() => pongs.some((buf) => buf.toString('utf8') === 'hb-native'))
      // Flush another JSON ping/pong to confirm no second native pong arrived
      ws.send(JSON.stringify({ version: 2, kind: 'ephemeral', type: 'ping', sentAtMs: 123456 }))
      await waitFor(() => received.some((frame) => frame.type === 'pong' && frame.sentAtMs === 123456))
      expect(pongs.filter((b) => b.toString('utf8') === 'hb-native')).toHaveLength(1)
      expect(received.some((frame) => frame.type === 'task.updated')).toBe(false)

      proxy.release(barrier.id)
      await waitFor(() => received.some((frame) => frame.type === 'dot.state'))
      expect(received.filter((f) => f.type === 'task.updated' || f.type === 'dot.state').map((f) => f.type)).toEqual([
        'task.updated',
        'dot.state',
      ])
    } finally {
      ws.close()
      await proxy.close()
      await upstream.close()
    }
  })

  it('binds unscoped holds to the matched connection so closing Client A never discards Client B held frames', async () => {
    const upstream = await startMockUpstream()
    const proxy = await startFuzzProxy({ targetUrl: upstream.url })
    const wsA = await openClientWs(`ws://127.0.0.1:${proxy.port}/ws?ticket=canary_client_a&appState=active`)
    const wsB = await openClientWs(`ws://127.0.0.1:${proxy.port}/ws?ticket=canary_client_b&appState=active`)
    try {
      await waitFor(() => upstream.mainSockets.length === 2)
      const serverB = upstream.mainSockets[1]!
      const receivedB: Array<Record<string, unknown>> = []
      wsB.on('message', (data, isBinary) => {
        if (!isBinary) receivedB.push(JSON.parse(data.toString()) as Record<string, unknown>)
      })

      const barrier = proxy.hold({ direction: 'server->client', type: 'turn.update' })
      serverB.send(JSON.stringify({ type: 'turn.update', seq: 1 }))
      serverB.send(JSON.stringify({ type: 'turn.update', seq: 2 }))
      serverB.send(JSON.stringify({ type: 'turn.update', seq: 3 }))
      const matched = await barrier.reached
      expect(matched.generation).toBe(2)

      // Close Client A while Client B's frames are held -> Client B's hold MUST remain intact!
      const closedA = once(wsA, 'close')
      wsA.close(1000, 'client-a-done')
      await closedA
      await waitFor(() => proxy.activeConnections().length === 1)
      expect(proxy.step().activeHolds).toHaveLength(1)
      expect(receivedB).toEqual([])

      // Manual release delivers all 3 frames to Client B in strict FIFO order
      const outcome = barrier.release()
      expect(outcome?.releasedBy).toBe('manual')
      await waitFor(() => receivedB.length === 3)
      expect(receivedB.map((f) => f.seq)).toEqual([1, 2, 3])
      expect(proxy.step().hardErrors).toEqual([])
    } finally {
      wsA.terminate()
      wsB.close()
      await proxy.close()
      await upstream.close()
    }
  })

  it('scopes expected revocation/disconnect to specific generations and does not advance wsGenerations on rejected 401 upgrades', async () => {
    const upstream = await startMockUpstream()
    const proxy = await startFuzzProxy({ targetUrl: upstream.url })
    const wsOwner = await openClientWs(`ws://127.0.0.1:${proxy.port}/ws?ticket=canary_owner&appState=active`)
    const wsDevice2 = await openClientWs(`ws://127.0.0.1:${proxy.port}/ws?ticket=canary_d2&appState=active`)
    try {
      await waitFor(() => upstream.mainSockets.length === 2)
      expect(proxy.step().wsGenerations['/ws']).toBe(2)

      // A rejected 401 upgrade MUST NOT advance wsGenerations['/ws']!
      proxy.markExpectedUpgradeRejection(401, '/ws', 1)
      const status401 = await new Promise<number>((resolve, reject) => {
        const badWs = new WebSocket(`ws://127.0.0.1:${proxy.port}/ws?ticket=reject_401&appState=active`)
        badWs.once('unexpected-response', (_req, res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        })
        badWs.once('open', () => {
          badWs.close()
          reject(new Error('Expected 401 rejection'))
        })
      })
      expect(status401).toBe(401)
      expect(proxy.step().wsGenerations['/ws']).toBe(2)
      expect(proxy.step().rejectedUpgrades).toEqual([expect.objectContaining({ path: '/ws', status: 401, expected: true })])

      // Mark expected revocation ONLY for Device 2 (generation 2)
      proxy.markExpectedRevocation({ path: '/ws', generation: 2 })
      const ownerServer = upstream.mainSockets[0]!
      const ownerClosed = once(wsOwner, 'close')
      ownerServer.close(1011, 'unexpected-owner-crash')
      await ownerClosed

      // Owner's unexpected 1011 MUST still be recorded as a hardError (NOT swallowed by Device 2's scope!)
      await waitFor(() => proxy.step().hardErrors.some((err) => err.code === 1011))
      expect(proxy.step().hardErrors.some((err) => err.code === 1011)).toBe(true)

      // Device 2's scoped revocation close (1006 terminate) does NOT add a second hardError
      const errCountBeforeD2 = proxy.step().hardErrors.length
      const d2Closed = once(wsDevice2, 'close')
      upstream.mainSockets[1]!.terminate()
      await d2Closed
      await waitFor(() => proxy.activeConnections().length === 0)
      expect(proxy.step().hardErrors.length).toBe(errCountBeforeD2)
    } finally {
      wsOwner.terminate()
      wsDevice2.terminate()
      await proxy.close()
      await upstream.close()
    }
  })

  it('propagates close codes, blocks reconnect with 503, and increments wsGenerations on reconnect', async () => {
    const upstream = await startMockUpstream()
    const proxy = await startFuzzProxy({ targetUrl: upstream.url })
    const ws1 = await openClientWs(`ws://127.0.0.1:${proxy.port}/ws?ticket=canary_ticket_gen1&appState=active`)
    let ws2: WebSocket | undefined
    try {
      expect(proxy.step().wsGenerations['/ws']).toBe(1)

      const closed = new Promise<{ code: number; reason: string }>((resolve) => {
        ws1.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }))
      })
      proxy.blockReconnect(true)
      const disconnected = proxy.disconnect({ path: '/ws', code: 1012, reason: 'service-restart' })
      expect(disconnected).toBe(1)
      expect(await closed).toEqual({ code: 1012, reason: 'service-restart' })

      const ticketRes = await fetch(`${proxy.url}/api/ws-ticket`)
      expect(ticketRes.status).toBe(503)

      const blockedStatus = await new Promise<number>((resolve, reject) => {
        const blockedWs = new WebSocket(`ws://127.0.0.1:${proxy.port}/ws?ticket=canary_blocked&appState=active`)
        blockedWs.once('unexpected-response', (_req, res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        })
        blockedWs.once('open', () => {
          blockedWs.close()
          reject(new Error('Expected blocked WS to fail with 503'))
        })
      })
      expect(blockedStatus).toBe(503)

      proxy.blockReconnect(false)
      expect((await fetch(`${proxy.url}/api/ws-ticket`)).status).toBe(200)
      ws2 = await openClientWs(`ws://127.0.0.1:${proxy.port}/ws?ticket=canary_ticket_gen2&appState=active`)
      expect(proxy.step().wsGenerations['/ws']).toBe(2)
      expect(proxy.step().hardErrors).toEqual([])
    } finally {
      ws1.terminate()
      ws2?.close()
      await proxy.close()
      await upstream.close()
    }
  })

  it('forwards /ws/vnc binary frames transparently with subprotocol preservation', async () => {
    const upstream = await startMockUpstream()
    const proxy = await startFuzzProxy({ targetUrl: upstream.url })
    const vnc = new WebSocket(`ws://127.0.0.1:${proxy.port}/ws/vnc?ticket=canary_vnc_ticket`, ['binary'])
    // Register banner listener synchronously before open so frames bundled with HTTP 101 are never missed.
    const bannerPromise = new Promise<Buffer>((resolve) => {
      vnc.once('message', (data, isBinary) => {
        expect(isBinary).toBe(true)
        resolve(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer))
      })
    })
    await once(vnc, 'open')
    try {
      expect(vnc.protocol).toBe('binary')
      const banner = await bannerPromise
      expect(banner.toString('ascii')).toBe('RFB 003.008\n')

      const payload = Buffer.from([0x04, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x61])
      const echoed = new Promise<Buffer>((resolve) => {
        vnc.once('message', (data, isBinary) => {
          expect(isBinary).toBe(true)
          resolve(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer))
        })
      })
      vnc.send(payload, { binary: true })
      expect(await echoed).toEqual(payload)
      expect(proxy.step().wsGenerations['/ws/vnc']).toBe(1)
    } finally {
      vnc.close()
      await proxy.close()
      await upstream.close()
    }
  })

  it('redacts all sensitive credentials, vault key maps, hch_dev tokens, full cookies, and state query params', async () => {
    const upstream = await startMockUpstream()
    const proxy = await startFuzzProxy({ targetUrl: upstream.url })
    const tempDir = await mkdtemp(join(tmpdir(), 'hachimi-fuzz-trace-'))
    const ws = await openClientWs(`ws://127.0.0.1:${proxy.port}/ws?ticket=canary_secret_ticket_999&appState=active`)
    try {
      const secrets = {
        pairing: 'hachimi-pair-v1:canary_pair_payload_abc123',
        deviceToken: 'hch_dev_canary_device_token_987654',
        bearer: 'canary_bearer_token_xyz789',
        accessTok: 'canary_access_token_111',
        refreshTok: 'canary_refresh_token_222',
        oauthCode: 'canary_oauth_code_333',
        oauthState: 'canary_oauth_state_444',
        cookieFirst: 'canary_cookie_first_555',
        cookieSecond: 'canary_cookie_second_666',
        setCookieVal: 'canary_set_cookie_777',
        opsToken: 'canary_ops_token_888',
        composioCtrl: 'canary_composio_ctrl_999',
        vaultKeyA: 'canary_vault_key_a_101',
        vaultKeyB: 'canary_vault_key_b_202',
        vaultKeyCustom: 'canary_vault_key_custom_303',
      }

      // 1. URL query redacts ticket, code, token, AND state
      const redactedUrl = redactUrlQuery(
        `/mcp-oauth/callback?ticket=canary_secret_ticket_999&code=${secrets.oauthCode}&state=${secrets.oauthState}&appState=active`,
      )
      expect(redactedUrl).toBe('/mcp-oauth/callback?ticket=%5BREDACTED%5D&code=%5BREDACTED%5D&state=%5BREDACTED%5D&appState=active')

      // 2. Full Cookie / Set-Cookie header values (past semicolons), hch_dev_ device tokens, state query, and pairing codes
      const redactedLines = redactSensitiveText([
        `Authorization: Bearer ${secrets.bearer}`,
        `Cookie: a=${secrets.cookieFirst}; session=${secrets.cookieSecond}; theme=dark`,
        `Set-Cookie: sid=${secrets.setCookieVal}; HttpOnly; Secure; SameSite=Lax`,
        `device=${secrets.deviceToken} pair=${secrets.pairing}`,
        `callback=/mcp-oauth/callback?state=${secrets.oauthState}&code=${secrets.oauthCode}`,
      ].join('\n'))
      for (const secret of [
        secrets.bearer,
        secrets.cookieFirst,
        secrets.cookieSecond,
        secrets.setCookieVal,
        secrets.deviceToken,
        'canary_pair_payload_abc123',
        secrets.oauthState,
        secrets.oauthCode,
      ]) {
        expect(redactedLines).not.toContain(secret)
      }

      // 3. Normalized credential keys + vault { keys: { ... } } map redaction in exportTrace / writeTraceArtifact
      const trace = proxy.exportTrace(
        [
          {
            seq: 1,
            atMs: Date.now(),
            kind: 'fill',
            target: 'pairing-input',
            value: secrets.pairing,
            detail: {
              bearerToken: secrets.bearer,
              access_token: secrets.accessTok,
              refresh_token: secrets.refreshTok,
              code: secrets.oauthCode,
              oauthState: secrets.oauthState,
              pairing: secrets.pairing,
              vaultKeyMaterial: secrets.vaultKeyCustom,
              opsToken: secrets.opsToken,
              authToken: secrets.deviceToken,
              composioControlToken: secrets.composioCtrl,
              keys: { k1: secrets.vaultKeyA, k2: secrets.vaultKeyB },
              url: `${proxy.url}/ws?ticket=canary_secret_ticket_999&state=${secrets.oauthState}`,
            },
          },
        ],
        { note: `token=${secrets.deviceToken}` },
        { seed: 42, scenario: 'redaction-test' },
      )

      const tracePath = join(tempDir, 'repro-trace.json')
      await writeTraceArtifact(tracePath, trace)
      const roundTripped = await readTraceArtifact(tracePath)
      const serialized = JSON.stringify(roundTripped)

      for (const secret of [
        'canary_secret_ticket_999',
        'canary_pair_payload_abc123',
        secrets.deviceToken,
        secrets.bearer,
        secrets.accessTok,
        secrets.refreshTok,
        secrets.oauthCode,
        secrets.oauthState,
        secrets.opsToken,
        secrets.composioCtrl,
        secrets.vaultKeyA,
        secrets.vaultKeyB,
        secrets.vaultKeyCustom,
      ]) {
        expect(serialized).not.toContain(secret)
      }
      expect(redactSensitiveObject({ keys: { k1: 'a', nested: { k2: 'b' } } })).toEqual({
        keys: { k1: '[REDACTED]', nested: { k2: '[REDACTED]' } },
      })
    } finally {
      ws.close()
      await proxy.close()
      await upstream.close()
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('confines static distDir serving against traversal and symlink escapes while proxying gateway HTTP routes', async () => {
    const upstream = await startMockUpstream()
    const tempDir = await mkdtemp(join(tmpdir(), 'hachimi-fuzz-static-'))
    const distDir = join(tempDir, 'dist')
    const outsideFile = join(tempDir, 'secret-outside.txt')
    await mkdir(join(distDir, 'assets'), { recursive: true })
    await writeFile(join(distDir, 'index.html'), '<!doctype html><title>Hachimi SPA</title>')
    await writeFile(join(distDir, 'assets', 'app.js'), 'console.log("ok")')
    await writeFile(outsideFile, 'DO_NOT_LEAK_OUTSIDE')
    await symlink(outsideFile, join(distDir, 'assets', 'escape.txt'))

    const proxy = await startFuzzProxy({ targetUrl: upstream.url, distDir })
    try {
      const home = await fetch(`${proxy.url}/`)
      expect(home.status).toBe(200)
      expect(await home.text()).toContain('Hachimi SPA')

      const spaRoute = await fetch(`${proxy.url}/deep/route`)
      expect(spaRoute.status).toBe(200)
      expect(await spaRoute.text()).toContain('Hachimi SPA')

      const asset = await fetch(`${proxy.url}/assets/app.js`)
      expect(asset.status).toBe(200)
      expect(asset.headers.get('content-type')).toContain('text/javascript')

      const health = await fetch(`${proxy.url}/health`)
      expect(health.status).toBe(200)
      expect(await health.json()).toEqual({ status: 'ok' })

      const oauth = await fetch(`${proxy.url}/mcp-oauth/callback`)
      expect(oauth.status).toBe(200)
      expect(await oauth.text()).toContain('OAuth OK')

      for (const badPath of [
        '/../secret-outside.txt',
        '/%2e%2e/secret-outside.txt',
        '/assets/../../secret-outside.txt',
        '/assets/escape.txt',
      ]) {
        const res = await fetch(`${proxy.url}${badPath}`)
        expect([403, 404]).toContain(res.status)
        expect(await res.text()).not.toContain('DO_NOT_LEAK_OUTSIDE')
      }
    } finally {
      await proxy.close()
      await upstream.close()
      await rm(tempDir, { recursive: true, force: true })
    }
  })
})
