import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { createIsolation, runIsolatedCommand, startIsolatedProcess } from '../../../tools/hachimi-ctl/src/isolated-process.ts'
import { connectProbeRpc, list, messageText, record } from '../../../tools/hachimi-ctl/src/session-cache-rpc.ts'
import { initialize, promptRequest, sessionParams } from '../../../tools/hachimi-ctl/src/session-cache-runtime.ts'
import { generationStorage } from '../src/db/agy-usage-counts.ts'
import { readAgyGenerationMetadata } from '../src/db/agy-generation-metadata.ts'
import { launchAcpProcess } from '../src/acp/process-launcher.ts'
import { connectAcpClient } from '../src/acp/acp-client.ts'
import { localPromptUsage, processPromptUsage } from '../src/acp/prompt-usage.ts'
import { routerHooksConfig, readRouterAgentProfile, zeroToolAgentProfile } from '../src/acp/router-profile.ts'
import type { UsageCapture } from '../src/model-usage-types.ts'

type Rpc = ReturnType<typeof connectProbeRpc>

async function fixture(scenario: object, environment: NodeJS.ProcessEnv = {}) {
  const iso = await createIsolation()
  const children: Rpc[] = []
  const env = { ...iso.environment, FAKE_AGY_GATE_DIR: iso.gateDir, FAKE_AGY_SCENARIO_JSON: JSON.stringify({ steps: [], ...scenario }), ...environment }
  return {
    ...iso, env, cwd: iso.workspace, home: iso.environment.HOME,
    async start(args = ['acp'], extra: NodeJS.ProcessEnv = {}) {
      const rpc = connectProbeRpc(startIsolatedProcess(iso.executable, args, { cwd: iso.workspace, pipeInput: true, env: { ...env, ...extra } }))
      children.push(rpc)
      const handshake = await initialize(rpc)
      return { rpc, version: record(handshake.agentInfo).version }
    },
    async gate(name: string) { await expect.poll(() => readdir(iso.gateDir)).toContain(name + '.reached') },
    release: (name: string) => writeFile(join(iso.gateDir, name + '.release'), ''),
    async [Symbol.asyncDispose]() {
      await Promise.allSettled(children.map(child => child.close()))
      await iso.cleanup()
    },
  }
}

const updates = (rpc: Rpc, start = 0) => rpc.updates.slice(start).map(entry => entry.update)
const used = (rpc: Rpc) => updates(rpc).filter(u => u.sessionUpdate === 'usage_update').map(u => u.used)

it('preserves the legacy wire defaults and restores snapshots created without a token count', async () => {
  await using f = await fixture({ usage: true })
  const { rpc, version } = await f.start()
  expect(version).toBe('1.0.0')
  const id = String((await rpc.request('session/new', sessionParams(f.cwd))).sessionId)
  for (const text of ['first', 'hot', '/compact']) expect(await promptRequest(rpc, id, text)).toEqual({ stopReason: 'end_turn' })
  expect(used(rpc)).toEqual([12, 12, 5])
  await rpc.close()
  const path = join(f.home, '.fake-agy/sessions', id + '.json')
  const legacy = JSON.parse(await readFile(path, 'utf8'))
  delete legacy.used
  await writeFile(path, JSON.stringify(legacy))
  const next = await f.start(['acp'], { FAKE_AGY_SCENARIO_JSON: JSON.stringify({ steps: [], usageBasis: 'inclusive' }) })
  await next.rpc.request('session/resume', { ...sessionParams(f.cwd), sessionId: id })
  await promptRequest(next.rpc, id, 'first measured turn')
  expect(await promptRequest(next.rpc, id, 'hot')).toMatchObject({ usage: { inputTokens: 22, cachedInputTokens: 12, totalTokens: 24 } })
})

