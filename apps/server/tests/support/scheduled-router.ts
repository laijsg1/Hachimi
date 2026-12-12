import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import fc from 'fast-check'
import { RouterAcpExecutor } from '../../src/acp/router-acp-executor.ts'
import { prepareRouterCwd } from '../../src/acp/router-profile.ts'
import { openDatabase } from '../../src/db/database.ts'
import { admitPrimaryMessage } from '../../src/db/primary-admission.ts'
import { readTaskContext } from '../../src/db/primary-read.ts'
import { claimTask } from '../../src/db/primary-tasks.ts'
import { initializePrimary } from '../../src/db/workbench-state.ts'
import { createRouterContinuation } from '../../src/services/router-continuation.ts'
import { gatewaySessionCache } from '../../src/services/gateway-session-cache.ts'
import { createMemoryBudget } from '../../src/services/memory-budget.ts'

export const usage = { role: 'router', origin: 'router_coord' } as const

export async function scheduledRouter(s: fc.Scheduler, options: { idleMs?: number; cancelMs?: number; tokens?: number; compactTimeoutMs?: number
  transportDrained?: boolean; modelReported?: () => boolean; modelRetryDelaysMs?: readonly number[]; beforeCancelReply?: () => Promise<void>
  failSessionSetup?: (method: string) => boolean; sealResult?: () => boolean; onSessionSetup?: (method: string) => Promise<void> | void } = {}) {
  const db = openDatabase(':memory:')
  const sessionId = initializePrimary(db, 1)
  const epoch = randomUUID()
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'router-schedule-')))
  const cwd = await prepareRouterCwd(dir)
  const opts = { path: ':memory:', token: '', launch: { cwd, executable: process.execPath, args: [], home: dir } }
  const cache = await gatewaySessionCache(db, dir, opts)
  const identity = { account: randomUUID(), credential: 'anonymous', reusable: true }
  cache.identity = async () => ({ ...identity })
  const verifyStarted = Promise.withResolvers<void>()
  const methods: string[] = []
  const seals: (string | undefined)[] = []
  const prompts: string[] = []
  let promptGate: Promise<void> | undefined
  let onPrompt: (() => void) | undefined
  let cancelPrompt: (() => void) | undefined
  let crash = () => {}
  const tokens = options.tokens ?? 40_000
  const port = 18077
  const step = (name: string) => s.schedule(Promise.resolve(), name)
  const sample = { hostMemAvailable: Infinity, cgroupAvailable: Infinity }
  const budget = createMemoryBudget({ probe: () => sample })
  const coord = { port, close: async () => {}, issue: () => { throw new Error('unexpected legacy grant') }, openConnection: () => ({
    live: true, lateCalls: 0, server: { type: 'http' as const, name: 'hachimi_coord', url: 'http://127.0.0.1:' + port + '/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer ' + randomBytes(32).toString('hex') }] },
    attachTurn: () => ({ detach() {}, drain: async () => true }), revoke() {},
  }) }
  const router = new RouterAcpExecutor({
    cwd, port, available: () => true, cleanup: async () => {},
    async launch() {
      const exit = Promise.withResolvers<void>()
      crash = () => exit.resolve()
      const stdout = new PassThrough()
      const id = randomUUID()
      const stdin = new Writable({ write(chunk: Buffer, _, done) {
        const frame = JSON.parse(chunk.toString()) as { id: number; method: string; params: { sessionId: string; prompt?: unknown } }
        methods.push(frame.method)
        const send = (o: object) => queueMicrotask(() => stdout.write(Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n')))
        if (frame.method === 'session/prompt') {
          send({ method: 'session/update', params: { sessionId: frame.params.sessionId, update: {
            sessionUpdate: 'usage_update', used: tokens, size: 100_000, usage: { inputTokens: tokens },
          } } })
          send({ method: 'session/update', params: { sessionId: frame.params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } })
          prompts.push(JSON.stringify(frame.params.prompt))
          const interrupted = Promise.withResolvers<'cancelled'>()
          cancelPrompt = () => interrupted.resolve('cancelled')
          onPrompt?.()
          void Promise.race([Promise.resolve(promptGate).then(() => step('prompt terminal')).then(() => 'end_turn'), interrupted.promise])
            .then((stopReason) => send({ id: frame.id, result: { stopReason, usage: { inputTokens: tokens, outputTokens: 1, totalTokens: tokens + 1 } } }))
        } else if (frame.method === 'session/cancel') {
          const reply = cancelPrompt
          void Promise.resolve(options.beforeCancelReply?.()).then(() => reply?.())
        } else if (frame.method === 'initialize') {
          send({ id: frame.id, result: { protocolVersion: 1, agentCapabilities: {
            sessionCapabilities: { resume: {} }, _meta: { antigravity: { systemPrompt: { append: true } } },
          } } })
        } else {
          void Promise.resolve(options.onSessionSetup?.(frame.method)).then(() => {
            if (options.failSessionSetup?.(frame.method)) {
              send({ id: frame.id, error: { code: -32000, message: 'transient_setup_error' } })
              return
            }
            const configOptions = [['model', 'gemini-4-neon'], ['effort', 'medium']].map(([name, value]) => ({
              type: 'select', id: name, name, currentValue: value, options: [{ value, name: value }],
            }))
            send({ id: frame.id, result: { sessionId: frame.params.sessionId ?? id,
              modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'default' }] }, configOptions: options.modelReported?.() === false ? [] : configOptions } })
          })
        }
        done()
      } })
      return { stdin, stdout, drained: () => options.transportDrained !== false, usageSource: { processId: randomUUID(), begin: () => ({ collect: () => ({ capture: 'read',
        rows: [{ rowid: 1, model: 'gemini-4-neon', inputMiss: tokens, cacheRead: 0, output: 1, bad: false }] }) }) }, closed: exit.promise.then(() => step('exit callback')), stop: async () => { exit.resolve() },
        seal: async (session) => { await step('seal'); seals.push(session); return options.sealResult ? options.sealResult() : Boolean(session) } }
    },
  }, budget.reserveRouterResident, { idleMs: options.idleMs ?? 15, cancelMs: options.cancelMs, modelRetryDelaysMs: options.modelRetryDelaysMs, compactTimeoutMs: options.compactTimeoutMs, usageSink: { begin() {}, finish() {} }, coord })
  const platform = { holdResident: router.holdResident.bind(router), hasResident: router.hasResident.bind(router), cwd, backend: 'local' as const, fingerprint: 'test', available: () => true }
  const continueSession = createRouterContinuation(db, { cache, platform })
  const dispatch: typeof continueSession = (task, snapshot, signal, targets, recall, run, takeHold, cancelled) =>
    continueSession(task, snapshot, signal, targets, recall, async (input) => {
      const verify = input.continuation.verifyCompact!
      input.continuation.verifyCompact = async () => {
        verifyStarted.resolve()
        await step('verifyCompact')
        return verify()
      }
      return run(input)
    }, takeHold, cancelled)
  return {
    dir, db, sessionId, platform, identity, epoch, budget, sample, coord, methods, seals, router, cache, dispatch, verifyStarted, step, prompts,
    crash: () => crash(),
    blockPrompt(stuck = false) {
      const gate = Promise.withResolvers<void>()
      const started = Promise.withResolvers<void>()
      promptGate = gate.promise
      onPrompt = () => { started.resolve(); if (stuck) cancelPrompt = undefined }
      return { started: started.promise, release() { promptGate = undefined; onPrompt = undefined; gate.resolve() } }
    },
    admit(now: number, text: string = randomUUID()) {
      admitPrimaryMessage(db, sessionId, { localId: randomUUID(), text }, {
        now, runEpoch: epoch, deterministic: false, desktop: false, maxPromptBytes: 12_000_000,
      })
      return claimTask(db, sessionId, 'router', epoch, now + 2000)!
    },
    async close() {
      await s.waitFor(router.close())
      db.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

