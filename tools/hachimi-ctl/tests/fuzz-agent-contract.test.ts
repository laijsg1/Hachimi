import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { encodePairingBundle } from '@hachimi/protocol'
import { describe, expect, it } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { createHachimiFuzzBridge, serveStdioMcp, validateStaticDistDir } from '../src/fuzz-agent-mcp.ts'
import {
  buildMinimalBrowserEnv,
  buildPiAgentConfig,
  EXCLUDED_PLAYWRIGHT_TOOLS,
  evaluateDeterministicVerdict,
  runLiveFuzzAgent,
  sanitizeReportText,
} from '../src/fuzz-agent-runner.ts'
import { writeTraceArtifact } from '../src/fuzz-trace.ts'
import { runIsolatedCommand } from '../src/isolated-process.ts'

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-fuzz-contract-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function createMinimalDist(dir: string) {
  await mkdir(join(dir, 'assets'), { recursive: true })
  await writeFile(join(dir, 'index.html'), '<!doctype html><html><body>ok</body></html>', 'utf8')
  await writeFile(join(dir, 'assets', 'app.js'), 'console.log("ok")', 'utf8')
  await writeFile(join(dir, 'assets', 'style.css'), 'body{color:#111}', 'utf8')
  await writeFile(join(dir, 'assets', 'katex.ttf'), 'fake-ttf', 'utf8')
  await writeFile(join(dir, 'assets', 'katex.otf'), 'fake-otf', 'utf8')
  await writeFile(join(dir, 'assets', 'katex.woff2'), 'fake-woff2', 'utf8')
  await writeFile(join(dir, 'site.webmanifest'), '{"name":"Hachimi"}', 'utf8')
}