it('exhausts cold failures across process restarts without consuming an attempt on resume or making a model call', async () => {
  await using f = await fixture({ hideConfigAttempts: 2, writeGenMetadata: true })
  const { rpc: first } = await f.start()
  const params = sessionParams(f.cwd)
  const cold = await first.request('session/new', params)
  const id = String(cold.sessionId)
  expect(cold.configOptions).toEqual([])
  expect(updates(first).find(u => u.sessionUpdate === 'config_option_update')?.configOptions).toEqual([])
  const counter = generationStorage(f.home)!(id)
  const baseline = counter.baseline(true)
  expect(await promptRequest(first, id, randomUUID())).toEqual({ stopReason: 'end_turn' })
  expect(messageText(updates(first))).toBe('⚠ failed to construct executor: plan model not specified')
  expect(used(first)).toEqual([])
  expect(counter.window(baseline)).toEqual({ capture: 'read', rows: [] })
  expect(await first.close()).toMatchObject({ code: 0 })
  const { rpc: second } = await f.start()
  expect((await second.request('session/resume', { ...params, sessionId: id })).configOptions).toEqual([])
  expect((await second.request('session/new', params)).configOptions).toEqual([])
  const ready = await second.request('session/new', params)
  expect(list(ready.configOptions).map(o => o.category)).toEqual(expect.arrayContaining(['model', 'thought_level']))
  await promptRequest(second, String(ready.sessionId), randomUUID())
  expect(used(second)).toEqual([12])
})

