import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import {
  AgyAcpExecutor, createAuthExecutor, createMemoryBudget, ensureLocalWorkbenchHome, gatewayOptions, readWorkbenchPromptBody,
  scopedWorkerArgs, verifiedGatewayRouter,
} from '@hachimi/server/evals'
import type { AgentExecutor } from '@hachimi/server/evals'
import { telemetryRecorder } from './usage.ts'

const routerErrorReaders = new WeakMap<object, () => unknown>()

export function lastRouterError(target: unknown): unknown {
  if ((typeof target !== 'object' && typeof target !== 'function') || target === null) return undefined
  return routerErrorReaders.get(target)?.()
}

export class EnvPreflightError extends Error {
  constructor(reason: string) {
    super('ENV_PREFLIGHT_FAILED: ' + reason)
  }
}

async function localExecutable(explicit: string | undefined) {
  const name = explicit ?? 'agy'
  const candidates = name.includes('/') ? [resolve(name)] : [
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean).map((directory) => join(directory, name)),
    join(homedir(), '.local/bin', name), join(homedir(), '.gemini/antigravity-cli/bin', name),
  ]
  for (const path of candidates) {
    try { await access(path, constants.X_OK); return await realpath(path) } catch { /* Try the next installed path. */ }
  }
  throw new EnvPreflightError('agy executable unavailable')
}

