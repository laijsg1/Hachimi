import { once } from 'node:events'
import { randomBytes, randomUUID } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { appOauthStartSchema, composioAccountSchema, memoryStateSchema, v2CapabilitiesSchema } from '@hachimi/protocol'
import { build } from 'vite'
import { expect, it } from 'vitest'
import { runIsolatedCommand } from '../src/isolated-process.ts'
import { composioBrokerFixture } from './support/composio-broker.ts'
import { threadApi } from './support/task-threads.ts'
import { chunk, workbenchFixture } from './support/workbench.ts'

const root = fileURLToPath(new URL('../../..', import.meta.url))
const entry = new URL('../../../apps/desktop/dist/gateway/apps/server/src/http/main.mjs', import.meta.url)
const scenario = new URL('../fixtures/browser-timeline.json', import.meta.url)
const fakeAgy = new URL('../../fake-agy/src/main.ts', import.meta.url)

async function requireBundle() {
  await access(entry).catch(async (error: unknown) => {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    const build = await runIsolatedCommand('pnpm', ['build:desktop-gateway'], { cwd: root, env: process.env })
    if (build.exitCode !== 0) throw new Error(build.errors || build.output)
    await access(entry)
  })
}

it('starts the bundled desktop gateway, provisions local ACP, seals a report and shuts down', async () => {
  await requireBundle()
  const fixture = await workbenchFixture()
  try {
    const { workspace, root: scratch } = fixture.isolation
    const data = join(scratch, 'data')
    await mkdir(data)
    fixture.isolation.database = join(data, 'hachimi.sqlite')
    const home = join(scratch, 'local-agy-home')
    fixture.isolation.executable += '.mjs'
    await fixtureExecutable(fixture.isolation.executable, JSON.parse(await readFile(scenario, 'utf8')))
    const instance = await fixture.start(undefined, {
      serverEntry: entry, isolated: false, fakeAgy: undefined, localMode: true,
      localAgyHome: home, requireAgyProfile: true, heartbeat: false,
    })

    expect(instance.ready).toEqual({ host: '127.0.0.1', port: instance.port })
    const health = await fetch(instance.url + '/health')
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ status: 'ok' })
    await expect(readFile(join(home, '.gemini/config/agents/hachimi-workbench.md'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(data, 'workbench-home/.gemini/config/agents/hachimi-workbench.md'), 'utf8'))
      .toBe(await readFile(join(root, 'deploy/hachimi-workbench.md'), 'utf8'))
    const bundledDeploy = new URL('../../../apps/desktop/dist/gateway/deploy/', import.meta.url)
    for (const gate of ['hachimi-router-gate.mjs', 'hachimi-workbench-gate.mjs']) {
      expect(await readFile(new URL(gate, bundledDeploy), 'utf8')).toBe(await readFile(join(root, 'deploy', gate), 'utf8'))
    }
    expect(await readFile(join(data, 'workbench-home/.gemini/config/hooks.json'), 'utf8')).toContain(fileURLToPath(new URL('hachimi-workbench-gate.mjs', bundledDeploy)))
    expect(JSON.parse(await readFile(join(home, '.gemini/antigravity-cli/settings.json'), 'utf8')))
      .toMatchObject({ toolPermission: 'proceed-in-sandbox' })
    const capabilities = await fixture.api('v2/capabilities')
    expect(capabilities.status).toBe(200)
    const parsedCapabilities = v2CapabilitiesSchema.parse(await capabilities.json())
    expect(parsedCapabilities.attachmentsEnabled).toBe(true)
    expect(parsedCapabilities.physicalWorkerSlots).toBeGreaterThanOrEqual(2)

    const { turn } = await fixture.send('bundled-report', '生成调研报告')
    await expect.poll(async () => (await fixture.workerFor(turn.id)).executionStatus, { timeout: 8000 }).toBe('completed')
    const worker = await fixture.workerFor(turn.id)
    const result = (await fixture.bootstrap()).tailMessages.find((message) => message.kind === 'worker_result' && message.turnId === worker.id)
    expect(result?.attachments).toHaveLength(1)
    const report = result?.attachments[0]
    if (!report) throw new Error('Sealed report is missing')
    expect(report).toMatchObject({ name: 'summary.md', url: '/api/attachments/' + report.id })
    expect(result?.text).toContain('(' + report.url + ')')
    const bytes = await readFile(join(workspace, 'reports', worker.id, report.name))
    expect(bytes.toString('utf8')).toBe('# 调研报告\n\n- 已核对两份资料。\n')
    expect((await fetch(instance.url + report.url)).status).toBe(401)
    const download = await fetch(instance.url + report.url, { headers: fixture.headers })
    expect(download.status).toBe(200)
    expect(Buffer.from(await download.arrayBuffer())).toEqual(bytes)

    await instance.stop('SIGTERM', 5000)
    expect(await instance.exited).toEqual({ code: 0, signal: null })
  } finally {
    await fixture.close()
  }
}, 30000)

