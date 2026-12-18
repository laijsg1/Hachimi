import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, realpathSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, readlink, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addAbortListener, once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { runIsolatedCommand } from '../../../tools/hachimi-ctl/src/isolated-process.ts'
import { toolHooksConfig } from '../src/acp/tool-hooks.ts'
import { agyCliDir, routerTokenName } from '../src/acp/router-credentials.ts'
import { nodeRuntimeLibraryPaths, projectSeatbeltProfile } from '../src/acp/project-seatbelt.ts'
import { macRouterProfile, routerAgentDefinition, routerGatePath } from '../src/acp/router-profile.ts'
import { connectorServerName } from '../src/services/broker-tools.ts'
import { launchAcpProcess, stopLiveProcessGroup, stopSupervisorGroup } from '../src/acp/process-launcher.ts'

const routerTools = ['list_workers', 'recall_context', 'dispatch_worker', 'stop_worker', 'steer_worker', 'append_worker', 'open_task_thread', 'read_task_thread', 'reply_task_thread', 'memory']
  .map((name) => 'mcp_hachimi_coord_' + name)
const workerTools = [
  'read_file', 'list_dir', 'grep_search', 'find_by_name', 'write_file', 'edit_file', 'run_command', 'search_web', 'read_url_content',
  'send_message', 'manage_subagents',
  'mcp_hachimi_memory_memory', 'mcp_hachimi_recall_context', 'mcp_hachimi_workbench_list_automation', 'mcp_hachimi_c_6aa6c6cfda23_cloud-fetch-v3',
  'mcp_hachimi_desktop_eabba221_browser_tool', 'mcp_hachimi_handback_handback_to_router',
]
const denied = ['list_resources', 'read_resource', 'list_directory', 'view_file', 'manage_task', 'swarm', 'define_subagent',
  'run_workflow', 'schedule', 'ask_question']
const payload = (name: string, hookEventName = 'PreToolUse', args: unknown = { path: 'fixture-private-path' }) => JSON.stringify({
  hookEventName, toolCall: { name, ...(args !== undefined && { args }) }, lastUserInput: 'fixture-private-input',
})

it('reports a denied process-group cleanup through the exited child', async () => {
  // Darwin explicitly tolerates EPERM when cleaning up an already exited group.
  const denied = Object.assign(new Error('group cleanup denied'), { code: 'EACCES' })
  const kill = vi.spyOn(process, 'kill').mockImplementationOnce(() => { throw denied })
  try {
    const child = launchAcpProcess({ executable: process.execPath, args: ['-e', ''], cwd: process.cwd() }, true)
    await expect(child.closed).resolves.toMatchObject({ code: 0, error: denied })
    expect(kill).toHaveBeenCalledWith(expect.any(Number), 'SIGKILL')
  } finally { kill.mockRestore() }
})

it('falls back to child.kill on live stop() EPERM and surfaces failure if child stays alive', async () => {
  const denied = Object.assign(new Error('group kill denied'), { code: 'EPERM' })
  const kill = vi.spyOn(process, 'kill')
  const child = launchAcpProcess({ executable: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: process.cwd() }, true)
  try {
    kill.mockImplementation((pid, sig) => {
      if (typeof pid === 'number' && pid < 0 && sig === 'SIGKILL') throw denied
      return true
    })
    await expect(child.stop()).resolves.toBeUndefined()
    const closed = await child.closed
    expect(closed.signal).toBe('SIGKILL')
  } finally {
    kill.mockRestore()
    await child.stop().catch(() => undefined)
  }

  const killStubborn = vi.spyOn(process, 'kill').mockImplementation((pid, sig) => {
    if (typeof pid === 'number' && pid < 0 && sig === 'SIGKILL') throw denied
    return true
  })
  try {
    const stuckLive = { pid: 999999, exitCode: null, signalCode: null, kill: vi.fn(() => false) }
    expect(() => stopLiveProcessGroup(stuckLive)).toThrow('group kill denied')
    expect(stuckLive.kill).toHaveBeenCalledWith('SIGKILL')

    const alreadyExited = { pid: 999999, exitCode: 0, signalCode: null, kill: vi.fn(() => true) }
    expect(() => stopLiveProcessGroup(alreadyExited)).not.toThrow()
    expect(alreadyExited.kill).not.toHaveBeenCalled()
  } finally {
    killStubborn.mockRestore()
  }

  // Supervisor exit/disconnect best-effort cleanup never throws uncaught errors on EPERM.
  const killSup = vi.spyOn(process, 'kill').mockImplementation(() => { throw denied })
  try {
    const liveSup = { pid: 999999, exitCode: null, signalCode: null, kill: vi.fn(() => { throw denied }) }
    expect(() => stopSupervisorGroup(liveSup)).not.toThrow()
    expect(liveSup.kill).toHaveBeenCalledWith('SIGKILL')

    const exitedSup = { pid: 999999, exitCode: 0, signalCode: null, kill: vi.fn(() => true) }
    expect(() => stopSupervisorGroup(exitedSup)).not.toThrow()
    expect(exitedSup.kill).not.toHaveBeenCalled()
  } finally {
    killSup.mockRestore()
  }
})

