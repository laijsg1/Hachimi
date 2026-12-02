import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { readAgyGenerationMetadata } from '../../../apps/server/src/db/agy-generation-metadata.ts'
import { agyCliDir, copyRouterToken, ensureMacLibraryLinks, routerTokenName } from '../../../apps/server/src/acp/router-credentials.ts'
import { childEnvironment, type LaunchOptions } from '../../../apps/server/src/acp/process-launcher.ts'
import { scopedRouterInput } from '../../../apps/server/src/acp/scoped-router.ts'
import { scopedWorkerInput } from '../../../apps/server/src/acp/scoped-executor.ts'
import { runIsolatedCommand, startIsolatedProcess } from './isolated-process.ts'
import { connectProbeRpc, list, messageText, record } from './session-cache-rpc.ts'
import type { Frame } from './session-cache-rpc.ts'

export const unavailable = '无法判定'
export const workerArgs = ['acp', '--sandbox', '--include-default-customizations=false']
export const proofModel = process.env.HACHIMI_SESSION_CACHE_MODEL ?? 'gemini-4-hydrogen'

export async function makeRuntime() {
  const source = await realpath(process.env.HACHIMI_AGY_HOME ?? homedir())
  const binary = await realpath(process.env.HACHIMI_AGY ?? join(homedir(), '.local/bin/agy'))
  const root = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-session-cache-')))
  const cwd = join(root, 'workspace')
  const bin = join(root, 'bin')
  const executable = join(bin, 'agy')
  async function removeRoot() {
    await chmod(bin, 0o700).catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
  try {
    await mkdir(cwd, { mode: 0o700 })
    await mkdir(bin, { mode: 0o700 })
    await copyFile(binary, executable, constants.COPYFILE_FICLONE)
    // Keep all subprocesses on the observed binary even if the installed CLI updates.
    await chmod(executable, 0o500)
    await chmod(bin, 0o500)
  } catch (error) {
    await removeRoot()
    throw error
  }
  const processes = new Set<ReturnType<typeof connectProbeRpc>>()
  async function home(label: string) {
    const home = join(root, label)
    const cli = agyCliDir(home)
    await mkdir(cli, { recursive: true, mode: 0o700 })
    for (const file of [routerTokenName, 'jetski_state.pbtxt']) {
      await copyRouterToken(join(agyCliDir(source), file), join(cli, file), 0o400).catch((error: unknown) => {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      })
    }
    await ensureMacLibraryLinks(home, source)
    return home
  }
  function launch(options: Partial<LaunchOptions> & { home: string; approve?: (params: Frame) => boolean }) {
    const { approve, ...overrides } = options
    const config = { executable, args: workerArgs, cwd, ...overrides }
    const command = config.seatbeltProfile ? '/usr/bin/sandbox-exec' : executable
    const args = config.seatbeltProfile ? ['-f', config.seatbeltProfile, executable, ...config.args] : [...config.args]
    const server = connectProbeRpc(startIsolatedProcess(command, args, {
      cwd: config.cwd, env: childEnvironment(config), pipeInput: true,
    }), approve)
    processes.add(server)
    return server
  }
  return {
    root, cwd, executable, source, home, launch,
    command: (args: string[], home: string) => runIsolatedCommand(executable, args, {
      cwd, env: childEnvironment({ executable, args, cwd, home }), signal: AbortSignal.timeout(20_000),
    }),
    async cleanup() {
      await Promise.allSettled([...processes].map((child) => child.close()))
      await removeRoot()
    },
  }
}

export type Runtime = Awaited<ReturnType<typeof makeRuntime>>
export type Rpc = ReturnType<Runtime['launch']>
export const initialize = (rpc: Rpc) => rpc.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
export const appendPrompt = (append: string) => ({ antigravity: { systemPrompt: { append } } })

export function sessionParams(cwd: string, mcpServers: Frame[] = [], append?: string) {
  return { cwd, mcpServers, ...(append !== undefined && { _meta: appendPrompt(append) }) }
}

export async function openSession(rpc: Rpc, params: Frame, model = proofModel) {
  const session = await rpc.request('session/new', params)
  if (typeof session.sessionId !== 'string') throw new Error('Missing ACP session ID')
  const sessionId = session.sessionId
  const { negotiated, thoughtLevel } = await confirmModel(rpc, sessionId, session, model)
  return { sessionId, negotiated, thoughtLevel, pid: rpc.pid }
}

export async function confirmModel(rpc: Rpc, sessionId: string, session: Frame, model = proofModel) {
  const option = list(session.configOptions).find((option) => option.category === 'model' || option.id === 'model')
  const initial = option?.currentValue ?? record(session.models).currentModelId ?? null
  const thought = (frame: Frame) => {
    const value = list(frame.configOptions).find(o => o.category === 'thought_level' ||
      ['effort', 'thinking-mode', 'thought_level'].includes(String(o.id)))?.currentValue
    return typeof value === 'string' ? value : null
  }
  if (initial === model) return { initial, negotiated: model, thoughtLevel: thought(session) }
  if (typeof option?.id !== 'string') throw new Error('ACP model configuration unavailable')
  const response = await rpc.request('session/set_config_option', { sessionId, configId: option.id, value: model })
  const negotiated = list(response.configOptions).find(({ id }) => id === option.id)?.currentValue
  if (negotiated !== model) throw new Error('ACP requested model was not confirmed')
  return { initial, negotiated, thoughtLevel: thought(response) }
}

export const promptRequest = (rpc: Rpc, sessionId: string, text: string, timeout?: number) =>
  rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, timeout)