async function startLocalWsUpstream(options: {
  failComposioApps?: boolean
  failOauthComplete?: boolean
  desktopEnabled?: boolean
  readyToolkits?: string[]
  draftToolkits?: string[]
  initiatedMockToolkits?: string[]
  enabledGrants?: number
  invitedGrants?: number
} = {}) {
  const wss = new WebSocketServer({ noServer: true })
  const sockets: WebSocket[] = []
  const deletedDevicePaths: string[] = []
  const mockControlHits: string[] = []
  const gatewayBusinessHits: string[] = []
  const createdAccounts: Array<{ id: string; toolkit: string; status: string }> = []
  const mockAccounts: Array<{ id: string; status: string; toolkit: { slug: string } }> = (options.initiatedMockToolkits ?? []).map((slug) => ({
    id: randomUUID(),
    status: 'INITIATED',
    toolkit: { slug },
  }))
  const accounts: Array<{ id: string; toolkit: string; label: string; status: 'draft' | 'ready' | 'reconnect_required'; tools: Array<{ name: string; description: string; inputSchemaHash: string; access: 'read' | 'write'; granted: boolean; schemaChanged: boolean }> }> = [
    ...(options.readyToolkits ?? []).map((tk) => ({
      id: randomUUID(),
      toolkit: tk,
      label: `Ready ${tk}`,
      status: 'ready' as const,
      tools: [{ name: `${tk.toUpperCase()}_WRITE`, description: `Write ${tk}`, inputSchemaHash: 'a'.repeat(64), access: 'write' as const, granted: false, schemaChanged: false }],
    })),
    ...(options.draftToolkits ?? []).map((tk) => ({
      id: randomUUID(),
      toolkit: tk,
      label: `Draft ${tk}`,
      status: 'draft' as const,
      tools: [{ name: `${tk.toUpperCase()}_WRITE`, description: `Write ${tk}`, inputSchemaHash: 'b'.repeat(64), access: 'write' as const, granted: false, schemaChanged: false }],
    })),
  ]
  wss.on('connection', (ws) => {
    sockets.push(ws)
    ws.on('message', (data, isBinary) => {
      if (isBinary) return
      const parsed = JSON.parse(data.toString('utf8')) as { type?: string; seq?: number }
      if (parsed.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', seq: parsed.seq ?? 1 }))
      }
    })
  })
  const server = createServer(async (req, res) => {
    const pathname = (req.url ?? '/').split('?', 1)[0] ?? '/'
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c)
    const rawBody = Buffer.concat(chunks).toString('utf8')
    if (pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok' }))
      return
    }
    if (pathname === '/api/capabilities') {
      if (!req.headers.authorization) {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ desktopEnabled: Boolean(options.desktopEnabled) }))
      return
    }
    if (pathname === '/api/pairing/redeem' && req.method === 'POST') {
      res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({
        deviceId: 'dev_owner_001',
        bearerToken: 'hch_dev_owner_canary_token_abcdef123456',
        role: 'owner',
      }))
      return
    }
    if (pathname.startsWith('/api/devices/') && req.method === 'DELETE') {
      deletedDevicePaths.push(pathname)
      res.writeHead(204).end()
      return
    }
    if (pathname === '/api/apps/composio' && req.method === 'GET') {
      gatewayBusinessHits.push('GET /api/apps/composio')
      if (options.failComposioApps) {
        res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'composio_unavailable' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        configured: true,
        catalogUnlocked: true,
        managedBroker: true,
        firstToolkit: 'gmail',
        accounts,
        budget: { bytes: 0, limit: 100_000 },
      }))
      return
    }
    if (pathname === '/api/apps/composio/accounts' && req.method === 'POST') {
      const parsed = JSON.parse(rawBody || '{}') as { toolkit?: string; label?: string }
      const id = randomUUID()
      const acct = {
        id,
        toolkit: parsed.toolkit ?? 'github',
        label: parsed.label ?? 'Created',
        status: 'draft' as const,
        tools: [{ name: 'GITHUB_CREATE_ISSUE', description: 'Create issue', inputSchemaHash: 'c'.repeat(64), access: 'write' as const, granted: false, schemaChanged: false }],
      }
      accounts.push(acct)
      createdAccounts.push({ id, toolkit: acct.toolkit, status: acct.status })
      res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify(acct))
      return
    }
    const connectMatch = /^\/api\/apps\/composio\/accounts\/([^/]+)\/connect$/u.exec(pathname)
    if (connectMatch?.[1] && req.method === 'POST') {
      const acctId = connectMatch[1]
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        authorizeUrl: `https://mock.composio.test/auth?accountId=${encodeURIComponent(acctId)}`,
        state: 's'.repeat(43),
        expiresAtMs: Date.now() + 60_000,
      }))
      return
    }
    const toolsMatch = /^\/api\/apps\/composio\/accounts\/([^/]+)\/tools$/u.exec(pathname)
    if (toolsMatch?.[1] && req.method === 'PATCH') {
      const acct = accounts.find((a) => a.id === toolsMatch[1])
      if (acct) {
        for (const t of acct.tools) t.granted = true
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, account: acct }))
      return
    }
    if (pathname === '/api/apps/oauth/complete' && req.method === 'POST') {
      const parsed = JSON.parse(rawBody || '{}') as { callbackUrl?: string }
      const u = new URL(parsed.callbackUrl ?? 'https://audit-mock.hachimi.invalid/mcp-oauth/callback')
      const acctId = u.searchParams.get('accountId')
      const acct = accounts.find((a) => a.id === acctId)
      if (acct && !options.failOauthComplete) acct.status = 'ready'
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ kind: 'composio', targetId: acct?.id ?? acctId ?? randomUUID() }))
      return
    }
    if (pathname === '/api/ambient' && req.method === 'GET') {
      gatewayBusinessHits.push('GET /api/ambient')
      const readyAcct = accounts.find((a) => a.status === 'ready')
      const grants = [
        ...Array.from({ length: options.enabledGrants ?? 0 }, () => ({
          id: randomUUID(), connectorKind: 'composio' as const, accountId: readyAcct?.id ?? randomUUID(), label: 'Ready grant',
          grantedReadTools: ['SLACK_LIST_MESSAGES'], scopeHint: 'slack', grantGeneration: 1, intervalMs: 900_000,
          enabled: true, lastSyncAtMs: null, lastStatus: 'ready' as const, canRestrict: false,
        })),
        ...Array.from({ length: options.invitedGrants ?? 0 }, () => ({
          id: randomUUID(), connectorKind: 'composio' as const, accountId: readyAcct?.id ?? randomUUID(), label: 'Invited grant',
          grantedReadTools: ['GMAIL_FETCH_EMAILS'], scopeHint: 'gmail', grantGeneration: 1, intervalMs: 900_000,
          enabled: false, lastSyncAtMs: null, lastStatus: 'invited' as const, canRestrict: false,
        })),
      ]
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ grants, watches: [], activeHours: '08:00-22:00' }))
      return
    }
    if (pathname === '/__mock/state' && req.method === 'GET') {
      mockControlHits.push('GET /__mock/state')
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, accounts: mockAccounts }))
      return
    }
    if (pathname === '/__mock/oauth/complete' && req.method === 'POST') {
      mockControlHits.push('POST /__mock/oauth/complete')
      const parsed = JSON.parse(rawBody || '{}') as { authorizeUrl?: string; accountId?: string }
      const acctId = parsed.accountId ?? new URL(parsed.authorizeUrl ?? 'https://mock.composio.test/auth').searchParams.get('accountId') ?? ''
      const mAcct = mockAccounts.find((a) => a.id === acctId)
      if (mAcct) mAcct.status = 'ACTIVE'
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        callbackUrl: `https://audit-mock.hachimi.invalid/mcp-oauth/callback?accountId=${encodeURIComponent(acctId)}`,
      }))
      return
    }
    if (pathname.startsWith('/__mock/')) {
      mockControlHits.push(`${req.method ?? 'GET'} ${pathname}`)
      res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, count: 1 }))
      return
    }
    res.writeHead(404).end('not found')
  })
  server.on('upgrade', (req, socket, head) => {
    const pathname = (req.url ?? '/').split('?', 1)[0]
    if (pathname === '/ws') {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))
      return
    }
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Upstream WS failed to bind')
  return {
    url: `http://127.0.0.1:${addr.port}`,
    sockets,
    deletedDevicePaths,
    mockControlHits,
    gatewayBusinessHits,
    createdAccounts,
    mockAccounts,
    accounts,
    async close() {
      for (const s of sockets) s.terminate()
      wss.close()
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    },
  }
}

describe('validateStaticDistDir', () => {
  it('accepts standard static web assets including KaTeX .ttf/.otf and .webmanifest', async () => {
    await withTempDir(async (dir) => {
      await createMinimalDist(dir)
      const res = await validateStaticDistDir(dir)
      expect(res.fileCount).toBe(7)
      expect(res.totalBytes).toBeGreaterThan(0)
    })
  })

  it('rejects symlinks, disallowed extensions (.sh/.exe/.cjs), and missing index.html', async () => {
    await withTempDir(async (dir) => {
      const target = join(dir, 'outside.txt')
      await writeFile(target, 'secret', 'utf8')

      const symDist = join(dir, 'sym-dist')
      await createMinimalDist(symDist)
      await symlink(target, join(symDist, 'leak.txt'))
      await expect(validateStaticDistDir(symDist)).rejects.toThrow(/Symlink rejected/u)

      for (const badName of ['payload.sh', 'runner.exe', 'hook.cjs']) {
        const badDist = join(dir, `bad-${badName}`)
        await createMinimalDist(badDist)
        await writeFile(join(badDist, badName), 'nope', 'utf8')
        await expect(validateStaticDistDir(badDist)).rejects.toThrow(/Disallowed file extension/u)
      }

      const noIndex = join(dir, 'no-index')
      await mkdir(noIndex, { recursive: true })
      await writeFile(join(noIndex, 'app.js'), 'console.log(1)', 'utf8')
      await expect(validateStaticDistDir(noIndex)).rejects.toThrow(/missing regular index\.html/iu)
    })
  })
})

