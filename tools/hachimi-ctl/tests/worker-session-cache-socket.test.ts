import { randomInt, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { connectAcpClient } from '../../../apps/server/src/acp/acp-client.ts'
import { createExecutorServer } from '../../../apps/server/src/acp/executor-server.ts'
import { launchSocketExecutor, workerCacheSocket } from '../../../apps/server/src/acp/executor-socket.ts'
import { createSessionCache, prepareSessionCacheRoot } from '../../../apps/server/src/acp/session-cache-home.ts'
import { seedGeneration } from '../../../apps/server/tests/support/usage-generation.ts'
import { createIsolation } from '../src/isolated-process.ts'
import { chunk, gate } from './support/workbench.ts'

const exists = (path: string) => access(path).then(() => true, () => false)
const poll = { timeout: 6000, interval: 20 }

it('acks each restored socket snapshot before retaining the owner HOME and excludes every historical row', async () => {
  const f = await createIsolation()
  const cwd = await realpath(f.workspace)
  const scenarioPath = join(f.root, 'scenario.json')
  const launch = {
    cwd, executable: f.executable, args: ['acp', '--sandbox'], environment: f.environment,
    fakeAgy: { scenarioPath, dumpPath: join(f.root, 'dump'), gateDir: f.gateDir },
  }
  const cache = createSessionCache(await prepareSessionCacheRoot(f.root, 'worker'))
  const { account, credential } = await cache.credential(undefined, true)
  const { server, close } = createExecutorServer(launch, true, undefined, undefined, {
    purge: cache.purge,
    async prepare(scope) {
      const active = await cache.activate(scope, true)
      let closed: Promise<boolean> | undefined
      return {
        options: { ...launch, home: active.home, workerActivation: scope },
        scope: { cwd, reportScope: scope.reportScope, validate: (path) => ({ cwd: path }) },
        store(sessionId) { return closed ??= active.finish(sessionId) },
        async cleanup() { await (closed ??= active.finish()) },
      }
    },
  })
  const socketPath = join(f.root, 'scoped.sock')
  const homeScope = randomUUID()
  const chainId = randomUUID()
  const epoch = randomUUID()
  const rowid = randomInt(1000, 5000)
  let sessionId: string | undefined
  const processIds = new Set<string>()
  await mkdir(join(cwd, 'reports'))
  await writeFile(scenarioPath, JSON.stringify({
    steps: [], resumeOffersNeon: true, variants: [
      { startsWith: 'seed', steps: [gate('prepare-seed'), chunk('Seed')] },
      { startsWith: 'delta', steps: [gate('prepare-delta'), chunk('Delta')] },
      { startsWith: 'unacked', steps: [gate('prepare-unacked'), chunk('Unacked')] },
    ],
  }))
  server.listen(socketPath)
  await once(server, 'listening')
  try {
    expect(await workerCacheSocket(socketPath, 'probe')).toBe(true)
    for (const [index, title] of ['seed', 'delta', 'unacked'].entries()) {
      const reportScope = randomUUID()
      const transport = await launchSocketExecutor(socketPath, {
        cwd, reportScope, activation: {
          sessionId, cwd, reportScope, format: 1, role: 'worker', mode: 'scoped',
          homeScope, chainId, epoch, fence: index + 1, account, credential, mcpServers: [],
        },
      })
      const client = connectAcpClient(transport, { onUpdate() {}, async onPermission() { return { outcome: 'cancelled' } } })
      try {
        if (!('usageSource' in transport)) throw new Error('usage handshake unavailable')
        processIds.add(transport.usageSource.processId)
        await client.initialize()
        const locked = { model: 'gemini-4-hydrogen', thoughtLevel: 'medium' }
        const session = sessionId ? await client.resumeSession(sessionId, cwd, locked) : await client.newSession(cwd, locked)
        expect(session.sessionId).toBe(sessionId ?? session.sessionId)
        sessionId = session.sessionId
        const sample = transport.usageSource.begin(randomUUID(), sessionId, client.promptPath(sessionId))
        const prompt = client.prompt(sessionId, [{ type: 'text', text: title }])
        await expect.poll(() => exists(join(f.gateDir, 'prepare-' + title + '.reached')), poll).toBe(true)
        const home = join(cache.root, 'run', homeScope, 'home')
        {
          using rows = seedGeneration(home, sessionId)
          rows.add(rowid + index, 'hydrogen', 50, 100, 10, randomUUID())
        }
        await writeFile(join(f.gateDir, 'prepare-' + title + '.release'), '')
        expect(await prompt).toMatchObject({ stopReason: 'end_turn' })
        const window = await sample.collect(true)
        expect(window.capture).toBe('read')
        expect(window.rows.map(({ rowid }) => rowid)).toEqual([rowid + index])
        if (title !== 'unacked') sample.acknowledge?.()
        await transport.stop(true)
        expect(await transport.stored()).toBe(title !== 'unacked')
        expect(await exists(home)).toBe(false)
        expect(await exists(join(cache.root, 'store', homeScope, 'manifest.json'))).toBe(title !== 'unacked')
      } finally {
        client.close()
        await transport.stop()
      }
    }
    expect(processIds.size).toBe(3)
  } finally {
    const stopped = once(server, 'close')
    close()
    await stopped
    await f.cleanup()
  }
}, 18000)