export function sessionFile(home: string, id: string) {
  if (!id || basename(id) !== id || id === '.' || id === '..') throw new Error('Invalid agy session ID')
  return join(agyCliDir(home), 'conversations', id + '.db')
}

export async function turn(rpc: Rpc, home: string, id: string, text: string, markers?: Record<string, string>) {
  const before = await readAgyGenerationMetadata(sessionFile(home, id))
  const start = rpc.updates.length
  const response = await promptRequest(rpc, id, text)
  const updates = rpc.updates.slice(start).filter(({ sessionId }) => sessionId === id).map(({ update }) => update)
  const after = await readAgyGenerationMetadata(sessionFile(home, id), markers)
  return {
    pid: rpc.pid, sessionId: id, stop: response.stopReason, reply: messageText(updates),
    promptUsage: response.usage ?? null,
    toolEvents: updates.filter(({ sessionUpdate }) => sessionUpdate === 'tool_call' || sessionUpdate === 'tool_call_update')
      .map(({ toolCallId, name, title, status, rawOutput, content }) => ({ toolCallId, name, title, status,
        hookDenied: /Tool disabled in Hachimi Router/iu.test(JSON.stringify({ rawOutput, content })) })),
    usage: updates.filter(({ sessionUpdate }) => sessionUpdate === 'usage_update').map(({ usage, size, used, _meta }) => ({ usage, size, used, antigravity: record(_meta).antigravity })),
    metadata: { status: after.status, rawRows: after.rawRows ?? null, rows: after.rows.filter((row) => !before.rows.some(({ rowid }) => rowid === row.rowid)) },
  }
}

export async function wireDecision(frame: Frame, cwd: string, port: number, expectedPrompt?: string, mode: 'coord' | 'zero_tool' = 'coord') {
  const wire = scopedRouterInput(cwd, port, undefined, expectedPrompt, mode)
  const result = pipeline(wire, async (input) => { for await (const _frame of input) { /* Drain the real gate. */ } })
  wire.end(JSON.stringify({ jsonrpc: '2.0', id: 1, ...frame }) + '\n')
  return result.then(() => 'accepted', (error: Error) => error.message)
}

export async function workerRestoreDecision(cwd: string, method: string) {
  const wire = scopedWorkerInput(undefined, undefined, { cwd, reportScope: randomUUID(), validate: () => ({ cwd }) })
  const result = pipeline(wire, async (input) => { for await (const _frame of input) { /* Drain the real gate. */ } })
  wire.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { sessionId: 'probe', cwd, mcpServers: [] } }) + '\n')
  return result.then(() => 'accepted', (error: Error) => error.message)
}
