import { addAbortListener } from 'node:events'
import { connectAcpClient } from './acp-client.ts'
import type { AgentExecutor, AgentTurn } from './agent-executor.ts'
import { launchManagedAcpProcess } from './process-launcher.ts'
import type { LaunchOptions } from './process-launcher.ts'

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

  constructor(options: LaunchOptions, register: (path: string) => void, unregister: (path: string) => void) {
    this.options = options
    this.register = register
    this.unregister = unregister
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

      remoteId = sessions.get(turn.sessionId)
      if (!remoteId) {
        remoteId = (await client.newSession(this.options.cwd)).sessionId
        sessions.set(turn.sessionId, remoteId)
      }
      turn.signal.throwIfAborted()
      active.set(remoteId, turn)
      const { stopReason } = await client.prompt(remoteId, [{ type: 'text', text: turn.text }])
      if (turn.signal.aborted || stopReason === 'cancelled') return 'cancelled'
      return stopReason === 'end_turn' ? 'completed' : 'failed'
    } catch {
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
