import { addAbortListener } from 'node:events'
import { Writable } from 'node:stream'
import type { Readable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'
import { agyUsageTierSchema } from '@hachimi/protocol'
import { z } from 'zod'
import { createSessionUpdateQueue, decodeSessionUpdate, isRecord } from './session-updates.ts'
import type { AcpSessionUpdate } from './session-updates.ts'
import { configOption, extractSessionConfig } from './session-config.ts'

const sessionTier = z.object({ antigravity: z.object({ tier: agyUsageTierSchema.strip() }) })

type AcpHandlers = {
  filterUpdate?: (sessionId: string, update: Record<string, unknown>) => Record<string, unknown> | null
  onMode?: (sessionId: string, mode: string) => void
  onToolUpdate?: (update: Extract<AcpSessionUpdate, { toolCallId: string }> & {
    name: unknown; rawInput: unknown; rawOutput: unknown
  }) => void
  onUpdate: (update: AcpSessionUpdate) => void | Promise<void>
  onPermission: (request: acp.RequestPermissionRequest, signal: AbortSignal) => Promise<acp.RequestPermissionOutcome>
}

type AcpSessionOptions = { mcpServers?: readonly acp.McpServer[]; model?: string; thoughtLevel?: string; requireMode?: boolean; signal?: AbortSignal }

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

function observeUpdates(stream: acp.Stream, queue: ReturnType<typeof createSessionUpdateQueue>,
  { onMode, onToolUpdate, filterUpdate, onUpdate }: AcpHandlers): acp.Stream {
  const filter = new TransformStream<acp.AnyMessage, acp.AnyMessage>({
    transform(message, controller) {
      if ('method' in message && !('id' in message) && message.method === acp.methods.client.session.update) {
        let params = message.params
        if (filterUpdate && isRecord(params) && typeof params.sessionId === 'string' && isRecord(params.update)) {
          const retained = filterUpdate(params.sessionId, params.update)
          if (!retained) return
          params = { ...params, update: retained }
        }
        const update = decodeSessionUpdate(params)
        if (!update) {
          if (onMode) observeMode(params, onMode)
          return
        }
        if (onToolUpdate && 'toolCallId' in update && isRecord(params) && isRecord(params.update)) {
          const { rawInput, rawOutput } = params.update
          onToolUpdate({ ...update, name: update.name, rawInput, rawOutput })
        }
        void queue.append(update.sessionId, () => onUpdate(update)).catch(() => undefined)
        return
      }
      controller.enqueue(message)
    },
  })
  return { writable: stream.writable, readable: stream.readable.pipeThrough(filter) }
}

export function connectAcpClient(process: { stdin: Writable; stdout: Readable }, handlers: AcpHandlers) {
  const queue = createSessionUpdateQueue()
  const modeWaiters = new Map<string, (mode: string) => void>()
  const connection = acp.client()
    .onRequest(acp.methods.client.session.requestPermission, async ({ params, signal }) => {
      await queue.drain(params.sessionId)
      const outcome = await handlers.onPermission(params, signal)
      if (outcome.outcome === 'selected' && !params.options.some(({ optionId, kind }) =>
        optionId === outcome.optionId && (kind === 'allow_once' || kind === 'allow_always' || kind === 'reject_once')
      )) {
        return { outcome: { outcome: 'cancelled' } }
      }
      return { outcome }
    })
    .connect(observeUpdates(acp.ndJsonStream(Writable.toWeb(process.stdin), acpInput(process.stdout)), queue, {
      ...handlers,
      onMode(id, mode) {
        modeWaiters.get(id)?.(mode)
        handlers.onMode?.(id, mode)
      },
    }))

  return {
    async initialize() {
      const result = await connection.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      })
      if (result.protocolVersion !== acp.PROTOCOL_VERSION) throw new Error('执行器未协商 ACP v1')
      return result
    },
    async probeSession(cwd: string) {
      const result = await connection.agent.request(acp.methods.agent.session.new, { cwd, mcpServers: [] })
      return {
        tier: sessionTier.safeParse(result._meta).data?.antigravity.tier,
        negotiatedConfig: extractSessionConfig(result.configOptions),
      }
    },
    authenticate(methodId: string) {
      return connection.agent.request(acp.methods.agent.authenticate, { methodId })
    },
    logout() {
      return connection.agent.request(acp.methods.agent.logout, {})
    },
    async newSession(cwd: string, { mcpServers = [], model, thoughtLevel, requireMode, signal }: AcpSessionOptions = {}) {
      const boundary = signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000)
      const response = await connection.agent.request(acp.methods.agent.session.new, { cwd, mcpServers: [...mcpServers] }, { cancellationSignal: boundary, stopWaitingOnCancel: true })
      const { sessionId, modes } = response
      let { configOptions } = response
      let modeId = modes?.currentModeId ?? configOption(configOptions, 'mode')?.currentValue
      if (modeId !== 'accept-edits' && (requireMode || modes || configOption(configOptions, 'mode'))) {
        const confirmation = Promise.withResolvers<string>()
        modeWaiters.set(sessionId, confirmation.resolve)
        const deadline = AbortSignal.any([boundary, AbortSignal.timeout(2000)])
        const abort = addAbortListener(deadline, () => confirmation.resolve('unconfirmed'))
        try {
          const response: unknown = await connection.agent.request(acp.methods.agent.session.setMode, { sessionId, modeId: 'accept-edits' }, { cancellationSignal: deadline, stopWaitingOnCancel: true })
          modeId = isRecord(response) && typeof response.currentModeId === 'string' ? response.currentModeId : await confirmation.promise
        } finally {
          modeWaiters.delete(sessionId)
          abort[Symbol.dispose]()
        }
        if (modeId !== 'accept-edits') throw new Error('ACP accept-edits mode was not confirmed')
      }
      for (const [category, value] of [['model', model], ['thought_level', thoughtLevel]] as const) {
        const option = configOption(configOptions, category)
        if (!value || value === option?.currentValue) continue
        if (!option?.options.some((entry) => entry.value === value)) {
          if (category === 'thought_level') continue
          throw new Error('ACP ' + category + ' unavailable')
        }
        const update = await connection.agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId, configId: option.configId, value,
        }, { cancellationSignal: boundary, stopWaitingOnCancel: true })
        configOptions = update.configOptions
        if (configOption(configOptions, category)?.currentValue !== value) throw new Error('ACP ' + category + ' unavailable')
      }
      const { model: modelId, modelConfig, thoughtLevelConfig } = extractSessionConfig(configOptions)
      return { sessionId, modeId, modelId: modelId ?? undefined, modelConfig, thoughtLevelConfig }
    },
    async prompt(sessionId: string, prompt: acp.ContentBlock[]) {
      try {
        return await connection.agent.request(acp.methods.agent.session.prompt, { sessionId, prompt })
      } finally {
        await queue.drain(sessionId)
      }
    },
    cancel(sessionId: string) {
      return connection.agent.notify(acp.methods.agent.session.cancel, { sessionId })
    },
    close() {
      connection.close()
    },
  }
}