export async function createAgyRuntime(env: NodeJS.ProcessEnv = process.env) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'hachimi-eval-')))
  const workspace = join(directory, 'workspace')
  const recorder = telemetryRecorder()
  const registered = new Set<string>()
  let router: Awaited<ReturnType<typeof verifiedGatewayRouter>>
  let worker: AgyAcpExecutor | undefined
  let proactive: AgyAcpExecutor | undefined
  const scopedWorkers = new Set<AgyAcpExecutor>()
  let closed = false
  async function close() {
    if (closed) return
    closed = true
    const cleanup = await Promise.allSettled([
      router?.close(),
      worker?.close(),
      proactive?.close(),
      ...[...scopedWorkers].map((scoped) => scoped.close()),
    ])
    await router?.coord.close()
    const failed = cleanup.find((result) => result.status === 'rejected')
    if (failed || registered.size) throw new Error('Eval ACP process did not fully retire')
    await rm(directory, { recursive: true, force: true })
  }
  try {
    await mkdir(join(workspace, 'reports'), { recursive: true, mode: 0o700 })
    const basic = gatewayOptions({ ...env, HACHIMI_WORKSPACE: workspace })
    if (!basic.routerVerified || basic.routerEnabled === false || basic.isolated || basic.routerModel || basic.routerSocket) {
      throw new EnvPreflightError('production Router disabled or superseded')
    }
    const mac = process.platform === 'darwin' && !basic.workerSocket && !basic.launch.executorSocket
    const executable = mac ? await localExecutable(env.HACHIMI_AGY) :
      basic.routerAcpSocket && basic.launch.executable === 'agy' ? '/usr/local/bin/agy' : basic.launch.executable
    const options = gatewayOptions({ ...env, HACHIMI_WORKSPACE: workspace,
      ...(mac && { HACHIMI_LOCAL_MODE: env.HACHIMI_LOCAL_MODE ?? '1', HACHIMI_AGY: executable }),
    })
    if (!options.localWorker && !options.workerSocket) throw new EnvPreflightError('production Worker is unavailable')
    const sourceHome = options.localAgyHome ?? options.launch.home ?? homedir()
    if (options.localWorker) {
      const auth = createAuthExecutor({ ...options.launch, home: sourceHome })
      try {
        const login = await auth.status()
        if (login.state !== 'signed_in') throw new EnvPreflightError('agy session is not signed in')
      } finally { await auth.close() }
    }
    const register = (path: string) => { registered.add(path) }
    const unregister = (path: string) => { registered.delete(path) }
    const routerErrors = new Map<'coord' | 'zero_tool', unknown>()
    router = await verifiedGatewayRouter({
      executable, directory, sourceHome,
      workerMode: options.localWorker && options.localMode ? 'local' : options.workerSocket ? 'vps' : undefined,
      localMode: options.localMode && !options.isolated, socket: options.routerAcpSocket, port: options.routerCoordPort,
      brokerPort: options.brokerPort, reservedPorts: options.routerReservedPorts,
      model: options.routerModelPreference, thought: options.routerThoughtPreference,
      registerProcess: register, unregisterProcess: unregister,
      observePrompt: (event) => {
        if (event.kind === 'start' && (event.mode === 'coord' || event.mode === 'zero_tool')) routerErrors.delete(event.mode)
        recorder.observe('router', event)
      },
      onError: (error, { mode }) => { routerErrors.set(mode, error) },
    }, options.routerFingerprint, createMemoryBudget({ maxPhysicalWorkerSlots: 1 }))
    if (!router?.channel.available()) throw new EnvPreflightError('production Router boundary or signature unavailable')
    routerErrorReaders.set(router.model, () => routerErrors.get('coord'))
    routerErrorReaders.set(router.microChannel, () => routerErrors.get('zero_tool'))
    routerErrorReaders.set(router.channel, () => routerErrors.get('coord'))
    const defaultBrokerPort = router.coord.port
    const systemPromptAppend = await readWorkbenchPromptBody()
    const profile = options.localWorker ? await ensureLocalWorkbenchHome(directory, sourceHome) : undefined
    const buildScopedEngine = (scope?: { workspace: string; brokerPort: number }) => new AgyAcpExecutor({
      ...options.launch,
      ...(scope && { cwd: scope.workspace }),
      stderrLogPath: undefined,
      executorSocket: options.workerSocket,
      systemPromptAppend,
      ...(profile && {
        args: scopedWorkerArgs,
        home: profile,
        localScope: scope ?? { brokerPort: defaultBrokerPort },
      }),
      observePrompt: (event) => recorder.observe('worker', event),
    }, register, unregister)
    const engine = buildScopedEngine()
    worker = engine
    proactive = new AgyAcpExecutor({
      ...options.launch, stderrLogPath: undefined,
      observePrompt: (event) => recorder.observe('worker', event),
    }, register, unregister)
    const scopedWorker = (scope: { workspace: string; brokerPort: number }): AgentExecutor => {
      const scopedEngine = buildScopedEngine(scope)
      scopedWorkers.add(scopedEngine)
      const observed = observeWorker({ worker: engine, record: recorder.observe }, undefined, scopedEngine)
      return {
        ...observed,
        async close() {
          await observed.close()
          scopedWorkers.delete(scopedEngine)
        },
      }
    }
    return { router, options, worker: engine, proactive, scopedWorker, directory, workspace, telemetry: recorder.completed, record: recorder.observe, close }
  } catch (error) {
    await close()
    if (error instanceof EnvPreflightError) throw error
    throw new EnvPreflightError('production isolation or authentication preflight failed')
  }
}

export type AgyRuntime = Awaited<ReturnType<typeof createAgyRuntime>>

export function observeWorker(
  runtime: { worker: AgentExecutor; record: AgyRuntime['record'] },
  onPrompt?: (text: string, isolated: boolean) => void,
  executor: AgentExecutor = runtime.worker,
): AgentExecutor {
  return {
    close: () => executor.close(),
    async execute(turn) {
      const invocationId = randomUUID()
      runtime.record('worker', { kind: 'start', invocationId, mode: 'worker' })
      let status: Awaited<ReturnType<AgentExecutor['execute']>> = 'failed'
      try {
        onPrompt?.(turn.blocks?.flatMap((block) => block.type === 'text' ? [block.text] : []).join('\n') ?? turn.text, turn.isolated === true)
        status = await executor.execute({ ...turn, invocationId })
        return status
      } finally {
        runtime.record('worker', { kind: 'end', invocationId, status })
      }
    },
  }
}
