import { once } from 'node:events'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createIsolation } from '../../../tools/hachimi-ctl/src/isolated-process.ts'
import { startPlaywrightMcpFixture } from '../../../tools/hachimi-ctl/tests/support/playwright-mcp.ts'
import { chunk } from '../../../tools/hachimi-ctl/tests/support/workbench.ts'
import { createDesktopDaemonServer } from '../src/desktop-daemon/http-server.ts'
import { DesktopScopeController } from '../src/desktop-daemon/scope-controller.ts'
import { DesktopFileHandoff } from '../src/desktop-daemon/file-handoff.ts'
import { seatbeltWorkerArgs } from '../src/acp/scoped-executor.ts'
import { createExecutorServer } from '../src/acp/executor-server.ts'
import { desktopTarget } from '../src/services/desktop-lease.ts'
import { createGateway } from '../src/services/gateway.ts'
import type { Gateway } from '../src/services/gateway.ts'

const args = ['acp', '--sandbox']
const poll = { timeout: 4000 }

async function configureAgy(isolation: Awaited<ReturnType<typeof createIsolation>>, scenario: object) {
  const scenarioPath = join(isolation.root, 'scenario.json')
  const dumpPath = join(isolation.root, 'dump.json')
  const wireLog = join(isolation.root, 'wire.jsonl')
  const { executable, workspace: cwd, environment, gateDir } = isolation
  await writeFile(scenarioPath, JSON.stringify(scenario))
  await writeFile(executable, '#!' + process.execPath + '\n'
    + 'const allowed = ' + JSON.stringify([args, seatbeltWorkerArgs, ['acp']]) + '\n'
    + 'allowed.push([...allowed[1], "--gemini-dir", process.env.HOME + "/.gemini"])\n'
    + 'if (!allowed.some(a => JSON.stringify(a) === JSON.stringify(process.argv.slice(2)))) process.exit(2)\n'
    + 'Object.assign(process.env, ' + JSON.stringify({
      FAKE_AGY_SCENARIO: scenarioPath, FAKE_AGY_DUMP: dumpPath, FAKE_AGY_GATE_DIR: gateDir, FAKE_AGY_WIRE_LOG: wireLog,
    }) + ')\n'
    + 'await import(' + JSON.stringify(new URL('../../../tools/fake-agy/src/main.ts', import.meta.url).href) + ')\n')
  return {
    launch: { executable, args, cwd, environment },
    fakeAgy: { scenarioPath, dumpPath, gateDir, wireLog },
    async prompts() {
      return (await readFile(dumpPath + '.prompts', 'utf8')).trim().split('\n')
        .map((line) => JSON.parse(line) as { pid: number; sessionId: string; cwd: string })
    },
    async requests() {
      return (await readFile(wireLog, 'utf8')).trim().split('\n')
        .map((line) => JSON.parse(line) as { direction: string; line: string })
        .filter(({ direction }) => direction === 'in')
        .map(({ line }) => JSON.parse(line) as {
          method?: string; params?: { configId?: string; value?: string; mcpServers?: {
            name: string; url: string; headers: { name: string; value: string }[]
          }[] }
        })
    },
  }
}

async function runWorker(gateway: Gateway, localId: string, text: string, desktop = false) {
  const posted = gateway.workbench.post({ localId, text, desktop })
  expect(posted.turn).toBeDefined()
  const worker = () => gateway.workbench.tasks(10, 0).tasks.find((task) => task.parentTurnId === posted.turn?.id)
  await expect.poll(() => worker()?.executionStatus, poll).toMatch(/^(completed|failed|interrupted_unknown)$/u)
  const task = worker()
  expect(task?.executionStatus).toBe('completed')
  return task!
}

