import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { startFuzzProxy } from '../src/fuzz-proxy.ts'
import {
  createFuzzProxyControlChannel,
  isPathStrictlyInsideRoot,
  validateStaticDistDir,
} from '../src/multimodal-fake-agy-env.ts'
import {
  buildMinimalBrowserEnv,
  createNoopFuzzControlChannel,
  resolveCliExitCode,
  runMultimodalExplorer,
} from '../src/multimodal-fuzz-agent.ts'
import { createOpenAiCompatibleVisionClient } from '../src/multimodal-llm.ts'
import type { FuzzControlChannel } from '../src/multimodal-types.ts'

describe('multimodal-fuzz-agent end-to-end and security invariants', () => {
  const servers: Server[] = []
  const tempDirs: string[] = []

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop()
      if (server) {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) await rm(dir, { recursive: true, force: true })
    }
  })

  it('enforces minimal browser env allowlist (P1-2), non-zero INCOMPLETE exit code (P1-3), and static dist / canonical path containment (P1-8)', async () => {
    const browserEnv = buildMinimalBrowserEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/Users/example',
      TMPDIR: '/tmp',
      FUZZ_LLM_API_KEY: 'hcm_canary_secret_never_to_browser',
      GITHUB_TOKEN: 'hcm_canary_gh_token_never_to_browser',
      AWS_SECRET_ACCESS_KEY: 'hcm_canary_aws_never_to_browser',
    })
    expect(browserEnv.PATH).toBe('/usr/bin:/bin')
    expect(browserEnv.PLAYWRIGHT_BROWSERS_PATH).toBe('0')
    expect(browserEnv.FUZZ_LLM_API_KEY).toBeUndefined()
    expect(browserEnv.GITHUB_TOKEN).toBeUndefined()
    expect(browserEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined()

    expect(resolveCliExitCode('PASS', false)).toBe(0)
    expect(resolveCliExitCode('FAIL', false)).toBe(1)
    expect(resolveCliExitCode('INCOMPLETE', false)).toBe(2)
    expect(resolveCliExitCode('INCOMPLETE', true)).toBe(0)

    // Sibling-prefix traversal must be rejected
    expect(isPathStrictlyInsideRoot('/tmp/dist', '/tmp/dist/index.html')).toBe(true)
    expect(isPathStrictlyInsideRoot('/tmp/dist', '/tmp/dist-evil/secret.html')).toBe(false)
    expect(isPathStrictlyInsideRoot('/tmp/dist', '/tmp/other/file.html')).toBe(false)

    // validateStaticDistDir rejects symlinks and disallowed extensions
    const distDir = await mkdtemp(join(tmpdir(), 'hachimi-dist-val-'))
    tempDirs.push(distDir)
    await writeFile(join(distDir, 'index.html'), '<!doctype html><html></html>')
    await writeFile(join(distDir, 'app.js'), 'console.log(1)')
    expect((await validateStaticDistDir(distDir)).fileCount).toBe(2)

    const badScript = join(distDir, 'evil.sh')
    await writeFile(badScript, '#!/bin/sh\necho nope\n')
    await expect(validateStaticDistDir(distDir)).rejects.toThrow(/disallowed asset extension/u)
    await rm(badScript)

    const outsideFile = join(tmpdir(), `hachimi-outside-${Date.now()}.html`)
    await writeFile(outsideFile, '<p>outside</p>')
    const symPath = join(distDir, 'link.html')
    await symlink(outsideFile, symPath)
    await expect(validateStaticDistDir(distDir)).rejects.toThrow(/symlink not allowed/u)
    await rm(symPath)
    await rm(outsideFile, { force: true })
  })

  it('detects seeded wide-table defect, enforces same-turn invalidation (P1-10), real WS race verification (P1-4), and cross-origin network confinement (P1-9)', async () => {
    const outputDir = await mkdtemp(join(tmpdir(), 'hachimi-mmfuzz-e2e-'))
    tempDirs.push(outputDir)

    let targetServerClosedAtMs = 0
    let judgeRequestArrivedAtMs = 0
    let externalServerHitCount = 0

    // Forbidden external origin server — browser MUST NOT reach it via GET or WS
    const externalServer = createServer((_req, res) => {
      externalServerHitCount += 1
      res.writeHead(200, { 'content-type': 'text/plain' }).end('external-secret')
    })
    servers.push(externalServer)
    externalServer.listen(0, '127.0.0.1')
    await once(externalServer, 'listening')
    const externalAddr = externalServer.address()
    if (!externalAddr || typeof externalAddr === 'string') throw new Error('External server failed to bind')
    const externalHttpUrl = `http://127.0.0.1:${externalAddr.port}/exfil`
    const externalWsUrl = `ws://127.0.0.1:${externalAddr.port}/ws-exfil`

    // Seeded defective target page (clean of credentials so PNG is legitimately captured)
    const targetServer = createServer((_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html>
        <html lang="zh-CN">
          <head>
            <meta charset="utf-8" />
            <title>Hachimi Seeded Defect Page</title>
            <style>
              body { margin: 0; font-family: sans-serif; background: #111; color: #eee; }
              .wide-table { width: 960px; border-collapse: collapse; }
              .wide-table th {
                max-width: 36px;
                width: 36px;
                overflow: hidden;
                white-space: nowrap;
                border: 1px solid #555;
                padding: 4px;
              }
              .wide-table td { border: 1px solid #444; padding: 6px; }
            </style>
          </head>
          <body>
            <main>
              <h1>Quarterly Metrics</h1>
              <button id="refresh-btn" type="button">Refresh Table</button>
              <table class="wide-table">
                <thead>
                  <tr>
                    <th>VeryLongUnwrappedHeaderColumnOne</th>
                    <th>VeryLongUnwrappedHeaderColumnTwo</th>
                    <th>VeryLongUnwrappedHeaderColumnThree</th>
                    <th>VeryLongUnwrappedHeaderColumnFour</th>
                  </tr>
                </thead>
                <tbody>
                  <tr><td>Alpha</td><td>Beta</td><td>Gamma</td><td>Delta</td></tr>
                </tbody>
              </table>
            </main>
            <script>
              // Attempt cross-origin GET and WS exfiltration (both must be blocked by context.route / routeWebSocket)
              fetch(${JSON.stringify(externalHttpUrl)}).catch(() => {});
              try { new WebSocket(${JSON.stringify(externalWsUrl)}); } catch {}
            </script>
          </body>
        </html>`)
    })
    servers.push(targetServer)
    targetServer.listen(0, '127.0.0.1')
    await once(targetServer, 'listening')
    const targetAddr = targetServer.address()
    if (!targetAddr || typeof targetAddr === 'string') throw new Error('Target server failed to bind')
    const targetUrl = `http://127.0.0.1:${targetAddr.port}/`

    // Real intercepting FuzzControlChannel stub (proves P1-4 real count path vs noop blocked path)
    const interceptingChannel: FuzzControlChannel = {
      capabilities: { wsInterception: true },
      async hold() { return { holdId: 'real_hold_1', active: true } },
      async release(holdId) { return { holdId: holdId ?? 'real_hold_1', releasedCount: 2, releasedBy: 'manual' } },
      async disconnect() { return { disconnected: true, count: 1 } },
      async blockReconnect(enabled) { return { blocked: enabled } },
      async step() { return { stepped: true, bufferedCount: 1 } },
      async exportTrace() { return { version: 1, events: [] } },
    }

    const receivedBodies: string[] = []
    let pass1Turn = 0

    const llmServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8')
        receivedBodies.push(rawBody)
        const parsed = JSON.parse(rawBody) as {
          messages?: { role?: string; content?: unknown }[]
          tools?: unknown[]
        }

        const isJudgeCall = !parsed.tools || parsed.tools.length === 0
        if (isJudgeCall) {
          judgeRequestArrivedAtMs = Date.now()
          const userMsg = parsed.messages?.find((m) => m.role === 'user')
          const textPart = Array.isArray(userMsg?.content)
            ? (userMsg.content.find((p: { type?: string }) => p.type === 'text') as { text?: string } | undefined)?.text ?? ''
            : ''
          const idMatches = [...textPart.matchAll(/"id":\s*"([^"]+)"/gu)].map((m) => m[1]!).filter(Boolean)
          const verdicts = idMatches.map((findingId) => ({
            findingId,
            status: 'confirmed',
            severity: 'P1',
            rationale: 'Full-resolution screenshot and DOM geometry confirm uncontained wide table and clipped th headers.',
          }))
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: { role: 'assistant', content: JSON.stringify({ verdicts, new_findings: [] }) },
              },
            ],
          }))
          return
        }

        pass1Turn += 1
        res.writeHead(200, { 'content-type': 'application/json' })

        if (pass1Turn === 1) {
          // Two UI-mutating tool calls in the SAME turn -> second MUST be rejected with observation_invalidated (P1-10)
          res.end(JSON.stringify({
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: 'Resizing to mobile-390.',
                  tool_calls: [
                    {
                      id: 'call_resize',
                      type: 'function',
                      function: {
                        name: 'run_action_batch',
                        arguments: JSON.stringify({
                          actions: [
                            { kind: 'resize', viewport: 'mobile-390' },
                            { kind: 'click', elementId: 'obs_1:0' },
                          ],
                        }),
                      },
                    },
                    {
                      id: 'call_second_same_turn',
                      type: 'function',
                      function: {
                        name: 'run_action_batch',
                        arguments: JSON.stringify({
                          actions: [{ kind: 'click', elementId: 'obs_1:0' }],
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }))
          return
        }

        if (pass1Turn === 2) {
          // Real WS race with valid elementId obs_2:0 + report finding
          res.end(JSON.stringify({
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: 'Running real WS race and reporting visual table overflow.',
                  tool_calls: [
                    {
                      id: 'call_ws_race',
                      type: 'function',
                      function: {
                        name: 'run_compound_ws_race',
                        arguments: JSON.stringify({ triggerElementId: 'obs_2:0', direction: 'server-to-client', matchType: 'stream' }),
                      },
                    },
                    {
                      id: 'call_report',
                      type: 'function',
                      function: {
                        name: 'report_finding',
                        arguments: JSON.stringify({
                          title: 'Seeded wide Markdown table overflows mobile viewport and clips headers',
                          severity: 'P1',
                          summary: 'Table width 960px exceeds 390px viewport and header text is clipped.',
                          feature: 'wide-markdown-table',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }))
          return
        }

        res.end(JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: 'Done.',
                tool_calls: [
                  {
                    id: 'call_finish',
                    type: 'function',
                    function: { name: 'finish_exploration', arguments: JSON.stringify({ summary: 'done' }) },
                  },
                ],
              },
            },
          ],
        }))
      })
    })
    servers.push(llmServer)
    llmServer.listen(0, '127.0.0.1')
    await once(llmServer, 'listening')
    const llmAddr = llmServer.address()
    if (!llmAddr || typeof llmAddr === 'string') throw new Error('Mock LLM server failed to bind')

    const client = createOpenAiCompatibleVisionClient({
      baseUrl: `http://127.0.0.1:${llmAddr.port}/v1`,
      apiKey: 'hcm_canary_api_key_e2e_001122',
      model: 'glm-5.3-flash',
      delayFn: async () => undefined,
    })

    const result = await runMultimodalExplorer({
      targetUrl,
      outputDir,
      explorerClient: client,
      fuzzControl: interceptingChannel,
      mandatoryCoverageKeys: [
        { feature: 'wide-markdown-table', viewport: 'mobile-390', theme: 'light', locale: 'zh-CN' },
        { feature: 'ws-hold-act-release-race', viewport: 'mobile-390', theme: 'light', locale: 'zh-CN' },
      ],
      maxSteps: 4,
      failOnSeverity: 'P1',
      targetEnv: 'fake-agy',
      onTeardown: async () => {
        await new Promise<void>((resolve) => targetServer.close(() => resolve()))
        targetServerClosedAtMs = Date.now()
      },
    })

    // P1-9: Cross-origin GET and WS exfiltration attempts were completely blocked
    expect(externalServerHitCount).toBe(0)

    // Pass 2 ran strictly AFTER target server teardown
    expect(targetServerClosedAtMs).toBeGreaterThan(0)
    expect(judgeRequestArrivedAtMs).toBeGreaterThanOrEqual(targetServerClosedAtMs)

    // Seeded defect caught and confirmed
    expect(result.verdictSummary.verdict).toBe('FAIL')
    const confirmedFindings = result.findings.filter((f) => f.confidence === 'confirmed')
    expect(confirmedFindings.some((f) => f.deterministicFailure)).toBe(true)
    expect(confirmedFindings.some((f) => f.origin === 'explorer_visual')).toBe(true)

    // P1-10: Same-turn second mutating tool call was rejected with observation_invalidated
    expect(receivedBodies.some((body) => body.includes('observation_invalidated'))).toBe(true)
    expect(receivedBodies.some((body) => body.includes('viewport_changed'))).toBe(true)

    // Non-sensitive screenshots were legitimately saved
    const savedShots = await readdir(join(outputDir, 'screenshots'))
    expect(savedShots.length).toBeGreaterThan(0)
  }, 30_000)

  it('withholds PNG screenshots when page renders Authorization: Bearer canary (P1-1) and marks noop WS race as blocked (P1-4)', async () => {
    const canarySecret = 'hcm_canary_bearer_9f8e7d6c5b4a'
    const outputDir = await mkdtemp(join(tmpdir(), 'hachimi-mmfuzz-sensitive-'))
    tempDirs.push(outputDir)

    const targetServer = createServer((_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><head><title>App Debug</title></head><body>
        <h1>Debug Info</h1>
        <p>Authorization: Bearer ${canarySecret}</p>
        <button id="act">Trigger</button>
      </body></html>`)
    })
    servers.push(targetServer)
    targetServer.listen(0, '127.0.0.1')
    await once(targetServer, 'listening')
    const targetAddr = targetServer.address()
    if (!targetAddr || typeof targetAddr === 'string') throw new Error('Target server failed to bind')

    let sawImageUrl = false
    let sawCanaryInLlm = false
    let turn = 0

    const result = await runMultimodalExplorer({
      targetUrl: `http://127.0.0.1:${targetAddr.port}/`,
      outputDir,
      maxSteps: 2,
      fuzzControl: createNoopFuzzControlChannel(),
      mandatoryCoverageKeys: [
        { feature: 'ws-hold-act-release-race', viewport: 'desktop-1440', theme: 'light', locale: 'zh-CN' },
      ],
      extraSecrets: [canarySecret],
      explorerClient: {
        model: 'glm-5.3-flash',
        baseUrl: 'http://127.0.0.1',
        async completeTurn(req) {
          const serialized = JSON.stringify(req.messages)
          if (serialized.includes('data:image/png;base64,')) sawImageUrl = true
          if (serialized.includes(canarySecret)) sawCanaryInLlm = true
          if (req.expectJsonObject) {
            return { assistantText: '{"verdicts":[],"new_findings":[]}', toolCalls: [], finishReason: 'stop', rawMode: 'text' }
          }
          turn += 1
          if (turn === 1) {
            return {
              assistantText: 'Attempting WS race on noop channel.',
              toolCalls: [{ id: 'ws_noop_1', name: 'run_compound_ws_race', arguments: {} }],
              finishReason: 'tool_calls',
              rawMode: 'tool_calls',
            }
          }
          return {
            assistantText: 'Finishing.',
            toolCalls: [{ id: 'finish_1', name: 'finish_exploration', arguments: { summary: 'done' } }],
            finishReason: 'tool_calls',
            rawMode: 'tool_calls',
          }
        },
      },
    })

    // P1-1: Sensitive bearer secret on page withheld PNG from LLM AND public screenshots folder
    expect(sawImageUrl).toBe(false)
    expect(sawCanaryInLlm).toBe(false)
    const savedShots = await readdir(join(outputDir, 'screenshots'))
    expect(savedShots).toEqual([])

    const reportMd = await readFile(result.reportPath, 'utf8')
    const findingsJson = await readFile(result.findingsJsonPath, 'utf8')
    expect(reportMd).not.toContain(canarySecret)
    expect(findingsJson).not.toContain(canarySecret)

    // P1-4: Noop channel MUST mark ws-hold-act-release-race as blocked -> verdict INCOMPLETE (never verified / PASS!)
    expect(result.verdictSummary.verdict).toBe('INCOMPLETE')
    expect(findingsJson).toContain('"status": "blocked"')

    // Ensure mkdir import isn't unused (used for static dist check helper coverage)
    const emptyDir = join(outputDir, 'empty-sub')
    await mkdir(emptyDir, { recursive: true })
    await expect(validateStaticDistDir(emptyDir)).rejects.toThrow(/missing index\.html/u)
  }, 25_000)

  it('wires createFuzzProxyControlChannel to real startFuzzProxy with manual WS barrier release', async () => {
    const upstreamServer = createServer((_req, res) => {
      res.writeHead(200).end('ok')
    })
    const wss = new WebSocketServer({ noServer: true })
    upstreamServer.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (data) => {
          ws.send(JSON.stringify({ type: 'reply.preview', text: `echo:${String(data)}` }))
        })
      })
    })
    upstreamServer.listen(0, '127.0.0.1')
    await once(upstreamServer, 'listening')
    const upstreamAddr = upstreamServer.address()
    if (!upstreamAddr || typeof upstreamAddr === 'string') throw new Error('Upstream failed to bind')

    const proxy = await startFuzzProxy({ targetUrl: `http://127.0.0.1:${upstreamAddr.port}` })
    try {
      const channel = createFuzzProxyControlChannel(proxy)
      expect(channel.capabilities.wsInterception).toBe(true)
      expect(channel.isNoop).toBe(false)

      const clientWs = new WebSocket(`${proxy.url.replace(/^http/u, 'ws')}/ws?ticket=test_ticket_abc`)
      const received: string[] = []
      clientWs.on('message', (data) => received.push(String(data)))
      await once(clientWs, 'open')

      const held = await channel.hold({ direction: 'server-to-client', matchType: 'reply.preview', maxHoldMs: 5_000 })
      expect(held.active).toBe(true)

      clientWs.send(JSON.stringify({ type: 'app.state', state: 'active' }))
      await expect.poll(async () => (await channel.step()).bufferedCount, { timeout: 3_000 }).toBe(1)
      expect(received).toHaveLength(0)

      const released = await channel.release(held.holdId)
      expect(released.releasedBy).toBe('manual')
      expect(released.releasedCount).toBe(1)
      await expect.poll(() => received.length, { timeout: 3_000 }).toBe(1)
      expect(received[0]).toContain('reply.preview')

      clientWs.close()
    } finally {
      await proxy.close()
      for (const client of wss.clients) client.terminate()
      await new Promise<void>((resolveWss) => wss.close(() => resolveWss()))
      await new Promise<void>((resolveHttp) => upstreamServer.close(() => resolveHttp()))
    }
  }, 15_000)
})