describe('buildMinimalBrowserEnv & buildPiAgentConfig', () => {
  it('strips FUZZ_LLM_API_KEY, GITHUB_TOKEN, and arbitrary secrets from browser env', () => {
    const env = buildMinimalBrowserEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/tmp/home',
      LANG: 'en_US.UTF-8',
      FUZZ_LLM_API_KEY: 'canary-llm-secret-value',
      GITHUB_TOKEN: 'canary-gh-token-value',
      HACHIMI_AUTH_TOKEN: 'canary-gw-secret',
      ARBITRARY_SECRET: 'should-not-leak',
    })
    expect(env.PATH).toBe('/usr/bin:/bin')
    expect(env.HOME).toBe('/tmp/home')
    expect(env.PLAYWRIGHT_BROWSERS_PATH).toBe('0')
    expect(env.FUZZ_LLM_API_KEY).toBeUndefined()
    expect(env.GITHUB_TOKEN).toBeUndefined()
    expect(env.HACHIMI_AUTH_TOKEN).toBeUndefined()
    expect(env.ARBITRARY_SECRET).toBeUndefined()
  })

  it('configures GLM (zai) and DeepSeek (deepseek) compat, hides browser_run_code_unsafe, and wipes parent env via /usr/bin/env -i', async () => {
    await withTempDir(async (dir) => {
      const canaryLlmKey = ['canary', 'parent', 'llm', 'key', '11223344'].join('_')
      const canaryGhToken = ['canary', 'parent', 'gh', 'tok', '55667788'].join('_')
      const poisonedEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: dir,
        FUZZ_LLM_API_KEY: canaryLlmKey,
        GITHUB_TOKEN: canaryGhToken,
      }

      const glmDir = join(dir, 'glm')
      const glmCfg = await buildPiAgentConfig({
        agentDir: glmDir,
        baseUrl: 'https://api.example.test/v1/',
        model: 'glm-5.3-flash',
        sourceEnv: poisonedEnv,
        targetEnv: 'fake-agy',
      })
      const glmModels = JSON.parse(await readFile(glmCfg.modelsPath, 'utf8')) as {
        providers: Record<string, { api: string; apiKey: string; authHeader: boolean; baseUrl: string; models: Array<{ id: string; reasoning: boolean; input: string[]; compat: { thinkingFormat: string } }> }>
      }
      expect(glmModels.providers['hachimi-glm']?.baseUrl).toBe('https://api.example.test/v1')
      expect(glmModels.providers['hachimi-glm']?.api).toBe('openai-completions')
      expect(glmModels.providers['hachimi-glm']?.apiKey).toBe('${FUZZ_LLM_API_KEY}')
      expect(glmModels.providers['hachimi-glm']?.authHeader).toBe(true)
      expect(glmModels.providers['hachimi-glm']?.models[0]?.compat.thinkingFormat).toBe('zai')
      expect(glmModels.providers['hachimi-glm']?.models[0]?.input).toEqual(['text', 'image'])
      expect(glmModels.providers['hachimi-glm']?.models[0]?.reasoning).toBe(true)

      const settings = JSON.parse(await readFile(glmCfg.settingsPath, 'utf8')) as { images: { autoResize: boolean; blockImages: boolean } }
      expect(settings.images).toEqual({ autoResize: false, blockImages: false })

      const mcpRaw = await readFile(glmCfg.mcpPath!, 'utf8')
      expect(mcpRaw).not.toContain(canaryLlmKey)
      expect(mcpRaw).not.toContain(canaryGhToken)
      const mcp = JSON.parse(mcpRaw) as {
        mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string>; exposure: string; toolExposure?: Record<string, string> }>
      }
      const pwEntry = mcp.mcpServers.playwright!
      const bridgeEntry = mcp.mcpServers['hachimi-fuzz']!
      expect(pwEntry.command).toBe('/usr/bin/env')
      expect(pwEntry.args[0]).toBe('-i')
      expect(pwEntry.args).toContain('--image-responses=allow')
      expect(pwEntry.env).toEqual({})
      expect(pwEntry.exposure).toBe('direct')
      expect(pwEntry.toolExposure?.browser_run_code_unsafe).toBe('hidden')

      expect(bridgeEntry.command).toBe('/usr/bin/env')
      expect(bridgeEntry.args[0]).toBe('-i')
      expect(bridgeEntry.env).toEqual({})

      // P0-1 real spawned-child proof: simulate Pi merging parent process.env (with FUZZ_LLM_API_KEY) when spawning mcp.json command/args.
      const envPrefix = pwEntry.args.slice(0, pwEntry.args.findIndex((arg) => arg.endsWith('playwright-mcp')))
      const probe = await runIsolatedCommand(pwEntry.command, [
        ...envPrefix,
        process.execPath,
        '-e',
        'console.log(JSON.stringify({ llm: process.env.FUZZ_LLM_API_KEY ?? "ABSENT", gh: process.env.GITHUB_TOKEN ?? "ABSENT", pw: process.env.PLAYWRIGHT_BROWSERS_PATH ?? "ABSENT" }))',
      ], {
        env: { ...process.env, FUZZ_LLM_API_KEY: canaryLlmKey, GITHUB_TOKEN: canaryGhToken },
      })
      expect(probe.exitCode).toBe(0)
      expect(JSON.parse(probe.output)).toEqual({ llm: 'ABSENT', gh: 'ABSENT', pw: '0' })

      const dsDir = join(dir, 'deepseek')
      const dsCfg = await buildPiAgentConfig({
        agentDir: dsDir,
        baseUrl: 'http://127.0.0.1:4321/v1',
        model: 'deepseek-flash',
        includeMcp: false,
      })
      const dsModels = JSON.parse(await readFile(dsCfg.modelsPath, 'utf8')) as {
        providers: Record<string, { models: Array<{ compat: { thinkingFormat: string } }> }>
      }
      expect(dsModels.providers['hachimi-deepseek']?.models[0]?.compat.thinkingFormat).toBe('deepseek')
      expect(dsCfg.mcpPath).toBeNull()

      await expect(buildPiAgentConfig({
        agentDir: join(dir, 'bad-url'),
        baseUrl: 'http://remote.example.test/v1',
        model: 'glm-5.3-flash',
      })).rejects.toThrow(/must use HTTPS/u)
    })
  })
})