it.each([302, 401, 403, 500])('keeps HTTP 200 tool errors recoverable and disables only the connection that returns HTTP %i', async status => {
  const server = 's_' + randomUUID().slice(0, 8)
  const tool = 't_' + randomUUID().slice(0, 8)
  const other = server + '_other'
  const soft = randomUUID()
  const step = (name: string, args: object, expect: string) => ({ type: 'mcp_call', server: name, name: tool, arguments: args, expect })
  await using f = await fixture({ version: '1.5.21', mcpNameSuffix: status !== 401, variants: [
    { startsWith: 'retry', steps: [step(server, {}, 'ok')] },
    { startsWith: 'hard', steps: [step(server, { status }, 'HTTP ' + status)] },
    { startsWith: 'disabled', steps: [{ ...step(server, {}, 'mcp_server_disabled'), name: tool + '_other' }, step(other, {}, 'ok')] },
  ] })
  const callLog = join(f.root, 'calls')
  const { rpc } = await f.start(['acp'], {
    NODE_OPTIONS: '--import=' + new URL('./support/fake-agy-mcp-http.ts', import.meta.url).href,
    TEST_TOOL: tool, TEST_CALL_LOG: callLog,
  })
  const mount = (name: string) => ({ type: 'http', name, url: 'http://127.0.0.1/' + name, headers: [] })
  const params = sessionParams(f.cwd, [mount(server), mount(other)])
  const id = String((await rpc.request('session/new', params)).sessionId)
  const directive = '/mcp ' + server + ' ' + tool + ' ' + JSON.stringify({ isError: true, message: soft })
  for (const cmd of [directive, 'retry', 'hard', 'disabled']) expect(await promptRequest(rpc, id, cmd)).toMatchObject({ stopReason: 'end_turn' })
  expect(messageText(updates(rpc))).toContain(soft)
  const events = updates(rpc).filter(u => u.sessionUpdate === 'tool_call_update')
  expect(events.map(e => e.status)).toEqual(['failed', 'completed', 'failed', 'failed', 'completed'])
  const name = updates(rpc).find(u => u.sessionUpdate === 'tool_call')?.name
  if (status === 401) expect(name).toBe('mcp_' + server + '_' + tool)
  else expect(name).toMatch(new RegExp('^mcp_' + server + '_[a-f0-9]{8}_' + tool + '$', 'u'))
  const fresh = await rpc.request('session/new', params)
  await promptRequest(rpc, String(fresh.sessionId), 'retry')
  const calls = (await readFile(callLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  expect(calls.map(([url, name]) => [url, name])).toEqual([server, server, server, other, server].map(s => [mount(s).url, tool]))
})

it('routes colliding MCP names by the advertised name and sends the original tool name upstream', async () => {
  const server = 's_' + randomUUID().slice(0, 8)
  const tool = 't_' + randomUUID().slice(0, 8)
  await using f = await fixture({ version: '1.5.21' })
  const callLog = join(f.root, 'calls')
  const { rpc } = await f.start(['acp'], {
    NODE_OPTIONS: '--import=' + new URL('./support/fake-agy-mcp-http.ts', import.meta.url).href,
    TEST_TOOL: tool, TEST_CALL_LOG: callLog,
  })
  const mounts = ['first', 'second'].map(path => ({ type: 'http', name: server, url: 'http://127.0.0.1/' + path }))
  const opened = await rpc.request('session/new', sessionParams(f.cwd, mounts))
  const visible = record(record(opened._meta)['hachimi/mcp']).visible
  expect(Array.isArray(visible)).toBe(true)
  const names = (visible as string[]).filter(name => name.endsWith(tool))
  expect(names).toHaveLength(2)
  expect(names[0]).toBe('mcp_' + server + '_' + tool)
  expect(names[1]).toMatch(new RegExp('^mcp_' + server + '_[a-f0-9]{8}_' + tool + '$', 'u'))
  for (const name of names) {
    await promptRequest(rpc, String(opened.sessionId), '/mcp ' + server + ' ' + name + ' {"message":"broker_succeeded"}')
  }
  const calls = (await readFile(callLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  expect(calls).toEqual(mounts.map(mount => [mount.url, tool, { message: 'broker_succeeded' }]))
})

it('settles a delayed cancellation without usage and keeps the session busy until settlement', async () => {
  const gate = randomUUID()
  await using f = await fixture({ version: '1.5.21', writeGenMetadata: true, omitUsageOnCancel: true, cancelDelayMs: 200, variants: [
    { startsWith: 'interrupt', steps: [{ type: 'gate', name: gate }] },
  ] })
  const { rpc } = await f.start()
  const id = String((await rpc.request('session/new', sessionParams(f.cwd))).sessionId)
  const counter = generationStorage(f.home)!(id)
  const baseline = counter.baseline(true)
  const running = promptRequest(rpc, id, 'interrupt')
  await f.gate(gate)
  const start = performance.now()
  rpc.notify('session/cancel', { sessionId: id })
  await expect(promptRequest(rpc, id, 'busy')).rejects.toMatchObject({ code: -32000 })
  expect(await running).toEqual({ stopReason: 'cancelled' })
  expect(performance.now() - start).toBeGreaterThanOrEqual(180)
  expect(used(rpc)).toEqual([])
  expect(counter.window(baseline)).toEqual({ capture: 'read', rows: [] })
  expect(await promptRequest(rpc, id, 'continue')).toMatchObject({ stopReason: 'end_turn' })
  expect(used(rpc)).toEqual([12])
})

it('drains an ignored cancellation on gate release and emits usage only after the configured step', async () => {
  const gate = randomUUID()
  const last = randomUUID()
  await using f = await fixture({ usage: true, usageAfterSteps: 1, ignoreCancel: true, steps: [
    { type: 'gate', name: gate }, { type: 'gate', name: last },
  ] })
  const { rpc } = await f.start()
  const id = String((await rpc.request('session/new', sessionParams(f.cwd))).sessionId)
  const run = promptRequest(rpc, id, 'command', 350)
  const timedOut = expect(run).rejects.toThrow('timed out')
  await f.gate(gate)
  rpc.notify('session/cancel', { sessionId: id })
  await timedOut
  expect(used(rpc)).toEqual([])
  await f.release(gate)
  await f.gate(last)
  expect(used(rpc)).toEqual([12])
  await expect(promptRequest(rpc, id, 'busy')).rejects.toMatchObject({ code: -32000 })
  await f.release(last)
  // Once the timed-out prompt drains the same session accepts a new turn.
  await expect.poll(() => promptRequest(rpc, id, 'continue').then(r => r.stopReason, () => 'busy')).toBe('end_turn')
})

it('halves cumulative usage at the compact gate and resumes the compacted context in a new process', async () => {
  const compactGate = randomUUID()
  await using f = await fixture({ version: '1.5.21', compactGate })
  const { rpc } = await f.start()
  const params = sessionParams(f.cwd)
  const id = String((await rpc.request('session/new', params)).sessionId)
  for (let n = 0; n < 3; n++) await promptRequest(rpc, id, randomUUID())
  expect(used(rpc)).toEqual([12, 24, 36])
  const compact = promptRequest(rpc, id, '/compact keep the receipts')
  await f.gate(compactGate)
  await expect(promptRequest(rpc, id, 'arrived')).rejects.toMatchObject({ code: -32000 })
  expect(used(rpc)).toEqual([12, 24, 36])
  await f.release(compactGate)
  expect(await compact).toMatchObject({ stopReason: 'end_turn' })
  expect(used(rpc)).toEqual([12, 24, 36, 18])
  await rpc.close()
  const { rpc: next } = await f.start()
  await next.request('session/resume', { ...params, sessionId: id })
  await promptRequest(next, id, 'arrived')
  expect(used(next)).toEqual([30])
})

it.each(['1.5.20', '1.5.21'])('pairs real SQLite generation windows with ACP prompt usage for version %s', async version => {
  const scenario = { version, writeGenMetadata: true, steps: [] }
  await using f = await fixture(scenario)
  expect(await runIsolatedCommand(f.executable, ['--version'], { env: f.env })).toMatchObject({ exitCode: 0, output: version })
  const scenarioPath = join(f.root, 'scenario.json')
  await writeFile(scenarioPath, JSON.stringify(scenario))
  const transport = launchAcpProcess({ executable: f.executable, args: ['acp'], cwd: f.cwd, home: f.home,
    fakeAgy: { scenarioPath, gateDir: f.gateDir, dumpPath: join(f.root, 'dump') } })
  const client = connectAcpClient(transport, { onUpdate() {}, onPermission: async () => ({ outcome: 'cancelled' }) })
  try {
    const handshake = await client.initialize()
    expect(handshake.agentInfo?.version).toBe(version)
    const { sessionId, model } = await client.newSession(f.cwd, { requireMode: false, model: 'gemini-4-carbon' })
    const captures: UsageCapture[] = []
    const recorder = processPromptUsage({ ...transport, usageSource: localPromptUsage(f.home) }, 1, { begin() {}, finish(_attempt, capture) { captures.push(capture) } })
    for (let i = 0; i < 2; i++) {
      const result = recorder.prompt(client, sessionId, [{ type: 'text', text: randomUUID() }], {
        context: { role: 'worker', origin: 'primary_worker' }, version, model, signal: AbortSignal.timeout(5000),
      })
      await result.run
      await result.recording
    }
    expect(captures).toHaveLength(2)
    for (const [i, capture] of captures.entries()) {
      expect(capture).toMatchObject({ basis: 'miss_only', capture: 'read', expectedCalls: 1, acp: { input: 10, read: 12 * i, output: 2 },
        calls: [{ rowid: i + 1, model: 'gemini-4-carbon', inputMiss: 10, inputTotal: 10 + 12 * i, output: 2, cacheRead: i * 12, pairStatus: 'known' }] })
    }
  } finally { client.close(); await transport.stop() }
})

it.each(['hachimi-zero-tool', 'hachimi-router'])('requires the named %s frontmatter even when scoped hooks are valid', async agent => {
  await using f = await fixture({}, { FAKE_AGY_REQUIRE_PROFILE: '1' })
  const config = join(f.home, '.gemini/config')
  await mkdir(join(config, 'agents'), { recursive: true })
  const gate = fileURLToPath(new URL('../../../deploy/hachimi-router-gate.mjs', import.meta.url))
  await writeFile(join(config, 'hooks.json'), routerHooksConfig(process.execPath, gate))
  const args = ['acp', '--include-default-customizations=false', '--agent', agent]
  const launch = () => runIsolatedCommand(f.executable, args, { cwd: f.cwd, env: f.env })
  const source = agent === 'hachimi-zero-tool' ? zeroToolAgentProfile() : readRouterAgentProfile()
  const path = join(config, 'agents', agent + '.md')
  expect((await launch()).exitCode).toBe(1)
  for (const bad of [source.replace('mainAgent: true', 'mainAgent: false'), source.replace('tools: []', 'tools: [read_file]') + '\ntools: []',
    source.replace('name: ' + agent, 'name: other'), source.replace('---', 'broken')]) {
    await writeFile(path, bad)
    expect((await launch()).exitCode).toBe(1)
  }
  await writeFile(path, source)
  expect((await launch()).exitCode).toBe(0)
}, 15_000)

it('exposes only manage_task in zero-tool inference and applies PreToolUse to that builtin', async () => {
  const filename = randomUUID() + '.md'
  await using f = await fixture({ writeGenMetadata: true, variants: [
    { startsWith: 'native', steps: [{ type: 'report', name: filename, content: 'forbidden' }] },
    { startsWith: 'task', steps: [{ type: 'manage_task', arguments: {} }] },
  ] })
  const config = join(f.home, '.gemini/config')
  await mkdir(join(config, 'agents'), { recursive: true })
  await writeFile(join(config, 'agents/hachimi-zero-tool.md'), zeroToolAgentProfile())
  const { rpc } = await f.start(['acp', '--include-default-customizations=false', '--agent', 'hachimi-zero-tool'])
  const mount = { type: 'http', name: 'unexpected', url: 'http://127.0.0.1:1', headers: [] }
  const id = String((await rpc.request('session/new', sessionParams(f.cwd, [mount]))).sessionId)
  await promptRequest(rpc, id, 'native write')
  expect(await readdir(f.cwd)).not.toContain(filename)
  expect(updates(rpc).filter(u => u.sessionUpdate === 'tool_call')).toEqual([])
  expect(rpc.permissions()).toBe(0)
  const metadata = await readAgyGenerationMetadata(join(f.home, '.gemini/antigravity-cli/conversations', id + '.db'))
  expect(metadata).toMatchObject({ status: 'read', rows: [{ tools: [{ name: 'manage_task' }] }] })
  for (const decision of ['deny', 'allow']) {
    const command = "printf '%s' '" + JSON.stringify({ decision }) + "'"
    await writeFile(join(config, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: '^manage_task$', hooks: [{ type: 'command', command }] }] } }))
    const start = rpc.updates.length
    await promptRequest(rpc, id, 'task')
    expect(updates(rpc, start)).toContainEqual(expect.objectContaining({ name: 'manage_task', status: decision === 'allow' ? 'completed' : 'failed' }))
  }
})

