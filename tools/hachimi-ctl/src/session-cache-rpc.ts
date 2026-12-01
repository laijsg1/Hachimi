import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { isRecord } from '../../../apps/server/src/acp/session-updates.ts'
import { startIsolatedProcess } from './isolated-process.ts'

export type Frame = Record<string, unknown>
type Transport = ReturnType<typeof startIsolatedProcess>

export class ProbeRpcError extends Error {
  readonly code: number

  constructor(code: number) {
    super('ACP RPC ' + code)
    this.code = code
  }
}

export function record(value: unknown): Frame { return isRecord(value) ? value : {} }
export function list(value: unknown): Frame[] { return Array.isArray(value) ? value.map(record) : [] }

export function connectProbeRpc(transport: Transport, approve: (request: Frame) => boolean = () => false) {
  const { child } = transport
  const { stdin, stdout, stderr } = child
  if (!stdin || !stdout || !stderr) throw new Error('ACP stdio unavailable')
  const updates: { sessionId: string; update: Frame }[] = []
  const requests = new Map<number, PromiseWithResolvers<Frame>>()
  let counter = 0
  let fault: Error | undefined
  let permissions = 0
  let stderrBytes = 0
  function fail(error: Error) {
    fault = error
    for (const request of requests.values()) request.reject(error)
    requests.clear()
  }
  const output = createInterface({ input: stdout, crlfDelay: Infinity })
  child.on('error', () => fail(new Error('ACP launch failed')))
  stdin.on('error', () => fail(new Error('ACP stdin closed')))
  stderr.on('data', (chunk: Buffer) => { stderrBytes += chunk.length })
  void transport.exited.then(({ code, signal }) => {
    fail(new Error('ACP process exited (' + (signal ?? code) + ', stderr bytes ' + stderrBytes + ')'))
  })

  function send(message: Frame) {
    if (fault) throw fault
    stdin!.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  }

  output.on('line', (line) => {
    try {
      const message = record(JSON.parse(line))
      const params = record(message.params)
      if (message.method === 'session/update' && typeof params.sessionId === 'string') {
        updates.push({ sessionId: params.sessionId, update: record(params.update) })
      } else if ('method' in message && 'id' in message) {
        if (message.method === 'session/request_permission') {
          permissions++
          const kind = approve(params) ? 'allow_once' : 'reject_once'
          const option = list(params.options).find((option) => option.kind === kind)?.optionId
          const outcome = typeof option === 'string' ? { outcome: 'selected', optionId: option } : { outcome: 'cancelled' }
          send({ id: message.id, result: { outcome } })
        } else send({ id: message.id, error: { code: -32601, message: 'Unsupported client method' } })
      } else if (typeof message.id === 'number') {
        const pending = requests.get(message.id)
        if ('error' in message) {
          const { code } = record(message.error)
          pending?.reject(new ProbeRpcError(typeof code === 'number' ? code : -32603))
        } else pending?.resolve(record(message.result))
      }
    } catch { fail(new Error('ACP frame invalid')) }
  })

  return {
    pid: child.pid, updates, permissions: () => permissions,
    async request(method: string, params: Frame, timeout = 45_000) {
      const id = ++counter
      const pending = Promise.withResolvers<Frame>()
      requests.set(id, pending)
      const timer = setTimeout(() => pending.reject(new Error(method + ' timed out')), timeout).unref()
      try {
        send({ id, method, params })
        return await pending.promise
      } finally {
        clearTimeout(timer)
        requests.delete(id)
      }
    },
    notify(method: string, params: Frame) { send({ method, params }) },
    async close() {
      stdin.end()
      const exit = await Promise.race([transport.exited, delay(1500, undefined, { ref: false })])
      return exit ?? await transport.stop('SIGTERM', 1000)
    },
    kill: () => transport.stop('SIGKILL'),
  }
}

export function messageText(updates: readonly Frame[], type = 'agent_message_chunk') {
  return updates.filter((update) => update.sessionUpdate === type)
    .map((update) => record(update.content).text).filter((text) => typeof text === 'string').join('')
}