describe('fuzz-agent-mcp stdio JSON-RPC bridge & security hardening', () => {
  it('handles initialize -> tools/list -> fuzz_target_info -> ws_hold -> ws_release -> collect_evidence over live FuzzProxy', async () => {
    await withTempDir(async (dir) => {
      const distDir = join(dir, 'dist')
      await createMinimalDist(distDir)
      const evidenceOut = join(dir, 'evidence.json')
      const upstream = await startLocalWsUpstream()
      const canaryOpsToken = 'canary_ops_secret_token_9876543210'
      const bridge = await createHachimiFuzzBridge({
        mode: 'external',
        targetUrl: upstream.url,
        distDir,
        evidenceOut,
        opsUrl: 'http://127.0.0.1:19999',
        opsToken: canaryOpsToken,
      })

      const clientIn = new PassThrough()
      const serverOut = new PassThrough()
      const lines = createInterface({ input: serverOut })
      const nextResponse = () => new Promise<Record<string, unknown>>((resolve) => {
        lines.once('line', (line) => resolve(JSON.parse(line) as Record<string, unknown>))
      })
      const rpc = async (id: number, method: string, params?: Record<string, unknown>) => {
        const pending = nextResponse()
        clientIn.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n')
        return pending
      }
      const servePromise = serveStdioMcp(bridge, { input: clientIn, output: serverOut })
      let ws: WebSocket | null = null

      try {
        const initRes = await rpc(1, 'initialize', { protocolVersion: '2025-03-26' })
        expect((initRes.result as { serverInfo: { name: string } }).serverInfo.name).toBe('hachimi-fuzz')

        const listRes = await rpc(2, 'tools/list')
        const toolNames = ((listRes.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name)
        expect(toolNames).toEqual(expect.arrayContaining([
          'fuzz_target_info', 'fuzz_scenario', 'ws_hold', 'ws_release',
          'ws_disconnect', 'ws_block_reconnect', 'ws_status',
          'composio_event', 'pair_secondary_device', 'collect_evidence',
        ]))
        expect(toolNames).not.toContain('revoke_secondary_device')

        const infoRes = await rpc(3, 'tools/call', { name: 'fuzz_target_info', arguments: {} })
        const infoText = ((infoRes.result as { content: Array<{ text: string }> }).content[0]!).text
        expect(infoText).not.toContain(canaryOpsToken)
        const info = JSON.parse(infoText) as { targetUrl: string; mode: string; mandatoryChecklist?: unknown }
        expect(info.mode).toBe('external')
        expect(info.targetUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/u)
        expect(info.mandatoryChecklist).toBeUndefined()

        const wsUrl = bridge.proxyUrl.replace(/^http:/u, 'ws:') + '/ws'
        ws = new WebSocket(wsUrl)
        const received: string[] = []
        const receivedEvents: Array<() => void> = []
        ws.on('message', (data) => {
          received.push(data.toString('utf8'))
          const notify = receivedEvents.shift()
          if (notify) notify()
        })
        await once(ws, 'open')

        const holdRes = await rpc(4, 'tools/call', {
          name: 'ws_hold',
          arguments: { direction: 'server->client', type: 'reply.preview', timeoutMs: 10_000 },
        })
        const holdPayload = JSON.parse(((holdRes.result as { content: Array<{ text: string }> }).content[0]!).text) as { holdId: string; active: boolean }
        expect(holdPayload.active).toBe(true)

        upstream.sockets[0]!.send(JSON.stringify({ type: 'reply.preview', text: 'held-chunk-01' }))
        const gotPong = new Promise<void>((resolve) => receivedEvents.push(resolve))
        ws.send(JSON.stringify({ type: 'ping', seq: 42 }))
        await gotPong
        expect(received).toHaveLength(1)
        expect(JSON.parse(received[0]!).type).toBe('pong')

        const gotHeld = new Promise<void>((resolve) => receivedEvents.push(resolve))
        const releaseRes = await rpc(5, 'tools/call', { name: 'ws_release', arguments: { holdId: holdPayload.holdId } })
        const releasePayload = JSON.parse(((releaseRes.result as { content: Array<{ text: string }> }).content[0]!).text) as {
          outcomes: Array<{ holdId: string; releasedBy: string; matchedCount: number }>
        }
        expect(releasePayload.outcomes).toHaveLength(1)
        expect(releasePayload.outcomes[0]?.releasedBy).toBe('manual')
        expect(releasePayload.outcomes[0]?.matchedCount).toBe(1)

        await gotHeld
        expect(received.some((msg) => msg.includes('held-chunk-01'))).toBe(true)

        const evidenceRes = await rpc(6, 'tools/call', { name: 'collect_evidence', arguments: {} })
        const evidenceText = ((evidenceRes.result as { content: Array<{ text: string }> }).content[0]!).text
        expect(evidenceText).not.toContain(canaryOpsToken)
        const evidence = JSON.parse(evidenceText) as { hardErrors: unknown[]; wsGenerations: Record<string, number>; exercisedTools: string[] }
        expect(evidence.hardErrors).toEqual([])
        expect(evidence.wsGenerations['/ws']).toBe(1)
        expect(evidence.exercisedTools).toEqual(expect.arrayContaining(['fuzz_target_info', 'ws_hold', 'ws_release']))
        expect(evidence.exercisedTools).not.toContain('collect_evidence')

        const diskEvidence = await readFile(evidenceOut, 'utf8')
        expect(diskEvidence).not.toContain(canaryOpsToken)
      } finally {
        ws?.terminate()
        clientIn.end()
        await servePromise
        lines.close()
        await bridge.close()
        await upstream.close()
      }
    })
  })

  it('hardens /__fuzz/bootstrap, syncs desktopEnabled into lastPreflight, enforces UI-initiated oauth_complete, and isolates ambient_event from gateway business APIs', async () => {
    await withTempDir(async (dir) => {
      const distDir = join(dir, 'dist')
      await createMinimalDist(distDir)
      const upstream = await startLocalWsUpstream({
        desktopEnabled: true,
        initiatedMockToolkits: ['slack', 'gmail'],
      })
      const ownerBundle = encodePairingBundle({ v: 1, url: upstream.url, code: 'pair_code_canary_001', label: 'Audit Owner' })
      const bridge = await createHachimiFuzzBridge({
        mode: 'external',
        targetUrl: upstream.url,
        distDir,
        ownerPairingBundle: ownerBundle,
        composioControlUrl: upstream.url,
        composioControlToken: 'canary_composio_ctrl_token_1234',
      })

      try {
        // P1-3: foreign Origin and cross-site Fetch Metadata rejected with 403
        const foreignOrigin = await fetch(`${bridge.proxyUrl}/__fuzz/bootstrap`, {
          headers: { Origin: 'https://evil.example' },
        })
        expect(foreignOrigin.status).toBe(403)

        const crossSite = await fetch(`${bridge.proxyUrl}/__fuzz/bootstrap`, {
          headers: { 'Sec-Fetch-Site': 'cross-site' },
        })
        expect(crossSite.status).toBe(403)

        // Before bootstrap (401 on /api/capabilities), desktopEnabled MUST be null (unknown), not false
        const preInfo = await bridge.callTool('fuzz_target_info', {})
        expect(preInfo.isError).toBeFalsy()
        expect(preInfo.result.desktopEnabled).toBeNull()

        // First bootstrap succeeds (single-use) and includes favicon link to avoid /favicon.ico 404
        const firstGet = await fetch(`${bridge.proxyUrl}/__fuzz/bootstrap`)
        expect(firstGet.status).toBe(200)
        const bootstrapHtml = await firstGet.text()
        expect(bootstrapHtml).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml">')

        const firstRedeem = await fetch(`${bridge.proxyUrl}/__fuzz/bootstrap-redeem`, {
          method: 'POST',
          headers: { Origin: bridge.proxyUrl },
        })
        expect(firstRedeem.status).toBe(200)
        const profile = (await firstRedeem.json()) as { deviceId: string; role: string }
        expect(profile.deviceId).toBe('dev_owner_001')
        expect(profile.role).toBe('owner')

        // Second GET and POST return 410 Gone
        const secondGet = await fetch(`${bridge.proxyUrl}/__fuzz/bootstrap`)
        expect(secondGet.status).toBe(410)
        const secondRedeem = await fetch(`${bridge.proxyUrl}/__fuzz/bootstrap-redeem`, {
          method: 'POST',
          headers: { Origin: bridge.proxyUrl },
        })
        expect(secondRedeem.status).toBe(410)

        // ws_status refreshes desktopEnabled AND updates lastPreflight.desktopEnabled without needing fuzz_target_info again
        const statusAfter = await bridge.callTool('ws_status', {})
        expect(statusAfter.result.desktopEnabled).toBe(true)
        const evidenceAfter = await bridge.collectEvidence()
        expect(evidenceAfter.desktopEnabled).toBe(true)
        expect(evidenceAfter.preflight?.desktopEnabled).toBe(true)

        // oauth_complete filters by toolkit (only slack completed, gmail remains INITIATED)
        const slackOauth = await bridge.callTool('composio_event', { action: 'oauth_complete', toolkit: 'slack' })
        expect(slackOauth.isError).toBeUndefined()
        expect(slackOauth.result.completedCount).toBe(1)
        expect(upstream.mockAccounts.find((a) => a.toolkit.slug === 'slack')?.status).toBe('ACTIVE')
        expect(upstream.mockAccounts.find((a) => a.toolkit.slug === 'gmail')?.status).toBe('INITIATED')

        // Calling oauth_complete for a toolkit with NO UI-initiated pending OAuth fails cleanly (never creates accounts behind UI's back)
        const noPending = await bridge.callTool('composio_event', { action: 'oauth_complete', toolkit: 'github' })
        expect(noPending.isError).toBe(true)
        expect(String(noPending.result.error)).toContain('no_pending_oauth_from_ui')
        expect(upstream.createdAccounts).toEqual([])

        // ambient_event injects directly into /__mock/world/* without touching Hachimi gateway business APIs
        const ambientRes = await bridge.callTool('composio_event', { action: 'ambient_event', toolkit: 'slack', subject: 'Ping' })
        expect(ambientRes.isError).toBeUndefined()
        expect(ambientRes.result).toEqual({ ok: true, action: 'ambient_event', injected: true, toolkit: 'slack' })
        expect(upstream.mockControlHits).toContain('POST /__mock/world/slack-message')
        expect(upstream.gatewayBusinessHits).toEqual([])
      } finally {
        await bridge.close()
        await upstream.close()
      }
    })
  })

  it('injects HUD-free probe script without mutating disk, enforces probe token auth/redaction, and merges browser hardErrors & coverageNudge', async () => {
    await withTempDir(async (dir) => {
      const distDir = join(dir, 'dist')
      await createMinimalDist(distDir)
      const indexBefore = await readFile(join(distDir, 'index.html'), 'utf8')
      const upstream = await startLocalWsUpstream()
      const bridge = await createHachimiFuzzBridge({
        mode: 'external',
        targetUrl: upstream.url,
        distDir,
      })

      try {
        const htmlRes = await fetch(`${bridge.proxyUrl}/`)
        expect(htmlRes.status).toBe(200)
        expect(htmlRes.headers.get('cache-control')).toBe('no-store')
        const htmlBody = await htmlRes.text()
        const match = /\/__fuzz\/probe\.js\?t=([A-Za-z0-9_-]+)/u.exec(htmlBody)
        expect(match?.[1]).toBeTruthy()
        const probeToken = match![1]!

        // Disk index.html MUST remain untouched
        expect(await readFile(join(distDir, 'index.html'), 'utf8')).toBe(indexBefore)

        // Probe script rejects wrong/missing token and serves valid token
        expect((await fetch(`${bridge.proxyUrl}/__fuzz/probe.js`)).status).toBe(403)
        expect((await fetch(`${bridge.proxyUrl}/__fuzz/probe.js?t=wrong-token`)).status).toBe(403)
        const scriptRes = await fetch(`${bridge.proxyUrl}/__fuzz/probe.js?t=${probeToken}`)
        expect(scriptRes.status).toBe(200)
        const scriptText = await scriptRes.text()
        expect(scriptText).toContain('__uiFuzzProbeInstalled')

        // Events endpoint rejects bad token, oversized (>64KB) payload, and cross-site Origin
        expect((await fetch(`${bridge.proxyUrl}/__fuzz/events?t=wrong`, { method: 'POST', body: '{}' })).status).toBe(403)
        expect((await fetch(`${bridge.proxyUrl}/__fuzz/events?t=${probeToken}`, {
          method: 'POST',
          headers: { Origin: 'https://evil.example' },
          body: '{"events":[]}',
        })).status).toBe(403)
        expect((await fetch(`${bridge.proxyUrl}/__fuzz/events?t=${probeToken}`, {
          method: 'POST',
          headers: { Origin: bridge.proxyUrl },
          body: 'x'.repeat(70 * 1024),
        })).status).toBe(413)

        // Ingest probe_ready, actions (mobile only -> triggers desktop nudge), and pageerror/console_error with secret redaction
        const evRes = await fetch(`${bridge.proxyUrl}/__fuzz/events?t=${probeToken}`, {
          method: 'POST',
          headers: { Origin: bridge.proxyUrl, 'content-type': 'application/json' },
          body: JSON.stringify({
            events: [
              { kind: 'probe_ready', ts: 1000, url: '/', viewport: { width: 390, height: 844 }, dialogs: 0 },
              { kind: 'action', action: 'click', ts: 1001, url: '/settings', viewport: { width: 390, height: 844 }, dialogs: 1, target: { tag: 'button', text: 'General', value: 'Bearer secret_probe_tok_99999' } },
              { kind: 'pageerror', ts: 1002, url: '/', message: 'Boom with hachimi-pair-v1:secret_pair_12345', source: 'app.js', line: 12 },
              { kind: 'console_error', ts: 1003, url: '/', message: 'Console failure' },
            ],
          }),
        })
        expect(evRes.status).toBe(204)

        const wsStatus = await bridge.callTool('ws_status', {})
        expect(wsStatus.result.probeReady).toBe(true)
        expect(wsStatus.result.browserActionCount).toBe(1)
        expect(wsStatus.result.visitedViewports).toEqual(['mobile'])
        expect(String(wsStatus.result.coverageNudge)).toContain('Desktop viewport (1280x800) not yet visited')

        const evidence = await bridge.collectEvidence()
        expect(evidence.probeReady).toBe(true)
        expect(evidence.browserActionCount).toBe(1)
        expect(evidence.visitedViewports).toEqual(['mobile'])
        expect(evidence.hardErrors).toHaveLength(2)
        const serialized = JSON.stringify(evidence)
        expect(serialized).not.toContain('secret_pair_12345')
        expect(serialized).not.toContain(probeToken)
      } finally {
        await bridge.close()
        await upstream.close()
      }
    })
  })
})

describe('fuzz-agent-runner single-pass orchestration & deterministic code gate', () => {
  it('enforces lockdown + exclude-tools flags, runs single-pass Pi, keeps public outputDir clean, blocks hardErrors, and scrubs canary secrets', async () => {
    await withTempDir(async (dir) => {
      const outputDir = join(dir, 'out')
      const logFile = join(dir, 'pi-invocations.jsonl')
      const stubPiPath = join(dir, 'stub-pi.mjs')
      const canaryApiKey = ['canary', 'fuzz', 'api', 'key', 'a1b2c3d4e5f6'].join('_')

      const stubScript = `#!/usr/bin/env node
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const agentDirIdx = argv.indexOf('--agent-dir');
const agentDir = agentDirIdx >= 0 ? argv[agentDirIdx + 1] : '';
let mcpHadApiKey = false;
if (agentDir) {
  const mcpText = await readFile(join(agentDir, 'mcp.json'), 'utf8');
  mcpHadApiKey = mcpText.includes(${JSON.stringify(canaryApiKey)});
  const mcp = JSON.parse(mcpText);
  const evidenceArg = mcp.mcpServers['hachimi-fuzz'].args.find((a) => a.startsWith('--evidence-out='));
  const runIdArg = mcp.mcpServers['hachimi-fuzz'].args.find((a) => a.startsWith('--run-id='));
  const runId = runIdArg ? runIdArg.slice('--run-id='.length) : '';
  if (evidenceArg) {
    const outPath = evidenceArg.slice('--evidence-out='.length);
    await writeFile(outPath, JSON.stringify({
      version: 1,
      createdAt: new Date().toISOString(),
      seed: 0,
      actions: [],
      events: [],
      hardErrors: [{ atMs: Date.now(), source: 'http', status: 500, path: '/api/test', message: 'Upstream HTTP 500' }],
      holdOutcomes: [],
      wsGenerations: { '/ws': 1 },
      meta: {
        runId,
        mode: 'fake-agy',
        streamSummary: { totalFrames: 3, heldFrames: 1, droppedFrames: 0, framesByType: {} },
        exercisedTools: ['fuzz_target_info', 'ws_hold', 'ws_release'],
        probeReady: true,
        telemetryHealthy: true,
        effectiveRaceCount: 1,
        browserActionCount: 8,
        visitedViewports: ['desktop', 'mobile'],
        preflight: { ok: true, blockingReasons: [], gatewayHealthy: true, desktopEnabled: true, composioMockHealthy: null },
        timeline: [{ atMs: 1000, source: 'browser', viewport: '1280x800', action: 'click', detail: '/ button "Send"' }],
      }
    }, null, 2));
  }
}
await appendFile(${JSON.stringify(logFile)}, JSON.stringify({
  argv,
  cwd: process.cwd(),
  hasApiKey: process.env.FUZZ_LLM_API_KEY === ${JSON.stringify(canaryApiKey)},
  mcpHadApiKey,
}) + '\\n');

process.stdout.write('Online explorer finished cleanly. Leaked canary: ' + process.env.FUZZ_LLM_API_KEY + '\\n');
`
      await writeFile(stubPiPath, stubScript, 'utf8')
      await chmod(stubPiPath, 0o700)

      const runResult = await runLiveFuzzAgent({
        piBin: stubPiPath,
        targetEnv: 'fake-agy',
        outputDir,
        model: 'glm-5.3-flash',
        baseUrl: 'https://llm.example.test/v1',
        apiKey: canaryApiKey,
      })

      const invocations = (await readFile(logFile, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { argv: string[]; hasApiKey: boolean; mcpHadApiKey: boolean })

      expect(invocations).toHaveLength(1)
      expect(invocations[0]?.hasApiKey).toBe(true)
      expect(invocations[0]?.mcpHadApiKey).toBe(false)

      // P0-2: verify Pi CLI --exclude-tools lockdown alongside mcp.json toolExposure
      expect(invocations[0]?.argv).toEqual(expect.arrayContaining([
        '--no-builtin-tools', '--no-extensions', '-e', 'builtin:mcp',
        '--exclude-tools', EXCLUDED_PLAYWRIGHT_TOOLS,
        '--no-session', '--no-approve', '--model', 'hachimi-glm/glm-5.3-flash',
      ]))

      // P1-4: public outputDir contains ONLY finalized report.md and summary.json
      const outputEntries = (await readdir(outputDir)).sort()
      expect(outputEntries).toEqual(['report.md', 'summary.json'])

      expect(runResult.verdict.verdict).toBe('FAIL')
      expect(runResult.verdict.hardErrorCount).toBe(1)
      expect(runResult.verdict.shouldFailCi).toBe(true)

      const reportText = await readFile(runResult.reportPath, 'utf8')
      const summaryText = await readFile(runResult.summaryPath, 'utf8')
      expect(reportText).not.toContain(canaryApiKey)
      expect(summaryText).not.toContain(canaryApiKey)
      expect(reportText).toContain('[REDACTED]')
      expect(reportText).toContain('## Deterministic Gate Summary')
      expect(reportText).toContain('<details><summary>Action Timeline (1 steps)</summary>')
    })
  })

  it('skips spawning Pi with verdict=BLOCKED on external preflight failure', async () => {
    await withTempDir(async (dir) => {
      const outputDir = join(dir, 'blocked-out')
      const logFile = join(dir, 'should-not-spawn.jsonl')
      const stubPiPath = join(dir, 'stub-pi-blocked.mjs')
      await writeFile(stubPiPath, `#!/usr/bin/env node\nimport { appendFile } from 'node:fs/promises';\nawait appendFile(${JSON.stringify(logFile)}, 'spawned\\n');\n`, 'utf8')
      await chmod(stubPiPath, 0o700)

      // Bind and close an ephemeral server so targetUrl points to a dead loopback port
      const deadUpstream = await startLocalWsUpstream()
      const deadUrl = deadUpstream.url
      await deadUpstream.close()

      const res = await runLiveFuzzAgent({
        piBin: stubPiPath,
        targetEnv: 'external',
        targetUrl: deadUrl,
        outputDir,
        model: 'glm-5.3-flash',
        baseUrl: 'https://llm.example.test/v1',
        apiKey: 'canary_blocked_key_1234',
      })

      expect(res.verdict.verdict).toBe('BLOCKED')
      expect(res.verdict.shouldFailCi).toBe(true)
      expect(res.verdict.reasons).toContain('preflight_blocked:gateway_health_failed')
      await expect(readFile(logFile, 'utf8')).rejects.toThrow()
      expect(await readFile(res.reportPath, 'utf8')).toContain('`BLOCKED`')
    })
  })

  it('enforces deterministic verdict rules: BLOCKED, FAIL, INCOMPLETE (fuzz_target_info-only or low browserActionCount), and PASS', async () => {
    const baseEvidence = {
      runId: 'run-test-01',
      hardErrors: [],
      wsGenerations: { '/ws': 1 },
      recentHoldOutcomes: [],
      streamSummary: { totalFrames: 2, heldFrames: 0, droppedFrames: 0, framesByType: {} },
      exercisedTools: ['fuzz_target_info', 'ws_hold', 'ws_release'],
      desktopEnabled: true,
      probeReady: true,
      telemetryHealthy: true,
      rejectedRequests: 0,
      droppedEvents: 0,
      failedBatches: 0,
      effectiveRaceCount: 1,
      browserActionCount: 5,
      visitedViewports: ['desktop' as const, 'mobile' as const],
      coverageNudge: '',
      preflight: null,
      timeline: [],
    }

    const blocked = evaluateDeterministicVerdict({
      agentExitCode: null,
      preflight: { ok: false, blockingReasons: ['gateway_health_failed'] },
      evidence: null,
    })
    expect(blocked.verdict).toBe('BLOCKED')
    expect(blocked.shouldFailCi).toBe(true)
    expect(blocked.reasons).toEqual(['preflight_blocked:gateway_health_failed'])

    const missingEvidence = evaluateDeterministicVerdict({
      agentExitCode: 0,
      preflight: { ok: true, blockingReasons: [] },
      evidence: null,
    })
    expect(missingEvidence.verdict).toBe('FAIL')
    expect(missingEvidence.shouldFailCi).toBe(true)
    expect(missingEvidence.reasons).toContain('missing_or_unreadable_evidence')

    const nonZeroExit = evaluateDeterministicVerdict({
      agentExitCode: 2,
      preflight: { ok: true, blockingReasons: [] },
      evidence: baseEvidence,
    })
    expect(nonZeroExit.verdict).toBe('FAIL')
    expect(nonZeroExit.reasons).toContain('agent_exit_2')

    const infoOnly = evaluateDeterministicVerdict({
      agentExitCode: 0,
      preflight: { ok: true, blockingReasons: [] },
      evidence: { ...baseEvidence, exercisedTools: ['fuzz_target_info'] },
    })
    expect(infoOnly.verdict).toBe('INCOMPLETE')
    expect(infoOnly.shouldFailCi).toBe(true)
    expect(infoOnly.reasons).toContain('no_substantive_mcp_tools_exercised')

    const lowActions = evaluateDeterministicVerdict({
      agentExitCode: 0,
      preflight: { ok: true, blockingReasons: [] },
      evidence: { ...baseEvidence, browserActionCount: 2 },
      minBrowserActions: 5,
    })
    expect(lowActions.verdict).toBe('INCOMPLETE')
    expect(lowActions.shouldFailCi).toBe(true)
    expect(lowActions.reasons).toContain('insufficient_browser_actions:2/5')

    const hardErr = evaluateDeterministicVerdict({
      agentExitCode: 0,
      preflight: { ok: true, blockingReasons: [] },
      evidence: { ...baseEvidence, hardErrors: [{ atMs: 1, source: 'pageerror', kind: 'pageerror', message: 'boom' }] },
    })
    expect(hardErr.verdict).toBe('FAIL')
    expect(hardErr.reasons).toContain('deterministic_hard_errors:1')

    const clean = evaluateDeterministicVerdict({
      agentExitCode: 0,
      preflight: { ok: true, blockingReasons: [] },
      evidence: baseEvidence,
      minBrowserActions: 5,
    })
    expect(clean.verdict).toBe('PASS')
    expect(clean.shouldFailCi).toBe(false)
    expect(clean.reasons).toEqual([])

    const scrubbed = sanitizeReportText('Bearer secret_tok_abc123456 and custom_canary_999', ['custom_canary_999'])
    expect(scrubbed).not.toContain('secret_tok_abc123456')
    expect(scrubbed).not.toContain('custom_canary_999')

    await withTempDir(async (dir) => {
      const tracePath = join(dir, 'trace.json')
      await writeTraceArtifact(tracePath, {
        version: 1,
        createdAt: new Date().toISOString(),
        seed: 0,
        actions: [],
        events: [],
        hardErrors: [],
        holdOutcomes: [],
        wsGenerations: {},
      })
      expect(await readFile(tracePath, 'utf8')).toContain('"version": 1')
    })
  })

  it('excludes unknown tools and collect_evidence from exercisedTools, serves uppercase .JS as JS, and catches sync onCustomHttp throws', async () => {
    await withTempDir(async (dir) => {
      const distDir = join(dir, 'dist')
      await createMinimalDist(distDir)
      await writeFile(join(distDir, 'assets', 'UPPER.JS'), 'export const upper = true;\n')
      const upstream = await startLocalWsUpstream()
      const bridge = await createHachimiFuzzBridge({
        mode: 'external',
        targetUrl: upstream.url,
        distDir,
      })
      try {
        const upperRes = await fetch(`${bridge.proxyUrl}/assets/UPPER.JS`)
        expect(upperRes.status).toBe(200)
        expect(upperRes.headers.get('content-type')).toContain('text/javascript')

        const unknown = await bridge.callTool('nonexistent_tool', {})
        expect(unknown.isError).toBe(true)
        const ev1 = await bridge.callTool('collect_evidence', {})
        expect(ev1.isError).toBeFalsy()
        expect((ev1.result as { exercisedTools: string[] }).exercisedTools).toEqual([])

        const okInfo = await bridge.callTool('fuzz_target_info', {})
        expect(okInfo.isError).toBeFalsy()
        const ev2 = await bridge.callTool('collect_evidence', {})
        expect((ev2.result as { exercisedTools: string[] }).exercisedTools).toEqual(['fuzz_target_info'])
      } finally {
        await bridge.close()
        await upstream.close()
      }

      const { startFuzzProxy } = await import('../src/fuzz-proxy.ts')
      const upstream2 = await startLocalWsUpstream()
      const syncThrowProxy = await startFuzzProxy({
        targetUrl: upstream2.url,
        onCustomHttp: () => {
          throw new Error('sync_custom_boom')
        },
      })
      try {
        const res = await fetch(`${syncThrowProxy.url}/__fuzz/boom`)
        expect(res.status).toBe(500)
      } finally {
        await syncThrowProxy.close()
        await upstream2.close()
      }
    })
  })
})
