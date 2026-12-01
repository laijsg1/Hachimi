import { access, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { connectAcpClient } from '@hachimi/server/acp/client'
import { launchAcpProcess } from '@hachimi/server/acp/process-launcher'
import { createIsolation, runIsolatedCommand, startIsolatedServer, validateLocalApnsUrl } from '../src/isolated-process.ts'

const lifecycle = fileURLToPath(new URL('../fixtures/lifecycle.json', import.meta.url))
const smokeEntry = fileURLToPath(new URL('../src/smoke-real-agy.ts', import.meta.url))
let isolation: Awaited<ReturnType<typeof createIsolation>>
let child: ReturnType<typeof launchAcpProcess> | undefined
let client: ReturnType<typeof connectAcpClient> | undefined

beforeEach(async () => {
  isolation = await createIsolation()
})

afterEach(async () => {
  client?.close()
  try {
    await child?.stop()
  } finally {
    child = undefined
    client = undefined
    vi.unstubAllEnvs()
    await isolation.cleanup()
  }
})

function launch(scenarioPath: string, useParentEnvironment = false, args = ['acp', '--sandbox']) {
  const dumpPath = join(isolation.root, 'dump.json')
  child = launchAcpProcess({
    executable: isolation.executable,
    args,
    cwd: isolation.workspace,
    environment: useParentEnvironment ? undefined : isolation.environment,
    fakeAgy: { scenarioPath, dumpPath, gateDir: isolation.gateDir },
  })
  return { child, dumpPath }
}

function start(scenarioPath: string, handlers: Parameters<typeof connectAcpClient>[1], useParentEnvironment = false) {
  const launched = launch(scenarioPath, useParentEnvironment)
  client = connectAcpClient(launched.child, handlers)
  return { ...launched, acp: client }
}

async function gateReached(name: string) {
  await expect.poll(async () => {
    return (await readdir(isolation.gateDir)).includes(name + '.reached')
  }).toBe(true)
}

async function writeScenario(steps: unknown[]) {
  const path = join(isolation.root, 'scenario.json')
  await writeFile(path, JSON.stringify({ steps }))
  return path
}

const noopHandlers = {
  onUpdate() {},
  async onPermission() { return { outcome: 'cancelled' } as const },
}
const input = [{ type: 'text' as const, text: '整理网页资料' }]

describe('ACP v1 over isolated stdio', () => {
  it('rejects top-level --mode on the ACP subcommand', async () => {
    const { child } = launch(lifecycle, false, ['acp', '--mode', 'auto'])
    child.stdin.end()
    child.stdout.resume()
    await expect(child.closed).resolves.toMatchObject({ code: 1, signal: null, invalidModeFlag: true })
  })

  it.each([
    { profile: undefined, policy: 'proceed-in-sandbox', tools: [], code: 1 },
    { profile: 'off', policy: 'proceed-in-sandbox', tools: [], code: 1 },
    { profile: 'sandbox', policy: undefined, tools: [], code: 1 },
    { profile: 'sandbox', policy: 'ask', tools: [], code: 1 },
    { profile: 'sandbox', policy: 'proceed-in-sandbox', tools: ['list_dir'], code: 0 },
    { profile: 'sandbox', policy: 'proceed-in-sandbox', tools: ['list_directory'], code: 1 },
    { profile: 'sandbox', policy: 'proceed-in-sandbox', tools: ['read_file', 'view_file'], code: 1 },
    { profile: 'sandbox', policy: 'proceed-in-sandbox', tools: ['write_file', 'write_to_file'], code: 1 },
    { profile: 'sandbox', policy: 'proceed-in-sandbox', tools: ['edit_file', 'replace_file_content'], code: 1 },
  ])('checks the on-disk profile ($profile), policy ($policy) and tools ($tools) when required', async ({ profile, policy, tools, code }) => {
    const home = isolation.environment.HOME
    const agents = join(home, '.gemini/config/agents')
    const cli = join(home, '.gemini/antigravity-cli')
    await mkdir(agents, { recursive: true })
    await mkdir(cli, { recursive: true })
    if (profile) await writeFile(join(agents, 'hachimi-workbench.md'), [
      '---', 'name: hachimi-workbench', 'commandExecutionPolicy: "' + profile + '"',
      'tools:', ...tools.map((tool) => '  - ' + tool), '---', '',
    ].join('\n'))
    if (policy) await writeFile(join(cli, 'settings.json'), JSON.stringify({ toolPermission: policy }))
    child = launchAcpProcess({
      executable: isolation.executable, args: ['acp', '--sandbox', '--agent', 'hachimi-workbench'],
      cwd: isolation.workspace, environment: { ...isolation.environment, FAKE_AGY_REQUIRE_PROFILE: '1' },
    })
    child.stdin.end()
    child.stdout.resume()
    await expect(child.closed).resolves.toMatchObject({ code, signal: null })
  })

  it('reports an initialize failure without copying private stderr into the smoke summary', async () => {
    await writeFile(join(isolation.environment.PATH, 'agy'), [
      '#!' + process.execPath,
      'if (process.argv[2] === "--version") process.stdout.write("1.5.18\\n")',
      'else {',
      '  process.stderr.write("Error: flags provided but not defined: -mode\\n/private/path Bearer secret-value\\n")',
      '  process.exitCode = 1',
      '}',
    ].join('\n'), { mode: 0o700 })
    const { exitCode, output } = await runIsolatedCommand(process.execPath, [smokeEntry], {
      cwd: isolation.workspace, env: { ...isolation.environment, HACHIMI_RUN_REAL_SMOKE: '1' },
    })
    expect(exitCode).toBe(1)
    expect(JSON.parse(output)).toMatchObject({
      stage: 'initialize', passed: false, errorCode: 'unsupported_acp_flag', detail: 'agy acp rejected --mode',
    })
    expect(output).not.toMatch(/private\/path|Bearer|secret-value/u)
  })

  it('selects accept-edits per session when auto is unavailable', async () => {
    const modes = new Map<string, string>()
    const { acp } = start(await writeScenario([]), {
      ...noopHandlers,
      onMode: (sessionId, mode) => modes.set(sessionId, mode),
    })
    await acp.initialize()
    const first = await acp.newSession(isolation.workspace)
    const second = await acp.newSession(isolation.workspace)
    expect(first).toMatchObject({ modeId: 'accept-edits' })
    expect(second).toMatchObject({ modeId: 'accept-edits' })
    await acp.prompt(first.sessionId, input)
    await acp.prompt(second.sessionId, input)
    expect(modes).toEqual(new Map([[first.sessionId, 'accept-edits'], [second.sessionId, 'accept-edits']]))
  })

  it('sets an advertised diagnostic model for one session and leaves the next session on its default', async () => {
    const { acp } = start(await writeScenario([]), noopHandlers)
    await acp.initialize()
    await expect(acp.newSession(isolation.workspace, { model: 'gemini-3.8-flash' })).resolves.toMatchObject({
      modelId: 'gemini-3.8-flash', modeId: 'accept-edits',
    })
    await expect(acp.newSession(isolation.workspace)).resolves.toMatchObject({ modelId: 'gemini-4-hydrogen' })
    await expect(acp.newSession(isolation.workspace, { model: 'not-advertised' })).rejects.toThrow('ACP model unavailable')
  })

  it('negotiates v1, orders updates, responds with the exact option ID, and excludes the parent secret', async () => {
    vi.stubEnv('HACHIMI_TEST_SECRET_MARKER', 'super-secret')
    for (const [name, value] of Object.entries(isolation.environment)) vi.stubEnv(name, value)
    expect(process.env.HACHIMI_TEST_SECRET_MARKER).toBe('super-secret')
    const updates: Parameters<Parameters<typeof connectAcpClient>[1]['onUpdate']>[0][] = []
    const releaseUpdates = Promise.withResolvers<void>()
    const firstUpdate = Promise.withResolvers<void>()
    const decisions: string[] = []
    const { acp, dumpPath } = start(lifecycle, {
      async onUpdate(update) {
        if (update.type === 'agent_thought_chunk') {
          firstUpdate.resolve()
          await releaseUpdates.promise
        }
        updates.push(update)
      },
      async onPermission({ toolCall, options }) {
        expect(updates.map(({ type }) => type)).toEqual(['agent_thought_chunk', 'tool_call', 'tool_call_update'])
        if (toolCall.toolCallId === 'unknown-tool') {
          expect(toolCall.title).toBeUndefined()
          expect(options.map(({ kind }) => kind)).toEqual(['allow_always'])
          decisions.push('cancelled')
          return { outcome: 'cancelled' }
        }
        expect(toolCall.title).toBeNull()
        const option = options.find(({ kind }) => kind === 'allow_once')
        expect(option?.optionId).toBe('opaque-once-92')
        if (!option) throw new Error('缺少允许一次选项')
        decisions.push(option.optionId)
        return { outcome: 'selected', optionId: option.optionId }
      },
    }, true)

    expect(await acp.initialize()).toMatchObject({ protocolVersion: 1, agentInfo: { name: 'fake-agy' } })
    const { sessionId } = await acp.newSession(isolation.workspace)
    const promptText = '整理网页资料 super-secret'
    const pending = acp.prompt(sessionId, [{ type: 'text', text: promptText }])
    void pending.catch(() => undefined)
    try {
      await firstUpdate.promise
      await gateReached('before-approval')
      expect(updates).toEqual([])
      await writeFile(join(isolation.gateDir, 'before-approval.release'), '')
    } finally {
      releaseUpdates.resolve()
    }

    expect(await pending).toEqual({ stopReason: 'end_turn' })
    expect(decisions).toEqual(['opaque-once-92', 'cancelled'])
    expect(updates).toEqual([
      { sessionId, type: 'agent_thought_chunk' },
      { sessionId, type: 'tool_call', toolCallId: 'web-reader', kind: 'fetch', title: 'Read page', status: 'pending' },
      { sessionId, type: 'tool_call_update', toolCallId: 'web-reader', title: null, status: 'in_progress' },
      { sessionId, type: 'agent_message_chunk', text: '研究完成' },
    ])
    const dump = await readFile(dumpPath, 'utf8')
    expect(dump).not.toContain('HACHIMI_TEST_SECRET_MARKER')
    expect(dump).not.toContain('super-secret')
    expect(dump).not.toContain('整理网页资料')
    const dumped: { argv: string[]; envKeys: string[]; promptSummary: unknown } = JSON.parse(dump)
    expect(dumped.argv).toEqual(['acp', '--sandbox'])
    const platformKey = process.platform === 'darwin' ? '__CF_USER_TEXT_ENCODING' : undefined
    expect(dumped.envKeys.filter((key) => key !== platformKey)).toEqual([
      'FAKE_AGY_DUMP', 'FAKE_AGY_GATE_DIR', 'FAKE_AGY_SCENARIO', 'HOME', 'LANG', 'PATH',
    ])
    expect(dumped.promptSummary).toEqual({ textBlocks: 1, textCharacters: promptText.length })
  })
  it('allows another session to progress while one session consumes its updates serially', async () => {
    const { promise, resolve } = Promise.withResolvers<void>()
    const blocked = Promise.withResolvers<void>()
    const updates = new Map<string, string[]>()
    let firstId: string
    const { acp } = start(await writeScenario(['first', 'second'].map((text) => ({
      type: 'update',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    }))), {
      ...noopHandlers,
      async onUpdate(update) {
        if (update.type !== 'agent_message_chunk') throw new Error('意外的通知类型')
        if (update.sessionId === firstId && update.text === 'first') {
          blocked.resolve()
          await promise
        }
        updates.set(update.sessionId, [...(updates.get(update.sessionId) ?? []), update.text])
      },
    })
    await acp.initialize()
    const first = await acp.newSession(isolation.workspace)
    firstId = first.sessionId
    const second = await acp.newSession(isolation.workspace)
    const pending = acp.prompt(first.sessionId, input)
    void pending.catch(() => undefined)
    try {
      await blocked.promise
      expect(await acp.prompt(second.sessionId, input)).toEqual({ stopReason: 'end_turn' })
      expect(updates.get(second.sessionId)).toEqual(['first', 'second'])
      expect(updates.has(first.sessionId)).toBe(false)
    } finally {
      resolve()
    }
    expect(await pending).toEqual({ stopReason: 'end_turn' })
    expect(updates.get(first.sessionId)).toEqual(['first', 'second'])
  })

  it('drains pending ACP updates on an error reply while a sibling receives its own reply', async () => {
    const observed = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let firstId: string
    const { acp } = start(await writeScenario([
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'before error' } } },
      { type: 'fault', mode: 'rate_limit' },
    ]), {
      ...noopHandlers,
      async onUpdate(update) {
        if (update.sessionId === firstId) {
          observed.resolve()
          await release.promise
        }
      },
    })
    await acp.initialize()
    const first = await acp.newSession(isolation.workspace)
    firstId = first.sessionId
    const sibling = await acp.newSession(isolation.workspace)
    let settled = false
    const pending = acp.prompt(first.sessionId, input).catch((error: unknown) => error).finally(() => { settled = true })
    try {
      await observed.promise
      await expect(acp.prompt(sibling.sessionId, input)).rejects.toMatchObject({ code: -32000 })
      expect(settled).toBe(false)
    } finally {
      release.resolve()
    }
    expect(await pending).toMatchObject({ code: -32000 })
  })

  it('cancels a hanging prompt and keeps the child available', async () => {
    const { acp } = start(await writeScenario([
      { type: 'gate', name: 'hanging' }, { type: 'fault', mode: 'hang' },
    ]), noopHandlers)
    await acp.initialize()
    const { sessionId } = await acp.newSession(isolation.workspace)
    const prompt = acp.prompt(sessionId, input)
    void prompt.catch(() => undefined)
    await gateReached('hanging')
    await writeFile(join(isolation.gateDir, 'hanging.release'), '')
    await acp.cancel(sessionId)
    expect(await prompt).toEqual({ stopReason: 'cancelled' })
    const next = await acp.newSession(isolation.workspace)
    expect(next.modeId).toBe('accept-edits')
    expect(next.sessionId).not.toBe(sessionId)
  })

  it('preserves a rate-limit error and reports premature process exit', async () => {
    const rateLimit = start(await writeScenario([{ type: 'fault', mode: 'rate_limit' }]), noopHandlers)
    await rateLimit.acp.initialize()
    const limited = await rateLimit.acp.newSession(isolation.workspace)
    await expect(rateLimit.acp.prompt(limited.sessionId, input)).rejects.toMatchObject({
      code: -32000, data: { status: 429 },
    })
    rateLimit.acp.close()
    await rateLimit.child.stop()

    const failing = start(await writeScenario([{ type: 'fault', mode: 'exit' }]), noopHandlers)
    await failing.acp.initialize()
    const exiting = await failing.acp.newSession(isolation.workspace)
    await expect(failing.acp.prompt(exiting.sessionId, input)).rejects.toBeInstanceOf(Error)
    await expect(failing.child.closed).resolves.toMatchObject({ code: 23, signal: null })
  })

  it('injects an invalid NDJSON line at the stdio boundary', async () => {
    const { child } = launch(await writeScenario([{ type: 'fault', mode: 'invalid_json' }]))
    const reader = createInterface({ input: child.stdout })
    const lines = reader[Symbol.asyncIterator]()
    const nextLine = async () => {
      const result = await lines.next()
      if (result.done) throw new Error('ACP 进程提前关闭 stdout')
      return result.value
    }
    const request = (id: number, method: string, params: unknown) => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    }
    try {
      request(1, 'initialize', { protocolVersion: 1 })
      expect(JSON.parse(await nextLine())).toMatchObject({ id: 1, result: { protocolVersion: 1 } })
      request(2, 'session/new', { cwd: isolation.workspace, mcpServers: [] })
      const updates = await Promise.all(Array.from({ length: 3 }, () => nextLine().then((line) => JSON.parse(line))))
      const opened = JSON.parse(await nextLine())
      const { sessionId } = opened.result as { sessionId: string }
      expect(updates).toEqual(['config_option_update', 'available_commands_update', 'session_info_update'].map((sessionUpdate) =>
        expect.objectContaining({ method: 'session/update', params: expect.objectContaining({ sessionId, update: expect.objectContaining({ sessionUpdate }) }) })))
      expect(opened).toMatchObject({
        id: 2, result: {
          sessionId,
          modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'plan' }] },
        },
      })
      request(3, 'session/set_mode', { sessionId, modeId: 'auto' })
      expect(JSON.parse(await nextLine())).toMatchObject({ id: 3, error: { code: -32602 } })
      request(4, 'session/prompt', { sessionId, prompt: input })
      expect(await nextLine()).toBe('fake-invalid-json')
      expect(JSON.parse(await nextLine())).toEqual({
        jsonrpc: '2.0', id: 4, result: { stopReason: 'end_turn' },
      })
    } finally {
      reader.close()
    }
  })

  it.each([
    { kind: 'allow_always', expected: { outcome: 'selected', optionId: 'opaque-choice' } },
    { kind: 'reject_always', expected: { outcome: 'cancelled' } },
  ])('validates $kind selections from actionable ACP requests', async ({ kind, expected }) => {
    const { acp } = start(await writeScenario([{
      type: 'permission',
      toolCall: { toolCallId: 'tool-1', kind: 'execute', title: null },
      options: [{ name: 'Choice', kind, optionId: 'opaque-choice' }],
      expect: expected,
    }]), {
      ...noopHandlers,
      async onPermission() { return { outcome: 'selected', optionId: 'opaque-choice' } },
    })
    await acp.initialize()
    const { sessionId } = await acp.newSession(isolation.workspace)
    expect(await acp.prompt(sessionId, input)).toEqual({ stopReason: 'end_turn' })
  })
})

describe('isolated server entry', () => {
  it('binds an available loopback port and exposes the health endpoint', async () => {
    const instance = await startIsolatedServer(isolation, 'http://127.0.0.1:9000')
    try {
      const response = await fetch(instance.url + '/health')
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ status: 'ok' })
      await expect(access(isolation.environment.HOME)).resolves.toBeUndefined()
      expect(await readdir(isolation.environment.PATH)).toEqual(['fake-agy'])
    } finally {
      await instance.stop()
    }
  })

  it.each([
    'https://127.0.0.1:9000', 'http://localhost:9000', 'http://127.0.0.1:65536',
    'http://127.0.0.1:9000@127.0.0.2', 'http://127.0.0.1:9000/path', 'http://127.0.0.1',
  ])('rejects unsupported APNs targets %s', (url) => {
    expect(() => validateLocalApnsUrl(url)).toThrow()
  })
})