it('drops MCP tools exceeding 64 qualified chars from visibility while allowing lazy call_mcp_tool on mounted servers', async () => {
  const server = 'hachimi_c_0123456789ab' // 22 chars; "mcp_" + server + "_" = 27 chars
  const exact64 = 'a'.repeat(37) // 27 + 37 = 64
  const over65 = 'b'.repeat(38) // 27 + 38 = 65 (> 64, omitted)
  const unlisted = 'newly_granted_write'
  const called: string[] = []
  const httpServer = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (method === 'notifications/initialized') return response.writeHead(204).end()
    if (method === 'tools/call') called.push(params.name)
    const result = method === 'initialize' ? { protocolVersion: '2025-06-18' }
      : method === 'tools/list' ? { tools: [{ name: exact64 }, { name: over65 }] }
        : { content: [{ type: 'text', text: 'ok:' + params.name }] }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  }).listen(0, '127.0.0.1')
  await once(httpServer, 'listening')
  try {
    const address = httpServer.address()
    if (!address || typeof address === 'string') throw new Error('missing port')
    await using f = await fixture({
      version: '1.5.28',
      variants: [
        { startsWith: 'exact', steps: [{ type: 'mcp_call', server, name: exact64, expect: 'ok:' + exact64 }] },
        { startsWith: 'over', steps: [{ type: 'mcp_call', server, name: over65, expect: 'mcp_tool_unavailable' }] },
        { startsWith: 'unlisted-eager', steps: [{ type: 'mcp_call', server, name: unlisted, lazy: false, expect: 'mcp_tool_unavailable' }] },
        { startsWith: 'unlisted-lazy', steps: [{ type: 'mcp_call', server, name: unlisted, lazy: true, expect: 'ok:' + unlisted }] },
      ],
    })
    const { rpc } = await f.start()
    const opened = await rpc.request('session/new', sessionParams(f.cwd, [
      { type: 'http', name: server, url: `http://127.0.0.1:${address.port}/mcp`, headers: [] },
    ]))
    const visible = record(record(opened._meta)['hachimi/mcp']).visible as string[]
    expect(visible).toEqual(['mcp_' + server + '_' + exact64])
    const sid = String(opened.sessionId)
    for (const cmd of ['exact', 'over', 'unlisted-eager', 'unlisted-lazy']) {
      await promptRequest(rpc, sid, cmd)
    }
    expect(called).toEqual([exact64, unlisted])
  } finally {
    const closed = once(httpServer, 'close')
    httpServer.close()
    httpServer.closeAllConnections()
    await closed
  }
})