async function fixtureExecutable(executable: string, spec: object, diagnostics?: string) {
  const output = await build({
    root, configFile: false, ssr: { noExternal: true },
    build: { ssr: true, write: false, target: 'node24', minify: false,
      rolldownOptions: { input: fileURLToPath(fakeAgy), output: { codeSplitting: false } } },
  })
  if (!('output' in output)) throw new Error('Expected single fake-agy bundle')
  const file = output.output.find((item) => item.type === 'chunk')
  if (!file || file.type !== 'chunk') throw new Error('fake-agy executable was not built')
  const prelude = 'process.env.FAKE_AGY_SCENARIO_JSON = ' + JSON.stringify(JSON.stringify(spec)) + '\n'
    + (diagnostics ? 'if (!process.cwd().endsWith("/router-empty")) process.env.FAKE_AGY_WIRE_LOG = ' + JSON.stringify(diagnostics) + '\n' : '')
  await writeFile(executable, '#!' + process.execPath + '\n' + prelude + file.code.replace(/^#![^\n]*\n/u, ''), { mode: 0o700 })
}

it.skipIf(process.platform !== 'darwin')('boots the bundled gateway with desktop defaults and activates Router, memory, OAuth and external Git tasks', async () => {
  await requireBundle()
  const fixture = await workbenchFixture()
  const external = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-default-external-')))
  const broker = await composioBrokerFixture()
  const blockedSocket = createServer((socket) => socket.destroy())
  try {
    const { root: scratch, workspace, environment } = fixture.isolation
    const home = await realpath(environment.HOME)
    const data = await realpath(await mkdir(join(scratch, 'data'), { recursive: true }) ?? join(scratch, 'data'))
    const keys = join(data, 'vault.keys.json')
    const socketPath = join(data, 'private.sock')
    blockedSocket.listen(socketPath)
    await once(blockedSocket, 'listening')
    const executable = join(scratch, 'agy.mjs')
    const diagnosticWire = join(external, 'project-wire.ndjson')
    const repo = join(external, 'repo')
    const worktree = join(external, 'repo-adjacent')
    const branch = 'wave/' + randomUUID().slice(0, 8)
    const marker = 'external-project-' + randomUUID()
    const fact = 'Remember my project marker ' + randomUUID()
    const routerReply = 'Router direct reply ' + randomUUID()
    const title = '外部项目调研'
    await mkdir(repo)
    await writeFile(join(repo, 'project.txt'), marker)
    await writeFile(keys, JSON.stringify({ currentKeyId: 'fixture', keys: { fixture: randomBytes(32).toString('base64') } }), { mode: 0o600 })
    for (const args of [['init', '-b', 'main'], ['add', 'project.txt'],
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'init']]) {
      const result = await runIsolatedCommand('/usr/bin/git', args, { cwd: repo, env: { HOME: home, PATH: '/usr/bin:/bin' } })
      expect(result.exitCode, result.errors).toBe(0)
    }
    await fixtureExecutable(executable, { steps: [], variants: [
      { channel: 'router', startsWith: fact, steps: [chunk(routerReply)] },
      { channel: 'memory_triage', startsWith: fact, steps: [{ type: 'memory_reply', decision: 'distill' }] },
      { channel: 'memory_extract', startsWith: fact, steps: [{ type: 'memory_reply', operations: [
        { op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'project.marker', content: fact },
      ] }] },
      { channel: 'thread_title', steps: [chunk('```json\n' + JSON.stringify({ title, statusLabel: null }) + '\n```')] },
      { channel: 'worker', startsWith: 'Inspect the repo', steps: [chunk('Ready to create the adjacent worktree')] },
      { channel: 'worker', startsWith: 'Create the adjacent worktree', steps: [
        { type: 'project_probe', worktree: '../repo-adjacent', branch, checkNode: true,
          blocked: [keys, '/System/Volumes/Data' + keys, join(data, 'hachimi.sqlite')], report: marker, socket: socketPath },
      ] },
    ] }, diagnosticWire)

    let output = ''
    const instance = await fixture.startGateway(fileURLToPath(entry), {
      HOME: home, PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
      HACHIMI_LOCAL_MODE: '1', HACHIMI_PORT: '0', HACHIMI_BIND_HOST: '127.0.0.1', HACHIMI_ALLOW_LAN: '0',
      HACHIMI_DATABASE: join(data, 'hachimi.sqlite'), HACHIMI_DATA_DIR: data, HACHIMI_VAULT_KEYS_PATH: keys,
      HACHIMI_WORKSPACE: workspace, HACHIMI_AGY: executable, HACHIMI_COMPOSIO_BROKER_URL: broker.url,
      HACHIMI_VAULT_OPS_TOKEN: randomBytes(32).toString('hex'),
      HACHIMI_WORKBENCH_ATTACHMENTS_VERIFIED: 'true',
    }, (text) => { output += text })
    const capabilities = async () => v2CapabilitiesSchema.parse(await (await fixture.api('v2/capabilities')).json())
    expect(await capabilities()).toMatchObject({ routerModelCoordinationEnabled: false, memoryEnabled: true })
    await writeFile(join(home, '.gemini/antigravity-cli/antigravity-oauth-token'), 'fixture-signed-in', { mode: 0o600 })
    expect(await capabilities(), output).toMatchObject({ routerModelCoordinationEnabled: true, memoryEnabled: true })

    const created = await fixture.api('apps/composio/accounts', 'POST', { toolkit: 'github', label: 'Local OAuth' })
    expect(created.status).toBe(201)
    const account = composioAccountSchema.parse(await created.json())
    const started = await fixture.api('apps/composio/accounts/' + account.id + '/connect', 'POST')
    const startBody = await started.json()
    expect(started.status, JSON.stringify(startBody)).toBe(200)
    const authorization = appOauthStartSchema.parse(startBody)
    expect(new URL(authorization.authorizeUrl).protocol).toBe('https:')
    const callback = broker.callback(authorization.authorizeUrl)
    expect(callback.origin + callback.pathname).toBe(instance.url + '/mcp-oauth/callback')
    expect((await fetch(callback)).status).toBe(200)

    const { turn: routerTurn } = await fixture.send('default-router', fact)
    await expect.poll(async () => {
      const { tailMessages } = await fixture.bootstrap()
      const tasks = await fixture.tasks()
      const settled = tasks.some(({ id, executionStatus }) => id === routerTurn.id && executionStatus === 'completed')
      return settled && tailMessages.some(({ text }) => text === routerReply) ? true : output + JSON.stringify({
        messages: tailMessages.map(({ text }) => text),
        tasks: tasks.map(({ executionStatus, source, reason }) => ({ executionStatus, source, reason })),
      })
    }, { timeout: 12000 }).toBe(true)
    expect((await fixture.api('memory/consolidate', 'POST')).status).toBe(200)
    await expect.poll(async () => {
      const memory = memoryStateSchema.parse(await (await fixture.api('memory?format=items')).json())
      return memory.items.some(({ content }) => content === fact) ? true : output
    }, { timeout: 12000 }).toBe(true)

    const threads = threadApi(fixture)
    const opened = await threads.create({ localId: 'first-project-turn', text: 'Inspect the repo', cwd: repo })
    expect(opened.taskThread).toMatchObject({ cwd: repo, branchLabel: 'main' })
    const { sessionId } = opened.taskThread
    await expect.poll(async () => (await threads.bootstrap(sessionId)).taskThread, { timeout: 12000 }).toMatchObject({ title, status: 'completed' })
    await threads.send(sessionId, 'second-project-turn', 'Create the adjacent worktree')
    await expect.poll(async () => {
      const thread = (await threads.bootstrap(sessionId)).taskThread
      if (thread.status === 'failed') throw new Error(output + await readFile(diagnosticWire, 'utf8').then((wire) =>
        wire.split('\n').filter((line) => line.includes('Project fixture:')).join('\n'), () => ''))
      return thread
    }, { timeout: 12000 }).toMatchObject({ cwd: worktree, branchLabel: branch, status: 'completed' })
    expect(await readFile(join(worktree, 'thread.txt'), 'utf8')).toBe(marker)
  } finally {
    if (blockedSocket.listening) {
      const closed = once(blockedSocket, 'close')
      blockedSocket.close()
      await closed
    }
    await Promise.all([fixture.close(), broker.close(), rm(external, { recursive: true, force: true })])
  }
}, 60000)
