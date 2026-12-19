import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { TurnV2 } from '@hachimi/protocol'
import type { UsageAttempt, UsageCapture } from '../../src/model-usage-types.ts'
import { launchAcpProcess } from '../../src/acp/process-launcher.ts'
import { ModelTierChannel } from '../../src/acp/model-tier-channel.ts'
import { RouterAcpExecutor } from '../../src/acp/router-acp-executor.ts'
import type { RouterContinuation, RouterExecutorOptions } from '../../src/acp/router-acp-executor.ts'
import { createSessionCache, prepareSessionCacheRoot } from '../../src/acp/session-cache-home.ts'
import { prepareRouterCwd } from '../../src/acp/router-profile.ts'
import { routerArgs } from '../../src/acp/scoped-router.ts'
import { createMemoryBudget, gatewayReserveBytes } from '../../src/services/memory-budget.ts'
import { createRouterCoordServer } from '../../src/services/router-coord-server.ts'
import type { RouterTool } from '../../src/services/router-tools.ts'

const fake = new URL('../../../../tools/fake-agy/src/main.ts', import.meta.url)

export async function residentFixture(spec: object, options: RouterExecutorOptions = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-resident-test-')))
  const cwd = await prepareRouterCwd(dir)
  const path = join(dir, 'fixture.json')
  const dumpPath = join(dir, 'dump')
  const wireLog = join(dir, 'wire')
  await writeFile(path, JSON.stringify(spec))
  const coord = await createRouterCoordServer()
  const cache = createSessionCache(await prepareSessionCacheRoot(dir, 'router'))
  let launches = 0
  let coordLaunches = 0
  let microLaunches = 0
  const usageRecords: { attempt: UsageAttempt; capture?: UsageCapture }[] = []
  const usageSink = {
    begin(attempt: UsageAttempt) { usageRecords.push({ attempt }) },
    finish(attempt: UsageAttempt, capture: UsageCapture) {
      const entry = usageRecords.find((item) => item.attempt.id === attempt.id)
      if (entry) entry.capture = capture
    },
  }
  const memory = { hostMemAvailable: gatewayReserveBytes + 2000, cgroupAvailable: Infinity }
  const budget = createMemoryBudget({ probe: () => memory, startupPeakBytes: 150, steadyBytes: 150, routerBytes: 20, maxPhysicalWorkerSlots: 2 })
  const boundary = {
    cwd, port: coord.port, available: () => true,
    async launch(_signal: AbortSignal, mode: 'coord' | 'zero_tool', activation?: Parameters<NonNullable<ConstructorParameters<typeof RouterAcpExecutor>[0]['launch']>>[2]) {
      launches++
      if (mode === 'coord') coordLaunches++
      else microLaunches++
      const storage = activation && await cache.activate(activation, true)
      const transport = launchAcpProcess({
        executable: process.execPath, cwd, home: storage?.home ?? dir,
        args: [fileURLToPath(fake), ...routerArgs, ...(mode === 'zero_tool' ? ['--agent', 'hachimi-zero-tool'] : [])],
        fakeAgy: { scenarioPath: path, dumpPath, gateDir: dir, wireLog },
      }, true)
      return storage ? { ...transport, seal: storage.finish, drained: () => true } : transport
    },
    async cleanup() {},
  }
  const router = new RouterAcpExecutor(boundary, budget.reserveRouterResident, { coord, usageSink, ...options })
  const micro = new RouterAcpExecutor(boundary, budget.reserveRouterResident, { usageSink })
  const microChannel = new ModelTierChannel(micro)
  return {
    dir, cwd, coord, cache, budget, router, micro, microChannel, usageRecords,
    get launches() { return launches },
    get coordLaunches() { return coordLaunches },
    get microLaunches() { return microLaunches },
    async wireFrames() {
      const raw = await readFile(wireLog, 'utf8')
      return raw.trim().split('\n').map((line) => JSON.parse(line) as { pid: number; direction: string; line: string })
        .map((entry) => ({ ...entry, frame: JSON.parse(entry.line) as Record<string, unknown> }))
    },
    async runTurn(userText: string, continuation: RouterContinuation, tool: RouterTool = () => ([]), signal = new AbortController().signal) {
      const release = budget.reserveRouter()
      if (!release) throw new Error('Router contention')
      const seen: string[] = []
      const turn = {
        id: randomUUID(), sessionId: continuation.scope.routerId, userMessageId: randomUUID(),
        source: 'router', title: 'Router', executionStatus: 'running', generation: 1,
        inputWatermarkSeq: 1, memoryRevision: 1, runEpoch: continuation.scope.epoch, startedAtMs: Date.now(),
        parentTurnId: null, dispatchKey: null, endedAtMs: null, reason: null, hasPendingApproval: false,
      } satisfies TurnV2
      try {
        const status = await router.execute({
          mode: 'coord',
          usage: { role: 'router', origin: 'router_coord', productSessionId: continuation.scope.routerId, turnId: turn.id, turnGeneration: 1 },
          blocks: [{ type: 'text', text: userText }],
          turnLease: { task: turn, live: () => !signal.aborted, tool },
          continuation,
          signal,
          text: (delta) => seen.push(delta),
        })
        return { status, seen }
      } finally { release() }
    },
    async close() {
      await Promise.all([router.close(), microChannel.close(), coord.close()])
      await rm(dir, { recursive: true, force: true })
    },
  }
}
