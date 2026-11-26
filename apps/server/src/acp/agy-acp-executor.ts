import { addAbortListener } from 'node:events'
import { RequestError } from '@agentclientprotocol/sdk'
import { connectAcpClient } from './acp-client.ts'
import type { AgentExecutor, AgentTurn } from './agent-executor.ts'
import { launchManagedAcpProcess } from './process-launcher.ts'
import type { LaunchOptions } from './process-launcher.ts'

type Bootstrap = () => Promise<readonly { name: string; text: string }[]>

function providerStatus(error: unknown) {
  if (!(error instanceof RequestError)) return
  const { data, code } = error
  if (code === -32000 && typeof data === 'object' && data && 'status' in data && typeof data.status === 'number') return data.status
  if (code === -32000 && /^rate limit/iu.test(error.message)) return 429
  if (code === -32000 && /^(?:authentication required|unauthorized)/iu.test(error.message)) return 401
  if (code === -32000 || code === 401 || code === 403 || code === 429) return code
}

type Worker = {
  client: ReturnType<typeof connectAcpClient>
  process: Awaited<ReturnType<typeof launchManagedAcpProcess>>
  sessions: Map<string, string>
  active: Map<string, AgentTurn>
}

export class AgyAcpExecutor implements AgentExecutor {
  private readonly options: LaunchOptions
  private readonly register: (path: string) => void
  private readonly unregister: (path: string) => void
  private starting?: Promise<Worker>
  private worker?: Worker
  private closing = false
  private readonly bootstrap?: Bootstrap

  constructor(options: LaunchOptions, register: (path: string) => void, unregister: (path: string) => void, bootstrap?: Bootstrap) {
    this.options = options
    this.register = register
    this.unregister = unregister
    this.bootstrap = bootstrap
  }

  async execute(turn: AgentTurn) {
    if (turn.signal.aborted || this.closing) return 'cancelled'
    let cancellation: ReturnType<typeof addAbortListener> | undefined
    let timeout: ReturnType<typeof setTimeout> | undefined
    let worker: Worker | undefined
    let remoteId: string | undefined
    try {
      worker = await (this.starting ??= this.start())
      turn.signal.throwIfAborted()
      const { client, sessions, active } = worker
      cancellation = addAbortListener(turn.signal, () => {
        if (remoteId) void client.cancel(remoteId).catch(() => undefined)
        timeout = setTimeout(() => { void worker?.process.stop().catch(() => undefined) }, 2000).unref()
      })

      remoteId = turn.transient ? undefined : sessions.get(turn.sessionId)
      const first = !remoteId
      const context = first && !turn.transient ? await this.bootstrap?.() : undefined
      turn.signal.throwIfAborted()
      remoteId ??= (await client.newSession(this.options.cwd)).sessionId
      turn.signal.throwIfAborted()
      active.set(remoteId, turn)
      const prompt = (context ?? []).map(({ name, text }) =>
        ({ type: 'text' as const, text, _meta: { 'hachimi/context': name } }))
      const { stopReason } = await client.prompt(remoteId, [...prompt, { type: 'text', text: turn.text }])
      if (first && !turn.transient) sessions.set(turn.sessionId, remoteId)
      if (turn.signal.aborted || stopReason === 'cancelled') return 'cancelled'
      return stopReason === 'end_turn' ? 'completed' : 'failed'
    } catch (error) {
      const status = providerStatus(error)
      if (status !== undefined) turn.onProviderError?.(status)
      return turn.signal.aborted ? 'cancelled' : 'failed'
    } finally {
      if (remoteId) worker?.active.delete(remoteId)
      cancellation?.[Symbol.dispose]()
      clearTimeout(timeout)
    }
  }

  async close() {
    this.closing = true
    if (this.worker) await this.worker.process.stop()
    await this.starting?.catch(() => undefined)
    if (this.worker) await this.worker.process.stop()
  }

  private async start() {
    try {
      const process = await launchManagedAcpProcess(this.options, this.register, this.unregister)
      const active = new Map<string, AgentTurn>()
      const client = connectAcpClient(process, {
        onUpdate(update) {
          const turn = active.get(update.sessionId)
          if (!turn?.signal.aborted) turn?.onUpdate(update)
        },
        async onPermission(request, signal) {
          const turn = active.get(request.sessionId)
          if (!turn || turn.signal.aborted) return { outcome: 'cancelled' }
          return turn.onPermission(request, signal)
        },
      })
      const worker = { client, process, active, sessions: new Map<string, string>() }
      this.worker = worker
      const onClose = () => {
        client.close()
        if (this.worker === worker) {
          this.worker = undefined
          this.starting = undefined
        }
      }
      void process.closed.then(onClose, onClose)
      try {
        if (this.closing) throw new Error('网关正在退出')
        const deadline = AbortSignal.timeout(10000)
        const abort = addAbortListener(deadline, () => { void process.stop().catch(() => undefined) })
        try {
          await client.initialize()
        } finally {
          abort[Symbol.dispose]()
        }
        return worker
      } catch (error) {
        await process.stop()
        throw error
      }
    } catch (error) {
      this.starting = undefined
      throw error
    }
  }
}
