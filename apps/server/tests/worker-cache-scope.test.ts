import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmod, mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { scopedWorkerWire } from '../src/acp/scoped-executor.ts'
import { createSessionCache, prepareSessionCacheRoot } from '../src/acp/session-cache-home.ts'
import { maxWorkerMcpServers, workerActivationSchema } from '../src/acp/worker-cache-scope.ts'
import type { WorkerActivation } from '../src/acp/worker-cache-scope.ts'

const frame = (method: string, params: object, id = 1) => JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'

it.each(['scoped', 'project'] as const)('admits only the approved identity and freshly issued mount for %s', async (mode) => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-activation-')))
  try {
    await mkdir(join(workspace, 'reports'))
    const port = 18788
    const activation: WorkerActivation = {
      format: 1, role: 'worker', mode, chainId: randomUUID(), epoch: randomUUID(), fence: 2,
      homeScope: randomUUID(), account: randomUUID(), credential: 'remote-managed', sessionId: randomUUID(),
      cwd: workspace, reportScope: randomUUID(), systemPromptAppend: randomUUID(),
      mcpServers: [{ type: 'http', name: 'hachimi', url: 'http://127.0.0.1:' + port + '/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer ' + randomBytes(32).toString('base64url') }] }],
    }
    const link = join(workspace, 'alias')
    await symlink(workspace, link)
    const { sessionId, cwd, mcpServers } = activation
    const params = { sessionId, cwd, mcpServers, _meta: { antigravity: { systemPrompt: { append: activation.systemPromptAppend } } } }
    const project = mode === 'project' ? { cwd, reportScope: activation.reportScope, validate: (requested: string) => ({ cwd: requested }) } : undefined
    for (const rejected of [
      frame('session/resume', { ...params, sessionId: randomUUID() }),
      frame('session/resume', { ...params, cwd: link }),
      frame('session/resume', { ...params, mcpServers: [] }),
      frame('session/resume', { ...params, _meta: {} }),
      frame('session/resume', { ...params, extra: true }),
      frame('session/load', params),
      frame('session/prompt', { sessionId }),
    ]) {
      const { input } = scopedWorkerWire(workspace, port, project, activation)
      const pending = once(input, 'error')
      input.end(rejected)
      await expect(pending).resolves.toEqual([expect.any(Error)])
    }
    const { input, output } = scopedWorkerWire(workspace, port, project, activation)
    output?.resume()
    const accepted = once(input, 'data')
    input.write(frame('session/resume', params))
    await expect(accepted).resolves.toEqual([Buffer.from(frame('session/resume', params))])
    output?.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }) + '\n')
    const config = frame('session/set_mode', { sessionId, modeId: 'accept-edits' }, 2)
    const forwarded = once(input, 'data')
    input.write(config)
    await expect(forwarded).resolves.toEqual([Buffer.from(config)])
    const blocked = once(input, 'error')
    input.end(frame('session/prompt', { sessionId: randomUUID(), prompt: [] }, 3))
    await expect(blocked).resolves.toEqual([expect.any(Error)])
    output?.destroy()
  } finally { await rm(workspace, { recursive: true, force: true }) }
})

it('derives a reusable Mac Keychain credential only with an active auth generation', async () => {
  if (process.platform !== 'darwin') return
  const root = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-keychain-id-')))
  try {
    const home = join(root, 'source-home')
    await mkdir(join(home, 'Library', 'Keychains'), { recursive: true })
    const cache = createSessionCache(await prepareSessionCacheRoot(root, 'worker'))
    expect((await cache.credential(home, false)).reusable).toBe(false)
    const first = await cache.credential(home, false, randomUUID())
    const second = await cache.credential(home, false, randomUUID())
    expect(first.reusable).toBe(true)
    expect(second.reusable).toBe(true)
    expect(first.credential).not.toBe(second.credential)
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('seals agy-created 0o755 conversations directories during session cache finish', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-seal-dir-')))
  try {
    const cache = createSessionCache(await prepareSessionCacheRoot(root, 'worker'))
    const identity = await cache.credential(undefined, true)
    const scopeId = randomUUID()
    const chainId = randomUUID()
    const epoch = randomUUID()
    const sessionId = randomUUID()
    const handle = await cache.activate({
      format: 1, role: 'worker', mode: 'scoped', homeScope: scopeId, chainId, fence: 1, epoch,
      account: identity.account, credential: identity.credential, cwd: root, reportScope: randomUUID(), mcpServers: [],
    }, false)
    const convDir = join(handle.home, '.gemini', 'antigravity-cli', 'conversations')
    await mkdir(convDir, { recursive: true })
    await chmod(convDir, 0o755)
    await writeFile(join(convDir, sessionId + '.db'), 'sqlite-placeholder', { mode: 0o644 })
    expect(await handle.finish(sessionId)).toBe(true)
    expect(await cache.verifyStoredScope(scopeId, {
      chainId, sessionId, epoch, account: identity.account, credential: identity.credential,
    }, false)).toBe(true)
  } finally { await rm(root, { recursive: true, force: true }) }
})

it('accepts 36+ and up to maxWorkerMcpServers (128) MCP servers while rejecting >128 in activation and wire validation', async () => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-server-cap-')))
  try {
    await mkdir(join(workspace, 'reports'))
    const port = 18788
    const makeServers = (count: number) => Array.from({ length: count }, (_, i) => ({
      type: 'http' as const,
      name: `hachimi_c_${i.toString(16).padStart(12, '0')}`,
      url: `http://127.0.0.1:${port}/mcp`,
      headers: [{ name: 'Authorization' as const, value: 'Bearer ' + randomBytes(32).toString('base64url') }],
    }))
    const base = {
      format: 1 as const, role: 'worker' as const, mode: 'scoped' as const,
      chainId: randomUUID(), epoch: randomUUID(), fence: 1,
      homeScope: randomUUID(), account: randomUUID(), credential: 'remote-managed',
      sessionId: randomUUID(), cwd: workspace, reportScope: randomUUID(),
    }
    const servers36 = makeServers(36)
    const activation36 = workerActivationSchema.parse({ ...base, mcpServers: servers36 })
    const { input: input36 } = scopedWorkerWire(workspace, port, undefined, activation36)
    const accepted36 = once(input36, 'data')
    input36.write(frame('session/resume', { sessionId: base.sessionId, cwd: workspace, mcpServers: servers36 }))
    await expect(accepted36).resolves.toHaveLength(1)

    const servers128 = makeServers(maxWorkerMcpServers)
    const report128 = randomUUID()
    const activation128 = workerActivationSchema.parse({ ...base, reportScope: report128, mcpServers: servers128 })
    const { input: input128 } = scopedWorkerWire(workspace, port, undefined, activation128)
    const accepted128 = once(input128, 'data')
    input128.write(frame('session/resume', { sessionId: base.sessionId, cwd: workspace, mcpServers: servers128 }))
    await expect(accepted128).resolves.toHaveLength(1)

    const servers129 = makeServers(maxWorkerMcpServers + 1)
    expect(workerActivationSchema.safeParse({ ...base, reportScope: report128, mcpServers: servers129 }).success).toBe(false)
    const { input: input129 } = scopedWorkerWire(workspace, port)
    const rejected129 = once(input129, 'error')
    input129.end(frame('session/new', { cwd: workspace, mcpServers: servers129 }))
    await expect(rejected129).resolves.toEqual([expect.objectContaining({ message: 'Worker 会话目录或工具配置无效' })])
  } finally { await rm(workspace, { recursive: true, force: true }) }
})