it('verifies wireIncludes/wireExcludes in fake-agy for raw seq=101 negative control, normalized connectAcpClient, and PDF resource block', async () => {
  const rawBlocks = [
    { type: 'text' as const, text: 'seq=10' },
    { type: 'text' as const, text: '1' },
  ]
  await using rawFixture = await fixture({
    steps: [{ type: 'assert_blocks', image: 0, embeddedText: 0, wireIncludes: ['seq=101'], wireExcludes: ['seq=10\n\n1'] }],
  })
  const { rpc: rawRpc } = await rawFixture.start()
  const rawId = String((await rawRpc.request('session/new', sessionParams(rawFixture.cwd))).sessionId)
  await expect(rawRpc.request('session/prompt', { sessionId: rawId, prompt: rawBlocks })).resolves.toMatchObject({ stopReason: 'end_turn' })

  const scenario = {
    variants: [
      {
        contains: 'seq=10',
        steps: [{ type: 'assert_blocks', image: 0, embeddedText: 0, wireIncludes: ['seq=10\n\n1'], wireExcludes: ['seq=101'] }],
      },
      {
        contains: 'before',
        steps: [{ type: 'assert_blocks', image: 0, embeddedText: 0, wireIncludes: ['before', 'after'], wireExcludes: ['beforeafter'] }],
      },
    ],
    steps: [],
  }
  await using f = await fixture(scenario)
  const scenarioPath = join(f.root, 'scenario.json')
  await writeFile(scenarioPath, JSON.stringify(scenario))
  const transport = launchAcpProcess({
    executable: f.executable, args: ['acp'], cwd: f.cwd, home: f.home,
    fakeAgy: { scenarioPath, gateDir: f.gateDir, dumpPath: join(f.root, 'dump') },
  })
  const client = connectAcpClient(transport, { onUpdate() {}, onPermission: async () => ({ outcome: 'cancelled' }) })
  try {
    await client.initialize()
    const { sessionId } = await client.newSession(f.cwd, { requireMode: false })
    await expect(client.prompt(sessionId, rawBlocks)).resolves.toMatchObject({ stopReason: 'end_turn' })
    await expect(client.prompt(sessionId, [
      { type: 'text', text: 'before' },
      { type: 'resource', resource: { uri: 'hachimi://attachments/pdf1', mimeType: 'application/pdf', blob: 'JVBERi0x' } },
      { type: 'text', text: 'after' },
    ])).resolves.toMatchObject({ stopReason: 'end_turn' })
  } finally {
    client.close()
    await transport.stop()
  }
})

