import { Writable } from 'node:stream'
import type { Readable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'
import type { launchManagedAcpProcess } from './process-launcher.ts'
import { createSessionUpdateQueue, decodeSessionUpdate, isRecord } from './session-updates.ts'
import type { AcpSessionUpdate } from './session-updates.ts'

type AcpHandlers = {
  onMode?: (sessionId: string, mode: string) => void
  onToolUpdate?: (update: Extract<AcpSessionUpdate, { toolCallId: string }> & {
    name: unknown; rawInput: unknown; rawOutput: unknown
  }) => void
  onUpdate: (update: AcpSessionUpdate) => void | Promise<void>
  onPermission: (request: acp.RequestPermissionRequest, signal: AbortSignal) => Promise<acp.RequestPermissionOutcome>
}

type AcpSessionOptions = { mcpServers?: acp.McpServer[]; model?: string }

function selectOption(options: acp.SessionConfigOption[] | null | undefined, category: 'mode' | 'model') {
  const option = options?.find((candidate) => candidate.category === category && candidate.type === 'select')
  return option?.type === 'select' ? option : undefined
}

function acpInput(stdout: Readable) {
  const iterator = stdout[Symbol.asyncIterator]()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await iterator.next()
      if (done) controller.close()
      else if (value instanceof Uint8Array) controller.enqueue(value)
      else controller.error(new TypeError('ACP stdout 只接受字节流'))
    },
    async cancel() {
      await iterator.return?.()
    },
  })
}

function observeMode(params: unknown, onMode: NonNullable<AcpHandlers['onMode']>) {
  if (!isRecord(params) || typeof params.sessionId !== 'string' || !isRecord(params.update)) return
  const { update, sessionId } = params
  if ('sessionUpdate' in update && update.sessionUpdate === 'current_mode_update'
    && 'currentModeId' in update && typeof update.currentModeId === 'string') onMode(sessionId, update.currentModeId)
}

function observeUpdates(stream: acp.Stream, { onMode, onToolUpdate }: AcpHandlers): acp.Stream {
  const filter = new TransformStream<acp.AnyMessage, acp.AnyMessage>({
    transform(message, controller) {
      if ('method' in message && !('id' in message) && message.method === acp.methods.client.session.update) {
        const update = decodeSessionUpdate(message.params)
        if (!update) {
          if (onMode) observeMode(message.params, onMode)
          return
        }
        const params = message.params
        if (onToolUpdate && 'toolCallId' in update && isRecord(params) && isRecord(params.update)) {
          const { name, rawInput, rawOutput } = params.update
          onToolUpdate({ ...update, name, rawInput, rawOutput })
        }
      }
      controller.enqueue(message)
    },
  })
  return { writable: stream.writable, readable: stream.readable.pipeThrough(filter) }
}

export function connectAcpClient(process: Pick<Awaited<ReturnType<typeof launchManagedAcpProcess>>, 'stdin' | 'stdout'>, handlers: AcpHandlers) {
  const queue = createSessionUpdateQueue()
  const connection = acp.client()
    .onRequest(acp.methods.client.session.requestPermission, async ({ params, signal }) => {
      await queue.drain(params.sessionId)
      const outcome = await handlers.onPermission(params, signal)
      if (outcome.outcome === 'selected' && !params.options.some(({ optionId, kind }) =>
        optionId === outcome.optionId && (kind === 'allow_once' || kind === 'reject_once')
      )) {
        return { outcome: { outcome: 'cancelled' } }
      }
      return { outcome }
    })
    .onNotification(acp.methods.client.session.update, (value: unknown) => decodeSessionUpdate(value), ({ params }) => {
      if (params) return queue.append(params.sessionId, () => handlers.onUpdate(params))
    })
    .connect(observeUpdates(acp.ndJsonStream(Writable.toWeb(process.stdin), acpInput(process.stdout)), handlers))

  return {
    async initialize() {
      const result = await connection.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      })
      if (result.protocolVersion !== acp.PROTOCOL_VERSION) throw new Error('执行器未协商 ACP v1')
      return result
    },
    async newSession(cwd: string, { mcpServers = [], model }: AcpSessionOptions = {}) {
      const { sessionId, modes, configOptions } = await connection.agent.request(acp.methods.agent.session.new, { cwd, mcpServers })
      const modeOption = selectOption(configOptions, 'mode')
      let modeId = modes?.currentModeId ?? modeOption?.currentValue
      if (modeId !== 'accept-edits' && modes?.availableModes.some(({ id }) => id === 'accept-edits')) {
        await connection.agent.request(acp.methods.agent.session.setMode, { sessionId, modeId: 'accept-edits' })
        modeId = 'accept-edits'
      }
      const modelOption = selectOption(configOptions, 'model')
      let modelId = modelOption?.currentValue
      if (model && model !== modelId) {
        if (!modelOption || !modelOption.options.some((option) =>
          'value' in option ? option.value === model : option.options.some(({ value }) => value === model)
        )) throw new Error('ACP model unavailable')
        const update = await connection.agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId, configId: modelOption.id, value: model,
        })
        modelId = selectOption(update.configOptions, 'model')?.currentValue
        if (modelId !== model) throw new Error('ACP model unavailable')
      }
      return { sessionId, modeId, modelId }
    },
    async prompt(sessionId: string, prompt: acp.ContentBlock[]) {
      const response = await connection.agent.request(acp.methods.agent.session.prompt, { sessionId, prompt })
      await queue.drain(sessionId)
      return response
    },
    cancel(sessionId: string) {
      return connection.agent.notify(acp.methods.agent.session.cancel, { sessionId })
    },
    close() {
      connection.close()
    },
  }
}