it.each(['direct', 'unix socket'] as const)('runs two %s desktop turns from the workspace with fresh ACP workers and browser grants', async (transport) => {
  const isolation = await createIsolation()
  const controller = new DesktopScopeController({ cdpEndpoint: 'http://127.0.0.1:9222',
    files: new DesktopFileHandoff({ stateDir: join(isolation.root, 'daemon') }) })
  const daemon = createDesktopDaemonServer({ controller })
  const upstream = await startPlaywrightMcpFixture({ format: 'json', control: daemon.server })
  const socketPath = transport === 'unix socket' ? join(isolation.root, 'worker.sock') : undefined
  let executorServer: ReturnType<typeof createExecutorServer> | undefined
  let gateway: Gateway | undefined
  try {
    const agy = await configureAgy(isolation, {
      steps: [chunk('Legacy reply')],
      variants: ['missing', 'browser'].map((report) => ({
        startsWith: 'Browse ' + report,
        steps: [
          { type: 'mcp_call', server: 'hachimi_desktop', name: 'browser_navigate', arguments: { url: 'http://example.test/' }, expect: '已打开测试网页' },
          chunk(' [可选报告](reports/' + report + '.md)'),
        ],
      })),
    })
    if (socketPath) {
      executorServer = createExecutorServer(agy.launch)
      executorServer.server.listen(socketPath)
      await once(executorServer.server, 'listening')
    }
    gateway = await createGateway({
      path: isolation.database, token: 'test-token', launch: { ...agy.launch, executorSocket: socketPath },
      desktop: desktopTarget('127.0.0.1:5901'), desktopVerified: true, desktopMcpUrl: upstream.url, isolated: true,
      localMode: !socketPath, localWorker: !socketPath, localAgyHome: isolation.environment.HOME,
    })
    const legacy = gateway.createSession('Legacy')
    async function runLegacy(target: Gateway, localId: string) {
      await target.postMessage(legacy.id, localId, 'Legacy turn')
      await expect.poll(() => target.messages(legacy.id, { afterSeq: 0, limit: 20 })
        ?.filter(({ text }) => text === 'Legacy reply').length, poll).toBe(localId === 'before' ? 1 : 2)
    }
    await runLegacy(gateway, 'before')
    await mkdir(join(isolation.workspace, 'reports'), { recursive: true })
    await writeFile(join(isolation.workspace, 'reports', 'browser.md'), 'Browser report')
    for (const localId of ['missing', 'browser']) {
      const task = await runWorker(gateway, localId, 'Browse ' + localId + ' in the browser', !socketPath)
      await expect(stat(join(isolation.workspace, 'reports', task.id))).rejects.toMatchObject({ code: 'ENOENT' })
      const prompt = (await agy.prompts()).at(-1)!
      expect(prompt.cwd).toBe(isolation.workspace)
      expect(() => process.kill(prompt.pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    }
    await runLegacy(gateway, 'after')
    const [before, first, second, after] = await agy.prompts()
    expect(after).toMatchObject({ pid: before?.pid, sessionId: before?.sessionId })
    expect(new Set([before?.pid, first?.pid, second?.pid]).size).toBe(3)
    expect(upstream.calls().map(({ name }) => name)).toEqual(['browser_navigate', 'browser_navigate'])
    expect(upstream.requests.filter(({ method }) => method === 'DELETE').map(({ session }) => session))
      .toEqual(['desktop-session-1', 'desktop-session-2', 'desktop-session-3', 'desktop-session-4'])
    const replies = gateway.workbench.bootstrap(20, 10).tailMessages.filter(({ text }) => text.startsWith('已打开测试网页'))
    expect(replies).toMatchObject([
      { text: '已打开测试网页 可选报告', attachments: [] },
      { text: expect.stringMatching(/^已打开测试网页 \[可选报告\]\(\/api\//u), attachments: [{ name: 'browser.md' }] },
    ])
    expect((await gateway.workbench.attachments.read(replies[1]!.attachments![0]!.id))?.bytes.toString()).toBe('Browser report')
    const servers = (await agy.requests()).filter(({ method }) => method === 'session/new')
      .flatMap(({ params }) => params?.mcpServers ?? [])
    expect(servers.map(({ name }) => name)).toEqual(['hachimi_desktop', 'hachimi_workbench', 'hachimi', 'hachimi_handback', 'hachimi_desktop', 'hachimi_workbench', 'hachimi', 'hachimi_handback'])
    expect(new Set(servers.map(({ headers }) => headers[0]?.value)).size).toBe(8)
    for (const { url, headers } of servers) {
      const result = await fetch(url, { method: 'POST', headers: Object.fromEntries(headers.map(({ name, value }) => [name, value])) })
      expect(result.status).toBe(401)
      await result.body?.cancel()
    }
  } finally {
    await gateway?.close()
    if (executorServer) {
      const closed = once(executorServer.server, 'close')
      executorServer.close()
      await closed
    }
    await upstream.close()
    await daemon.close()
    await controller.close()
    await isolation.cleanup()
  }
}, 15000)

it('switches from Gemini low to Claude using the model reply before applying thought level', async () => {
  const isolation = await createIsolation()
  let gateway: Gateway | undefined
  try {
    const agy = await configureAgy(isolation, { steps: [chunk('Model reply')] })
    gateway = await createGateway({
      path: isolation.database, token: 'test-token',
      launch: { ...agy.launch, fakeAgy: agy.fakeAgy, defaultModel: 'gemini-3.8-flash' }, isolated: true, agyAuth: { direct: true },
    })
    const capabilities = await gateway.workbenchCapabilities()
    expect(capabilities.modelConfig?.currentValue).toBe('gemini-4-hydrogen')
    expect(capabilities.thoughtLevelConfig).toBeNull()
    expect(gateway.workbench.config().model).toBe('gemini-3.8-flash')
    expect(gateway.workbench.bootstrap(20, 10).tailMessages).toEqual([])
    await runWorker(gateway, 'initial', 'Set baseline')
    gateway.workbench.patchConfig({ thoughtLevel: 'low' })
    await runWorker(gateway, 'gemini', 'Run Gemini')
    expect(gateway.workbench.config()).toMatchObject({
      model: 'gemini-3.8-flash', thoughtLevel: 'low', routingMode: 'pinned',
      thoughtLevelConfig: { configId: 'thinking-mode' },
    })
    gateway.workbench.patchConfig({ model: 'claude-sonnet-4-6' })
    await runWorker(gateway, 'claude', 'Run Claude')
    expect(gateway.workbench.config()).toMatchObject({
      routingMode: 'pinned', model: 'claude-sonnet-4-6', thoughtLevel: null, thoughtLevelConfig: null,
      modelConfig: { currentValue: 'gemini-4-hydrogen' },
    })
    expect((await agy.requests()).filter(({ method }) => method === 'session/set_config_option')
      .map(({ params }) => [params?.configId, params?.value]).slice(-3)).toEqual([
      ['model', 'gemini-3.8-flash'], ['thinking-mode', 'low'], ['model', 'claude-sonnet-4-6'],
    ])
  } finally {
    await gateway?.close()
    await isolation.cleanup()
  }
}, 15000)