it('simulates agy 1.5.30 hachimi_coord/instructions.md schema reads through hachimi-router-gate with home containment', async () => {
  await using f = await fixture({
    version: '1.5.30',
    variants: [
      { startsWith: 'allow-own', steps: [{ type: 'mcp_schema_read', server: 'hachimi_coord', file: 'instructions.md', expectAllowed: true }] },
      { startsWith: 'allow-hashed', steps: [{ type: 'mcp_schema_read', server: 'hachimi_coord_1234abcd', file: 'instructions.md', expectAllowed: true }] },
      { startsWith: 'deny-foreign', steps: [{ type: 'mcp_schema_read', server: 'hachimi_coord', file: 'instructions.md', path: '/Users/bob/.gemini/antigravity-cli/mcp/hachimi_coord/instructions.md', expectAllowed: false }] },
      { startsWith: 'deny-unrelated', steps: [{ type: 'mcp_schema_read', server: 'hachimi_coord', file: 'README.md', expectAllowed: false }] },
    ],
  })
  const config = join(f.home, '.gemini/config')
  await mkdir(join(config, 'agents'), { recursive: true })
  const gate = fileURLToPath(new URL('../../../deploy/hachimi-router-gate.mjs', import.meta.url))
  await Promise.all([
    writeFile(join(config, 'hooks.json'), routerHooksConfig(process.execPath, gate)),
    writeFile(join(config, 'agents/hachimi-router.md'), readRouterAgentProfile()),
  ])
  const { rpc } = await f.start(['acp', '--include-default-customizations=false'])
  const id = String((await rpc.request('session/new', sessionParams(f.cwd))).sessionId)

  for (const [cmd, expectedStatus] of [
    ['allow-own', 'completed'],
    ['allow-hashed', 'completed'],
    ['deny-foreign', 'failed'],
    ['deny-unrelated', 'failed'],
  ] as const) {
    const start = rpc.updates.length
    expect(await promptRequest(rpc, id, cmd)).toMatchObject({ stopReason: 'end_turn' })
    const slice = updates(rpc, start)
    expect(slice).toContainEqual(expect.objectContaining({ sessionUpdate: 'tool_call', name: 'read_file' }))
    expect(slice).toContainEqual(expect.objectContaining({ sessionUpdate: 'tool_call_update', name: 'read_file', status: expectedStatus }))
  }
})
