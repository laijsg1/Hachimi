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

async function startLocalWsUpstream(options: { failComposioApps?: boolean } = {}) {
  const wss = new WebSocketServer({ noServer: true })
  const sockets: WebSocket[] = []
  const deletedDevicePaths: string[] = []
  const mockControlHits: string[] = []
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
  const server = createServer((req, res) => {
    const pathname = (req.url ?? '/').split('?', 1)[0] ?? '/'
    if (pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok' }))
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
    if (pathname === '/api/apps/composio' && options.failComposioApps) {
      res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'composio_unavailable' }))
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
          'composio_event', 'pair_secondary_device', 'revoke_secondary_device', 'collect_evidence',
        ]))

        const infoRes = await rpc(3, 'tools/call', { name: 'fuzz_target_info', arguments: {} })
        const infoText = ((infoRes.result as { content: Array<{ text: string }> }).content[0]!).text
        expect(infoText).not.toContain(canaryOpsToken)
        const info = JSON.parse(infoText) as { targetUrl: string; mode: string; mandatoryChecklist: string[] }
        expect(info.mode).toBe('external')
        expect(info.targetUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/u)
        expect(info.mandatoryChecklist.length).toBeGreaterThan(0)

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

  it('hardens /__fuzz/bootstrap (foreign Origin -> 403, cross-site -> 403, single-use -> 410), rejects unknown revoke deviceId, and wires external /__mock/* routes', async () => {
    await withTempDir(async (dir) => {
      const distDir = join(dir, 'dist')
      await createMinimalDist(distDir)
      const upstream = await startLocalWsUpstream({ failComposioApps: true })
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

        // First bootstrap succeeds (single-use)
        const firstGet = await fetch(`${bridge.proxyUrl}/__fuzz/bootstrap`)
        expect(firstGet.status).toBe(200)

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

        // P2-9: revoking an unknown deviceId (e.g. owner device) is rejected without calling gateway DELETE
        const badRevoke = await bridge.callTool('revoke_secondary_device', { deviceId: 'dev_owner_001' })
        expect(badRevoke.isError).toBe(true)
        expect(badRevoke.result.error).toBe('unknown_secondary_device_id')
        expect(upstream.deletedDevicePaths).toEqual([])

        // P1-8: external ambient_event uses /__mock/world/email and approval_write propagates gateway 500 error
        const ambientRes = await bridge.callTool('composio_event', { action: 'ambient_event', toolkit: 'gmail', subject: 'Ping' })
        expect(ambientRes.isError).toBeUndefined()
        expect(upstream.mockControlHits).toContain('POST /__mock/world/email')

        const failedWrite = await bridge.callTool('composio_event', { action: 'approval_write', toolkit: 'github' })
        expect(failedWrite.isError).toBe(true)
        expect(failedWrite.result.ok).toBe(false)
      } finally {
        await bridge.close()
        await upstream.close()
      }
    })
  })
})

describe('fuzz-agent-runner two-pass orchestration & fail-closed verdict', () => {
  it('enforces lockdown + exclude-tools flags, keeps public outputDir clean, blocks hardError downgrade, and scrubs canary secrets', async () => {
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
const isPass1 = argv.includes('--no-builtin-tools');
let mcpHadApiKey = false;
if (isPass1 && agentDir) {
  const mcpText = await readFile(join(agentDir, 'mcp.json'), 'utf8');
  mcpHadApiKey = mcpText.includes(${JSON.stringify(canaryApiKey)});
  const mcp = JSON.parse(mcpText);
  const evidenceArg = mcp.mcpServers['hachimi-fuzz'].args.find((a) => a.startsWith('--evidence-out='));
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
      meta: { streamSummary: { totalFrames: 3, heldFrames: 1, droppedFrames: 0, framesByType: {} }, exercisedTools: ['fuzz_target_info', 'ws_hold'] }
    }, null, 2));
  }
}
await appendFile(${JSON.stringify(logFile)}, JSON.stringify({
  phase: isPass1 ? 'pass1' : 'pass2',
  argv,
  cwd: process.cwd(),
  hasApiKey: process.env.FUZZ_LLM_API_KEY === ${JSON.stringify(canaryApiKey)},
  mcpHadApiKey,
}) + '\\n');

