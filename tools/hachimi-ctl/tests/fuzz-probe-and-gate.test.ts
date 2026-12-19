import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createHachimiFuzzBridge } from '../src/fuzz-agent-mcp.ts'
import { evaluateDeterministicVerdict, runLiveFuzzAgent } from '../src/fuzz-agent-runner.ts'
import { createBrowserProbeCollector, FUZZ_PROBE_SCRIPT, injectProbeIntoHtml } from '../src/fuzz-browser-probe.ts'
import { redactSensitiveText, redactUrlQuery } from '../src/fuzz-trace.ts'

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-fuzz-probe-gate-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function createMinimalDist(dir: string) {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'index.html'), '<!doctype html><html lang="zh"><head><meta charset="utf-8"></head><body>ok</body></html>', 'utf8')
}

async function startMockGateway(options: { htmlHealth?: boolean } = {}) {
  const server = createServer(async (req, res) => {
    const pathname = (req.url ?? '/').split('?', 1)[0] ?? '/'
    for await (const _chunk of req) { /* drain */ }
    if (pathname === '/health') {
      if (options.htmlHealth) {
        res.writeHead(200, { 'content-type': 'text/html' }).end('<html><body>Bad Gateway</body></html>')
      } else {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok' }))
      }
      return
    }
    if (pathname === '/api/capabilities') {
      res.writeHead(req.headers.authorization ? 200 : 401, { 'content-type': 'application/json' }).end(JSON.stringify({ desktopEnabled: false }))
      return
    }
    res.writeHead(404).end('not found')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Mock gateway failed to bind')
  return {
    url: `http://127.0.0.1:${addr.port}`,
    async close() {
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    },
  }
}

describe('fuzz-browser-probe & fragment redaction hardening', () => {
  it('injects right after <head ...>, includes isTrusted guard, ignores Tab/resize in browserActionCount, and captures 120 CJK errors cleanly', () => {
    expect(FUZZ_PROBE_SCRIPT).toContain('e.isTrusted === false')
    const html = '<!doctype html><html><head class="dark"><meta charset="utf-8"></head><body></body></html>'
    const injected = injectProbeIntoHtml(html, 'tok_abc')
    expect(injected).toContain('<head class="dark"><script src="/__fuzz/probe.js?t=tok_abc"></script><meta')
    expect(injectProbeIntoHtml(injected, 'tok_abc')).toBe(injected)

    // URL fragment secret redaction in fuzz-trace.ts
    expect(redactSensitiveText('Failed at https://127.0.0.1:8787/#access_token=frag_canary_999&id_token=id_canary_888'))
      .toBe('Failed at https://127.0.0.1:8787/#access_token=[REDACTED]&id_token=[REDACTED]')
    expect(redactUrlQuery('/callback#code=oauth_code_canary_777')).toBe('/callback#code=[REDACTED]')

    const collector = createBrowserProbeCollector()
    const chineseErrors = Array.from({ length: 120 }, (_, i) => ({
      kind: 'console_error',
      ts: 1000 + i,
      url: '/chat#access_token=secret_fragment_999',
      viewport: { width: 1280, height: 800 },
      message: `中文控制台错误记录第${i + 1}条：网络异常详情`,
    }))
    const res = collector.ingestPayload(JSON.stringify({
      events: [
        { kind: 'probe_ready', ts: 900, url: '/#access_token=secret_fragment_999', viewport: { width: 1280, height: 800 } },
        { kind: 'action', action: 'keydown', key: 'Tab', ts: 901, url: '/', target: { tag: 'button', text: 'Next' } },
        { kind: 'action', action: 'resize', ts: 902, url: '/', viewport: { width: 390, height: 844 }, target: { tag: 'window' } },
        { kind: 'action', action: 'keydown', key: 'Enter', ts: 903, url: '/#access_token=secret_fragment_999', target: { tag: 'button', text: '密码输入' } },
        ...chineseErrors,
      ],
    }))
    expect(res.ok).toBe(true)
    const snap = collector.snapshot()
    expect(snap.probeReady).toBe(true)
    expect(snap.telemetryHealthy).toBe(true)
    expect(snap.droppedEvents).toBe(0)
    expect(snap.browserActionCount).toBe(1)
    expect(snap.browserActions).toHaveLength(2)
    expect(snap.visitedViewports).toEqual(['desktop', 'mobile'])
    expect(snap.hardErrors).toHaveLength(120)
    expect(snap.visitedRoutes).toEqual(['/', '/chat'])
    expect(JSON.stringify(snap)).not.toContain('secret_fragment_999')
  })

  it('tracks clientTelemetry drops/failedBatches, handles Cookie headers in console_error, and marks 413 as telemetryHealthy=false', async () => {
    await withTempDir(async (dir) => {
      const distDir = join(dir, 'dist')
      await createMinimalDist(distDir)
      const gw = await startMockGateway()
      const bridge = await createHachimiFuzzBridge({ mode: 'external', targetUrl: gw.url, distDir })
      try {
        const html = await (await fetch(`${bridge.proxyUrl}/`)).text()
        const token = /\/__fuzz\/probe\.js\?t=([A-Za-z0-9_-]+)/u.exec(html)![1]!

        const cookiePost = await fetch(`${bridge.proxyUrl}/__fuzz/events?t=${token}`, {
          method: 'POST',
          headers: { Origin: bridge.proxyUrl, 'content-type': 'application/json' },
          body: JSON.stringify({
            events: [
              { kind: 'probe_ready', ts: 1000, url: '/', viewport: { width: 1280, height: 800 } },
              { kind: 'console_error', ts: 1001, url: '/', message: 'Leak Cookie: example=opaque_session_val_123' },
            ],
            clientTelemetry: { droppedEvents: 0, failedBatches: 0 },
          }),
        })
        expect(cookiePost.status).toBe(204)

        const evidence1 = await bridge.collectEvidence()
        expect(evidence1.hardErrors).toHaveLength(1)
        expect(JSON.stringify(evidence1)).not.toContain('opaque_session_val_123')
        expect(evidence1.telemetryHealthy).toBe(true)

        // Client-reported droppedEvents / failedBatches marks telemetryHealthy = false
        const dropPost = await fetch(`${bridge.proxyUrl}/__fuzz/events?t=${token}`, {
          method: 'POST',
          headers: { Origin: bridge.proxyUrl, 'content-type': 'application/json' },
          body: JSON.stringify({
            events: [],
            clientTelemetry: { droppedEvents: 2, failedBatches: 1 },
          }),
        })
        expect(dropPost.status).toBe(204)

        const evidence2 = await bridge.collectEvidence()
        expect(evidence2.telemetryHealthy).toBe(false)
        expect(evidence2.droppedEvents).toBe(2)
        expect(evidence2.failedBatches).toBe(1)

        // 413 also increments rejectedRequests
        const tooBig = await fetch(`${bridge.proxyUrl}/__fuzz/events?t=${token}`, {
          method: 'POST',
          headers: { Origin: bridge.proxyUrl },
          body: 'z'.repeat(70 * 1024),
        })
        expect(tooBig.status).toBe(413)
        expect((await bridge.collectEvidence()).rejectedRequests).toBe(1)
      } finally {
        await bridge.close()
        await gw.close()
      }
    })
  })
})

describe('deterministic gate, strict evidence validation, feature map & timeline', () => {
  it('enforces ws_status/empty-hold exclusions, probeReady, wsGenerations, requireBothViewports, and bridge preflight BLOCKED', () => {
    const clean = {
      runId: 'r1',
      hardErrors: [],
      wsGenerations: { '/ws': 1 },
      recentHoldOutcomes: [],
      streamSummary: { totalFrames: 2, heldFrames: 0, droppedFrames: 0, framesByType: {} },
      exercisedTools: ['fuzz_target_info', 'ws_status'],
      desktopEnabled: false,
      probeReady: true,
      telemetryHealthy: true,
      rejectedRequests: 0,
      droppedEvents: 0,
      failedBatches: 0,
      effectiveRaceCount: 0,
      browserActionCount: 6,
      visitedViewports: ['desktop' as const],
      coverageNudge: '',
      preflight: { ok: true, blockingReasons: [], gatewayHealthy: true, desktopEnabled: false, composioMockHealthy: null },
      timeline: [],
    }

    expect(evaluateDeterministicVerdict({ agentExitCode: 0, preflight: { ok: true, blockingReasons: [] }, evidence: clean }).reasons)
      .toContain('no_substantive_mcp_tools_exercised')

    expect(evaluateDeterministicVerdict({
      agentExitCode: 0,
      preflight: { ok: true, blockingReasons: [] },
      evidence: { ...clean, exercisedTools: ['fuzz_target_info', 'ws_hold'], effectiveRaceCount: 0 },
    }).reasons).toContain('no_substantive_mcp_tools_exercised')

    expect(evaluateDeterministicVerdict({
      agentExitCode: 0,
      preflight: { ok: true, blockingReasons: [] },
      evidence: { ...clean, exercisedTools: ['fuzz_scenario'], probeReady: false },
    }).reasons).toContain('probe_not_ready')

    expect(evaluateDeterministicVerdict({
      agentExitCode: 0,
      preflight: { ok: true, blockingReasons: [] },
      evidence: { ...clean, exercisedTools: ['fuzz_scenario'], wsGenerations: {} },
    }).reasons).toContain('ws_never_connected')

    const missingMobile = evaluateDeterministicVerdict({
      agentExitCode: 0,
      preflight: { ok: true, blockingReasons: [] },
      evidence: { ...clean, exercisedTools: ['fuzz_scenario'], visitedViewports: ['desktop'] },
      requireBothViewports: true,
    })
    expect(missingMobile.verdict).toBe('INCOMPLETE')
    expect(missingMobile.reasons).toContain('missing_viewport_coverage')

    const bothViewports = evaluateDeterministicVerdict({
      agentExitCode: 0,
      preflight: { ok: true, blockingReasons: [] },
      evidence: { ...clean, exercisedTools: ['fuzz_scenario'], visitedViewports: ['desktop', 'mobile'] },
      requireBothViewports: true,
    })
    expect(bothViewports.verdict).toBe('PASS')

    const bridgeBlocked = evaluateDeterministicVerdict({
      agentExitCode: 0,
      preflight: { ok: true, blockingReasons: [] },
      evidence: { ...clean, exercisedTools: ['fuzz_scenario'], preflight: { ok: false, blockingReasons: ['composio_mock_unhealthy'], gatewayHealthy: true, desktopEnabled: false, composioMockHealthy: false } },
    })
    expect(bridgeBlocked.verdict).toBe('BLOCKED')
    expect(bridgeBlocked.reasons).toEqual(['preflight_blocked:composio_mock_unhealthy'])
  })

  it('rejects malformed/corrupted evidence (hardErrors:[null], wrong mode, string probeReady, null preflight), HTML /health, and auto-loads FEATURE_MAP.md', async () => {
    await withTempDir(async (dir) => {
      // 1. HTML /health 200 fails runner preflight -> BLOCKED
      const htmlGw = await startMockGateway({ htmlHealth: true })
      try {
        const blockedRes = await runLiveFuzzAgent({
          piBin: 'pi',
          targetEnv: 'external',
          targetUrl: htmlGw.url,
          outputDir: join(dir, 'out-html-health'),
          model: 'glm-5.3-flash',
          baseUrl: 'https://llm.example.test/v1',
          apiKey: 'canary_html_health_key_1234',
        })
        expect(blockedRes.verdict.verdict).toBe('BLOCKED')
        expect(blockedRes.verdict.reasons).toContain('preflight_blocked:gateway_health_failed')
      } finally {
        await htmlGw.close()
      }

      // 2. Stub Pi testing corrupted evidence rejection + auto-loaded FEATURE_MAP.md + #access_token redaction
      const stubCorrupt = join(dir, 'stub-corrupt.mjs')
      const capturedPromptPath = join(dir, 'captured-prompt.txt')
      await writeFile(stubCorrupt, `#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const argv = process.argv.slice(2);
const mode = argv[argv.length - 1];
if (!mode.startsWith('null-') && mode !== 'wrong-mode' && mode !== 'str-probe' && mode !== 'frag') {
  await writeFile(${JSON.stringify(capturedPromptPath)}, mode, 'utf8');
}
const agentDir = argv[argv.indexOf('--agent-dir') + 1];
const mcp = JSON.parse(await readFile(join(agentDir, 'mcp.json'), 'utf8'));
const args = mcp.mcpServers['hachimi-fuzz'].args;
const outPath = args.find((a) => a.startsWith('--evidence-out=')).slice('--evidence-out='.length);
const runId = args.find((a) => a.startsWith('--run-id=')).slice('--run-id='.length);
if (mode === 'null-err') {
  await writeFile(outPath, JSON.stringify({ version: 1, actions: [], hardErrors: [null], meta: { runId, mode: 'fake-agy', probeReady: true, telemetryHealthy: true, preflight: { ok: true, blockingReasons: [] } } }));
} else if (mode === 'wrong-mode') {
  await writeFile(outPath, JSON.stringify({ version: 1, actions: [], hardErrors: [], meta: { runId, mode: 'external', probeReady: true, telemetryHealthy: true, preflight: { ok: true, blockingReasons: [] } } }));
} else if (mode === 'str-probe') {
  await writeFile(outPath, JSON.stringify({ version: 1, actions: [], hardErrors: [], meta: { runId, mode: 'fake-agy', probeReady: 'false', telemetryHealthy: true, preflight: { ok: true, blockingReasons: [] } } }));
} else if (mode === 'null-preflight') {
  await writeFile(outPath, JSON.stringify({ version: 1, actions: [], hardErrors: [], meta: { runId, mode: 'fake-agy', probeReady: true, telemetryHealthy: true, preflight: null } }));
} else {
  await writeFile(outPath, JSON.stringify({
    version: 1, actions: [], wsGenerations: { '/ws': 1 }, holdOutcomes: [],
    hardErrors: [{ atMs: 10, source: 'pageerror', message: 'Error at /#access_token=frag_leak_canary_555' }],
    meta: { runId, mode: 'fake-agy', probeReady: true, telemetryHealthy: true, preflight: { ok: true, blockingReasons: [] }, exercisedTools: ['fuzz_scenario'], browserActionCount: 6, visitedViewports: ['desktop', 'mobile'], timeline: [{ atMs: 11, source: 'browser', viewport: '1280x800', action: 'click', detail: '/ button "Send"' }] },
  }));
}
`, 'utf8')
      await chmod(stubCorrupt, 0o700)

      for (const badCase of ['null-err', 'wrong-mode', 'str-probe', 'null-preflight']) {
        const res = await runLiveFuzzAgent({
          piBin: stubCorrupt,
          targetEnv: 'fake-agy',
          outputDir: join(dir, `out-${badCase}`),
          model: 'glm-5.3-flash',
          baseUrl: 'https://llm.example.test/v1',
          apiKey: 'canary_corrupt_key_1234',
          promptOverride: badCase,
        })
        expect(res.verdict.verdict).toBe('FAIL')
        expect(res.verdict.reasons).toContain('missing_or_unreadable_evidence')
      }

      const fragRes = await runLiveFuzzAgent({
        piBin: stubCorrupt,
        targetEnv: 'fake-agy',
        outputDir: join(dir, 'out-frag'),
        model: 'glm-5.3-flash',
        baseUrl: 'https://llm.example.test/v1',
        apiKey: 'canary_frag_key_1234',
      })
      expect(fragRes.verdict.verdict).toBe('FAIL')
      const reportMd = await readFile(fragRes.reportPath, 'utf8')
      expect(reportMd).not.toContain('frag_leak_canary_555')
      expect(reportMd).toContain('#access_token=[REDACTED]')
      expect(reportMd).toContain('<details><summary>Action Timeline (1 steps)</summary>')

      const promptSent = await readFile(capturedPromptPath, 'utf8')
      expect(promptSent).toContain('## Live Feature Map (Auto-Loaded From Repo)')

      // 3. Timeout still emits FAIL report.md + summary.json
      const stubSlow = join(dir, 'stub-slow.mjs')
      await writeFile(stubSlow, '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n', 'utf8')
      await chmod(stubSlow, 0o700)
      const timeoutRes = await runLiveFuzzAgent({
        piBin: stubSlow,
        targetEnv: 'fake-agy',
        outputDir: join(dir, 'out-timeout'),
        model: 'glm-5.3-flash',
        baseUrl: 'https://llm.example.test/v1',
        apiKey: 'canary_timeout_key_1234',
        timeoutMs: 80,
      })
      expect(timeoutRes.verdict.verdict).toBe('FAIL')
      expect(timeoutRes.verdict.reasons).toContain('agent_exit_null')
      expect(await readFile(timeoutRes.reportPath, 'utf8')).toContain('`FAIL`')
    })
  })

  it('excludes zero-hit ws_release and no-op ws_disconnect from exercisedTools', async () => {
    await withTempDir(async (dir) => {
      const distDir = join(dir, 'dist')
      await createMinimalDist(distDir)
      const gw = await startMockGateway()
      const bridge = await createHachimiFuzzBridge({ mode: 'external', targetUrl: gw.url, distDir })
      try {
        // Hold without matching any WS frames, then release -> matchedCount === 0 -> MUST NOT record ws_release
        const holdRes = await bridge.callTool('ws_hold', { direction: 'server->client', type: 'never.matches' })
        const relRes = await bridge.callTool('ws_release', { holdId: String(holdRes.result.holdId) })
        expect(relRes.isError).toBeUndefined()
        const discRes = await bridge.callTool('ws_disconnect', {})
        expect(discRes.isError).toBeUndefined()
        const ev = await bridge.collectEvidence()
        expect(ev.exercisedTools).toEqual(['ws_hold'])
        expect(ev.effectiveRaceCount).toBe(0)
      } finally {
        await bridge.close()
        await gw.close()
      }
    })
  })
})