async function runGate(role: string, input?: string | Buffer) {
  const path = fileURLToPath(new URL('../../../deploy/hachimi-' + role.toLowerCase() + '-gate.mjs', import.meta.url))
  const child = launchAcpProcess({ executable: process.execPath, args: [path], cwd: process.cwd(), environment: {} }, true)
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
  child.stdin.on('error', () => undefined)
  if (input !== undefined) child.stdin.end(input)
  const timeout = addAbortListener(AbortSignal.timeout(4500), () => { void child.stop() })
  try {
    return { code: (await child.closed).code, stdout, stderr }
  } finally {
    timeout[Symbol.dispose]()
    await child.stop()
  }
}

const routerDenyReason = 'Tool disabled in Hachimi Router; use hachimi_coord tools or reply directly.'
const result = (role: string, allowed = false) => ({
  code: 0, stderr: '',
  stdout: allowed
    ? '{"decision":"allow"}\n'
    : '{"decision":"deny","reason":"' + (role === 'Router' ? routerDenyReason : 'Tool disabled in Hachimi ' + role) + '"}\n',
})

it('allows exactly the canonical Router coordination tools', async () => {
  for (const name of [...routerTools, 'mcp_hachimi_coord_1a2b3c4d_list_workers', 'mcp_hachimi_coord_0bcf4a16_stop_worker']) {
    expect(await runGate('Router', payload(name))).toEqual(result('Router', true))
  }
  for (const name of [...workerTools, ...denied, 'invoke_subagent', 'list_workers', 'hachimi_coord_list_workers',
    'mcp_hachimi_coord.list_workers', 'mcp_hachimi_coord_1a2b3c4d5_list_workers', 'mcp_hachimi_coord_mount_desktop',
    'mcp_hachimi_coord_list_workers\n']) {
    expect(await runGate('Router', payload(name))).toEqual(result('Router'))
  }
  expect(await runGate('Router', payload('invoke_subagent', 'PreToolUse', { TypeName: 'self', Workspace: 'inherit' }))).toEqual(result('Router'))
}, 15000)

it('allows the nine native Workbench tools, scoped subagent tools and broker namespace only', async () => {
  for (const name of workerTools) expect(await runGate('Workbench', payload(name))).toEqual(result('Workbench', true))
  for (const args of [
    { TypeName: 'self' },
    { TypeName: 'research' },
    { TypeName: 'self', Workspace: 'inherit', Model: 'flash', Prompt: 'run tests' },
    { TypeName: 'research', Workspace: 'inherit' },
  ]) {
    expect(await runGate('Workbench', payload('invoke_subagent', 'PreToolUse', args))).toEqual(result('Workbench', true))
  }
  for (const args of [
    undefined,
    null,
    [],
    'self',
    {},
    { path: 'fixture-private-path' },
    { TypeName: 'browser' },
    { TypeName: 'image-generator' },
    { TypeName: 'custom' },
    { TypeName: 'self', Workspace: 'branch' },
    { TypeName: 'self', Workspace: 'share' },
    { TypeName: 'research', Workspace: 'branch' },
    { TypeName: 'self', Workspace: null },
  ]) {
    expect(await runGate('Workbench', payload('invoke_subagent', 'PreToolUse', args))).toEqual(result('Workbench'))
  }
  const duplicateType = payload('invoke_subagent', 'PreToolUse', { TypeName: 'self' }).replace('"TypeName":"self"', '"TypeName":"self","TypeName":"browser"')
  expect(await runGate('Workbench', duplicateType)).toEqual(result('Workbench'))
  for (const name of [...routerTools, ...denied, 'mcp_hachimi_coord_future_tool', 'mcp_hachimi_coord_0bcf4a16_stop_worker', 'hachimi_fetch_example',
    'mcp_hachimi.fetch_example', 'mcp_hachimi_fetch_example\n']) {
    expect(await runGate('Workbench', payload(name))).toEqual(result('Workbench'))
  }
  for (const args of [
    { ServerName: 'hachimi_workbench', ToolName: 'list_mcp_servers', Arguments: {} },
    { ServerName: 'hachimi', ToolName: 'recall_context', Arguments: {} },
    { ServerName: 'hachimi_1a2b3c4d', ToolName: 'recall_context' },
    { ServerName: 'hachimi_desktop_eabba221', ToolName: 'browser_tool' },
    { ServerName: 'hachimi_handback', ToolName: 'handback_to_router' },
    { ServerName: 'hachimi_c_6aa6c6cfda23', ToolName: 'cloud-fetch-v3' },
  ]) {
    expect(await runGate('Workbench', payload('call_mcp_tool', 'PreToolUse', args))).toEqual(result('Workbench', true))
  }
  for (const args of [
    undefined,
    null,
    [],
    { ServerName: 'hachimi_coord', ToolName: 'dispatch_worker' },
    { ServerName: 'hachimi_coord_1a2b3c4d', ToolName: 'list_workers' },
    { ServerName: 'evil', ToolName: 'tool' },
    { ServerName: 'hachimi', ToolName: 'other' },
    { ServerName: 'hachimi_workbench', ToolName: '../bad' },
    { ServerName: 'hachimi_workbench', ToolName: 42 },
  ]) {
    expect(await runGate('Workbench', payload('call_mcp_tool', 'PreToolUse', args))).toEqual(result('Workbench'))
  }
}, 15000)