if (isPass1) {
  process.stdout.write('Pass 1 explored UI cleanly. Leaked canary: ' + process.env.FUZZ_LLM_API_KEY + '\\n');
} else {
  process.stdout.write('VERDICT: PASS\\nHIGHEST_SEVERITY: NONE\\nEverything looks fine! Canary: ' + process.env.FUZZ_LLM_API_KEY + '\\n');
}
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
        .map((line) => JSON.parse(line) as { phase: string; argv: string[]; hasApiKey: boolean; mcpHadApiKey: boolean })

      expect(invocations).toHaveLength(2)
      expect(invocations[0]?.phase).toBe('pass1')
      expect(invocations[1]?.phase).toBe('pass2')
      expect(invocations[0]?.hasApiKey).toBe(true)
      expect(invocations[0]?.mcpHadApiKey).toBe(false)

      // P0-2: verify Pi CLI --exclude-tools lockdown alongside mcp.json toolExposure
      expect(invocations[0]?.argv).toEqual(expect.arrayContaining([
        '--no-builtin-tools', '--no-extensions', '-e', 'builtin:mcp',
        '--exclude-tools', EXCLUDED_PLAYWRIGHT_TOOLS,
        '--no-session', '--no-approve', '--model', 'hachimi-glm/glm-5.3-flash',
      ]))
      expect(invocations[1]?.argv).toEqual(expect.arrayContaining([
        '--no-tools', '--no-mcp', '--no-extensions', '--no-skills',
        '--no-prompt-templates', '--no-context-files', '--no-approve', '--no-session',
      ]))

      // P1-4: public outputDir contains ONLY finalized report.md and summary.json (no intermediate pass1/evidence files)
      const outputEntries = (await readdir(outputDir)).sort()
      expect(outputEntries).toEqual(['report.md', 'summary.json'])

      // Deterministic hardErrors > 0 MUST NOT be downgraded to PASS!
      expect(runResult.verdict.verdict).toBe('FAIL')
      expect(runResult.verdict.hardErrorCount).toBe(1)
      expect(runResult.verdict.deterministicOverride).toBe(true)
      expect(runResult.verdict.shouldFailCi).toBe(true)

      const reportText = await readFile(runResult.reportPath, 'utf8')
      const summaryText = await readFile(runResult.summaryPath, 'utf8')
      expect(reportText).not.toContain(canaryApiKey)
      expect(summaryText).not.toContain(canaryApiKey)
      expect(reportText).toContain('[REDACTED]')
    })
  })

  it('fails closed on missing evidence, zero exercised tools, empty judge output, and missing pass1-state.json in --judge-only', async () => {
    const missingEvidence = evaluateDeterministicVerdict({
      pass1ExitCode: 0,
      pass2ExitCode: 0,
      pass2Output: 'VERDICT: PASS\nHIGHEST_SEVERITY: NONE\n',
      evidence: null,
    })
    expect(missingEvidence.verdict).toBe('FAIL')
    expect(missingEvidence.shouldFailCi).toBe(true)
    expect(missingEvidence.reasons).toContain('missing_or_unreadable_evidence')

    const noTools = evaluateDeterministicVerdict({
      pass1ExitCode: 0,
      pass2ExitCode: 0,
      pass2Output: 'VERDICT: PASS\nHIGHEST_SEVERITY: NONE\n',
      evidence: { hardErrors: [], wsGenerations: {}, recentHoldOutcomes: [], streamSummary: { totalFrames: 0, heldFrames: 0, droppedFrames: 0, framesByType: {} }, exercisedTools: [] },
    })
    expect(noTools.verdict).toBe('INCOMPLETE')
    expect(noTools.shouldFailCi).toBe(true)
    expect(noTools.reasons).toContain('no_mcp_tools_exercised')

    const emptyJudge = evaluateDeterministicVerdict({
      pass1ExitCode: 0,
      pass2ExitCode: 0,
      pass2Output: 'No structured verdict header here.',
      evidence: { hardErrors: [], wsGenerations: { '/ws': 1 }, recentHoldOutcomes: [], streamSummary: { totalFrames: 2, heldFrames: 0, droppedFrames: 0, framesByType: {} }, exercisedTools: ['fuzz_target_info'] },
    })
    expect(emptyJudge.verdict).toBe('FAIL')
    expect(emptyJudge.shouldFailCi).toBe(true)
    expect(emptyJudge.reasons).toContain('invalid_judge_output')

    const ambiguousTemplateJudge = evaluateDeterministicVerdict({
      pass1ExitCode: 0,
      pass2ExitCode: 0,
      pass2Output: 'VERDICT: PASS | WARN | FAIL\nHIGHEST_SEVERITY: NONE | P0 | P1 | P2\nTemplate echoed.',
      evidence: { hardErrors: [], wsGenerations: { '/ws': 1 }, recentHoldOutcomes: [], streamSummary: { totalFrames: 2, heldFrames: 0, droppedFrames: 0, framesByType: {} }, exercisedTools: ['fuzz_target_info'] },
    })
    expect(ambiguousTemplateJudge.verdict).toBe('FAIL')
    expect(ambiguousTemplateJudge.shouldFailCi).toBe(true)
    expect(ambiguousTemplateJudge.reasons).toContain('invalid_judge_output')

    const clean = evaluateDeterministicVerdict({
      pass1ExitCode: 0,
      pass2ExitCode: 0,
      pass2Output: 'VERDICT: PASS\nHIGHEST_SEVERITY: NONE\nAll clear.',
      evidence: { hardErrors: [], wsGenerations: { '/ws': 1 }, recentHoldOutcomes: [], streamSummary: { totalFrames: 2, heldFrames: 0, droppedFrames: 0, framesByType: {} }, exercisedTools: ['fuzz_target_info'] },
      failOnSeverity: 'P1',
    })
    expect(clean.verdict).toBe('PASS')
    expect(clean.shouldFailCi).toBe(false)

    const scrubbed = sanitizeReportText('Bearer secret_tok_abc123456 and custom_canary_999', ['custom_canary_999'])
    expect(scrubbed).not.toContain('secret_tok_abc123456')
    expect(scrubbed).not.toContain('custom_canary_999')

    await withTempDir(async (dir) => {
      await expect(runLiveFuzzAgent({
        piBin: 'pi',
        targetEnv: 'external',
        outputDir: join(dir, 'out'),
        model: 'glm-5.3-flash',
        baseUrl: 'https://llm.example.test/v1',
        apiKey: 'canary_pass1_only_key',
        pass1Only: true,
      })).rejects.toThrow(/--pass1-only requires --work-dir/u)

      await expect(runLiveFuzzAgent({
        piBin: 'pi',
        targetEnv: 'external',
        outputDir: join(dir, 'out'),
        workDir: join(dir, 'missing-work'),
        model: 'glm-5.3-flash',
        baseUrl: 'https://llm.example.test/v1',
        apiKey: 'canary_judge_only_key',
        judgeOnly: true,
      })).rejects.toThrow(/Missing or unreadable pass1-state\.json/u)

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