it.each([['Router', routerTools[0]!], ['Workbench', workerTools[0]!]])(
  '%s rejects invalid, ambiguous and oversized input without leaking it', async (role, name) => {
    const valid = payload(name)
    const badUtf8 = Buffer.concat([Buffer.from(valid.slice(0, -1) + ',"invalid":"'), Buffer.from([0xc3, 0x28]), Buffer.from('"}')])
    const duplicate = valid.replace('"name":', '"na\\u006de":"wrong","name":')
    const inputs = ['', '{', 'null', '1', '[{}]', valid + '\n{}', duplicate, badUtf8, payload(name, 'PostToolUse'),
      JSON.stringify({ toolCall: { name } }), JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { name: 1 } })]
    for (const input of inputs) expect(await runGate(role, input)).toEqual(result(role))
    expect(await runGate(role, valid.padEnd(262_144))).toEqual(result(role, true))
    expect(await runGate(role, valid.padEnd(262_145))).toEqual(result(role))
  },
)

it('returns explicit denial when either gate is left waiting for stdin', async () => {
  const roles = ['Router', 'Workbench']
  const outcomes = await Promise.all(roles.map((role) => runGate(role)))
  expect(outcomes).toEqual(roles.map((role) => result(role)))
}, 6500)

it.skipIf(process.platform !== 'darwin')('mounts the native Router hook at login without rebuilding the boundary', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'native-router-gate-')))
  const sourceHome = join(directory, 'source-home')
  const cli = agyCliDir(sourceHome)
  await mkdir(cli, { recursive: true })
  try {
    const router = await macRouterProfile({ executable: process.execPath, dataDir: directory, sourceHome, port: 18791, proxyKey: 'fixture' })
    try {
      expect(router.available()).toBe(false)
      await writeFile(join(cli, routerTokenName), 'synthetic-oauth-state', { mode: 0o600 })
      expect(router.available()).toBe(true)
      const launch = await router.prepare()
      const hooks = JSON.parse(await readFile(join(launch.home!, '.gemini/config/hooks.json'), 'utf8'))
      expect(hooks).toMatchObject({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: expect.stringContaining(routerGatePath()) }] }] } })
      expect(launch.args).not.toContain('--sandbox')
      expect(launch.args).toContain('--agent')
      expect(launch.args).toContain('hachimi-router')
      const routerProfile = await readFile(join(launch.home!, '.gemini/config/agents/hachimi-router.md'), 'utf8')
      expect(routerProfile).toBe(routerAgentDefinition())
      expect(routerProfile).toContain('excludeDefaultComponents: true')
      expect(routerProfile).toContain('tools: []')
      expect(routerProfile.endsWith('\n---\n')).toBe(true)
      const zeroToolProfile = await readFile(join(launch.home!, '.gemini/config/agents/hachimi-zero-tool.md'), 'utf8')
      expect(zeroToolProfile).toContain('excludeDefaultComponents: true')
      expect(zeroToolProfile).toContain('tools: []')
      expect(zeroToolProfile.endsWith('\n---\n')).toBe(true)
      await router.cleanup()
      const zeroLaunch = await router.prepare(undefined, 'zero_tool')
      expect(zeroLaunch.args).not.toContain('--sandbox')
      expect(zeroLaunch.args).toContain('--agent')
      expect(zeroLaunch.args).toContain('hachimi-zero-tool')
      await router.cleanup()

      // Concurrent coord + zero_tool homes: cleaning up homeB leaves homeA intact and available() === true.
      const homeA = join(directory, 'home-a')
      const homeB = join(directory, 'home-b')
      await mkdir(homeA, { mode: 0o700 })
      await mkdir(homeB, { mode: 0o700 })
      const launchA = await router.prepare(homeA, 'coord')
      const launchB = await router.prepare(homeB, 'zero_tool')
      expect(launchA.home).toBe(homeA)
      expect(launchB.home).toBe(homeB)
      expect(router.available()).toBe(true)
      await router.cleanup(homeB)
      await rm(homeB, { recursive: true, force: true })
      expect(router.available()).toBe(true)
      expect(await readFile(join(homeA, 'router.sb'), 'utf8')).toContain(homeA)
      await router.cleanup(homeA)
    } finally { await router.cleanup() }
    await rm(join(cli, routerTokenName))
    await mkdir(join(sourceHome, 'Library/Keychains'), { recursive: true })
    await mkdir(join(sourceHome, 'Library/Preferences'), { recursive: true })
    const keychainRouter = await macRouterProfile({ executable: process.execPath, dataDir: directory, sourceHome, port: 18791, proxyKey: 'fixture' })
    try {
      expect(keychainRouter.available()).toBe(false)
      const jetskiState = join(cli, 'jetski_state.pbtxt')
      await writeFile(jetskiState, '', { mode: 0o600 })
      expect(keychainRouter.available()).toBe(false)
      await writeFile(jetskiState, 'account_id: "signed-in"\n', { mode: 0o600 })
      expect(keychainRouter.available()).toBe(true)
      const launch = await keychainRouter.prepare()
      expect(await readlink(join(launch.home!, 'Library/Keychains'))).toBe(join(sourceHome, 'Library/Keychains'))
      expect(await readlink(join(launch.home!, 'Library/Preferences'))).toBe(join(sourceHome, 'Library/Preferences'))
    } finally { await keychainRouter.cleanup() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

it('fake-agy executes the configured hook before forwarding each MCP tool', async () => {
  const dynamic = 'cloud-read-' + randomUUID().slice(0, 8)
  const executed: string[] = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (method === 'notifications/initialized') return response.writeHead(204).end()
    if (method === 'tools/call') executed.push(params.name)
    const result = method === 'initialize' ? { protocolVersion: '2025-06-18' }
      : method === 'tools/list' ? { tools: ['GMAIL_FETCH_EMAILS', dynamic].map((name) => ({ name })) }
        : { content: [{ text: 'called' }] }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const directory = await mkdtemp(join(tmpdir(), 'native-fake-hook-'))
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('MCP did not bind')
    const config = join(directory, '.gemini/config')
    await mkdir(config, { recursive: true })
    const gate = fileURLToPath(new URL('../../../deploy/hachimi-workbench-gate.mjs', import.meta.url))
    await writeFile(join(config, 'hooks.json'), toolHooksConfig(process.execPath, gate))
    const fakeMcp = new URL('../../../tools/fake-agy/src/mcp.ts', import.meta.url).href
    const result = await runIsolatedCommand(process.execPath, ['--input-type=module', '-e', `
      import { mcpCall, mountMcp } from ${JSON.stringify(fakeMcp)}
      const base = { type: 'http', url: process.argv[1], headers: [] }
      const signal = AbortSignal.timeout(3500)
      const account = process.argv[3]
      const mount = await mountMcp([{ ...base, name: account }, { ...base, name: 'hachimi_coord' }], 'session')
      for (const [server, name] of [[account, 'GMAIL_FETCH_EMAILS'], [account, process.argv[2]], ['hachimi_coord', process.argv[2]]]) {
        console.log(await mount.call(mcpCall.parse({ type: 'mcp_call', server, name }), signal))
      }
    `, 'http://127.0.0.1:' + address.port + '/mcp', dynamic, connectorServerName(randomUUID())], { cwd: directory, env: { HOME: directory } })
    expect(result.exitCode, result.errors).toBe(0)
    expect(result.output.split('\n')).toEqual(['called', 'called', 'tool_hook_denied'])
    expect(executed).toEqual(['GMAIL_FETCH_EMAILS', dynamic])
  } finally {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
    await rm(directory, { recursive: true, force: true })
  }
})

it('collects node runtime library paths and keeps readOnlyRuntime out of process-exec in projectSeatbeltProfile', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'node-runtime-libs-')))
  try {
    const prefix = join(root, 'homebrew')
    const bin = join(prefix, 'Cellar', 'node', '25.0.0', 'bin')
    await Promise.all([
      mkdir(bin, { recursive: true }),
      mkdir(join(prefix, 'opt'), { recursive: true }),
      mkdir(join(prefix, 'lib'), { recursive: true }),
    ])
    const libs = nodeRuntimeLibraryPaths(join(bin, 'node'))
    expect(libs).toContain(join(prefix, 'Cellar', 'node', '25.0.0', 'lib'))
    expect(libs).toContain(join(prefix, 'opt'))
    expect(libs).toContain(join(prefix, 'Cellar'))
    expect(libs).toContain(join(prefix, 'lib'))
    expect(libs).not.toContain(join(prefix, 'Frameworks'))
    expect(new Set(libs).size).toBe(libs.length)

    const profile = projectSeatbeltProfile({
      home: join(root, 'home'),
      executable: '/usr/bin/true',
      roots: [join(root, 'workspace')],
      runtime: [join(root, 'bin-runtime')],
      readOnlyRuntime: [join(prefix, 'opt'), join(prefix, 'Cellar')],
      protectedPaths: [join(root, 'protected')],
      reports: join(root, 'reports'),
      report: join(root, 'reports', 'run-1'),
      deniedPorts: [],
    })
    const execLine = profile.split('\n').find((line) => line.startsWith('(allow process-exec '))!
    const readLine = profile.split('\n').find((line) => line.startsWith('(allow file-read* (subpath '))!
    const metaLine = profile.split('\n').find((line) => line.startsWith('(allow file-read-metadata '))!
    expect(execLine).not.toContain(join(prefix, 'opt'))
    expect(execLine).not.toContain(join(prefix, 'Cellar'))
    expect(readLine).toContain('(subpath ' + JSON.stringify(join(prefix, 'opt')) + ')')
    expect(readLine).toContain('(subpath ' + JSON.stringify(join(prefix, 'Cellar')) + ')')
    expect(metaLine).toContain('(literal ' + JSON.stringify(prefix) + ')')
    expect(profile).toContain('(deny file-read* file-write*')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it.skipIf(process.platform !== 'darwin')('runs the Node workbench gate under projectSeatbeltProfile with readOnlyRuntime', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'worker-seatbelt-node-')))
  try {
    const home = join(root, 'home')
    const cwd = join(root, 'workspace')
    const reports = join(cwd, 'reports')
    const report = join(reports, 'run-1')
    const policy = join(root, 'worker.sb')
    const node = realpathSync(process.execPath)
    const gate = realpathSync(fileURLToPath(new URL('../../../deploy/hachimi-workbench-gate.mjs', import.meta.url)))
    await Promise.all([mkdir(home, { mode: 0o700 }), mkdir(report, { recursive: true, mode: 0o750 })])
    await writeFile(policy, projectSeatbeltProfile({
      home, executable: '/usr/bin/true', roots: [cwd], runtime: [node, gate],
      readOnlyRuntime: nodeRuntimeLibraryPaths(node).filter((path) => existsSync(path)),
      protectedPaths: [], reports, report, deniedPorts: [],
    }), { mode: 0o400 })
    const child = launchAcpProcess({ executable: node, args: [gate], cwd, home, seatbeltProfile: policy, projectWorker: true }, true)
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
    child.stdin.end(payload(workerTools[0]!))
    const timeout = addAbortListener(AbortSignal.timeout(4500), () => { void child.stop() })
    try {
      expect(await child.closed).toMatchObject({ code: 0 })
      expect(stderr).toBe('')
      expect(stdout).toBe('{"decision":"allow"}\n')
    } finally {
      timeout[Symbol.dispose]()
      await child.stop()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it.each(['call_mcp_tool', 'get_mcp_tool_schema'])('admits %s for the memory tool of the matching role only', async name => {
  for (const [role, server, other] of [['Router', 'hachimi_coord', 'hachimi_memory'], ['Workbench', 'hachimi_memory', 'hachimi_coord']] as const) {
    expect(await runGate(role, payload(name, 'PreToolUse', { ServerName: server, ToolName: 'memory' }))).toEqual(result(role, true))
    expect(await runGate(role, payload(name, 'PreToolUse', { ServerName: other, ToolName: 'memory' }))).toEqual(result(role))
  }
})
