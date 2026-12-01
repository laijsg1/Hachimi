import type { TokenCounts } from '../model-usage-types.ts'
import { mergeTokenCounts, projectTokenCounts } from './usage-reconciliation.ts'
import { addAbortListener } from 'node:events'
import { Writable } from 'node:stream'
import type { Readable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'
import { agyUsageTierSchema } from '@hachimi/protocol'
import { z } from 'zod'
import { createSessionUpdateQueue, decodeSessionUpdate, isRecord } from './session-updates.ts'
import type { AcpSessionUpdate } from './session-updates.ts'
import { fallbackPermissionOptions } from './event-collapser.ts'
import { configOption, extractSessionConfig, sessionOffer } from './session-config.ts'

import type { SessionRouter } from './session-config.ts'

const promptAppendCapability = z.object({ antigravity: z.object({ systemPrompt: z.object({ append: z.literal(true) }) }) })
const sessionTier = z.object({ antigravity: z.object({ tier: agyUsageTierSchema.strip() }) })

type AcpHandlers = {
  filterUpdate?: (sessionId: string, update: Record<string, unknown>) => Record<string, unknown> | null
  onWireUsage?: (sessionId: string, wire: Readonly<Record<string, unknown>>, decoded: Readonly<Record<string, number>> | null) => void
  onMode?: (sessionId: string, mode: string) => void
  onToolUpdate?: (update: Extract<AcpSessionUpdate, { toolCallId: string }> & {
    name: unknown; rawInput: unknown; rawOutput: unknown
  }) => void
  onUpdate: (update: AcpSessionUpdate) => void | Promise<void>
  onPermission: (request: acp.RequestPermissionRequest, signal: AbortSignal) => Promise<acp.RequestPermissionOutcome>
}

type AcpSessionOptions = {
  mcpServers?: readonly acp.McpServer[]; model?: string; thoughtLevel?: string; requireMode?: boolean; signal?: AbortSignal
  systemPromptAppend?: string; requireSystemPromptAppend?: boolean
  onSession?: (sessionId: string) => void; routeModel?: SessionRouter; providerVersion?: string | null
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

function observeUpdates(stream: acp.Stream, queue: ReturnType<typeof createSessionUpdateQueue>,
  { onMode, onToolUpdate, onWireUsage, filterUpdate, onUpdate }: AcpHandlers): acp.Stream {
  const filter = new TransformStream<acp.AnyMessage, acp.AnyMessage>({
    transform(message, controller) {
      if ('method' in message && 'id' in message && message.method === acp.methods.client.session.requestPermission
        && isRecord(message.params) && message.params.options == null) {
        controller.enqueue({ ...message, params: { ...message.params, options: [] } })
        return
      }
      if ('method' in message && !('id' in message) && message.method === acp.methods.client.session.update) {
        let params = message.params
        if (onWireUsage && isRecord(params) && typeof params.sessionId === 'string' &&
          isRecord(params.update) && params.update.sessionUpdate === 'usage_update') {
          const decoded = decodeSessionUpdate(params)
          onWireUsage(params.sessionId, structuredClone(params.update), decoded?.type === 'usage_update' ? decoded.usage : null)
        }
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
  let supportsPromptAppend = false
  const queue = createSessionUpdateQueue()
  const promptUsage = new Map<string, TokenCounts>()
  const modeWaiters = new Map<string, (mode: string) => void>()
  const connection = acp.client()
    .onRequest(acp.methods.client.session.requestPermission, async ({ params, signal }) => {
      await queue.drain(params.sessionId)
      const outcome = await handlers.onPermission(params, signal)
      const options = params.options?.length ? params.options : fallbackPermissionOptions
      if (outcome.outcome === 'selected' && !options.some(({ optionId, kind }) =>
        optionId === outcome.optionId && (kind === 'allow_once' || kind === 'allow_always' || kind === 'reject_once')
      )) {
        return { outcome: { outcome: 'cancelled' } }
      }
      return { outcome }
    })
    .connect(observeUpdates(acp.ndJsonStream(Writable.toWeb(process.stdin), acpInput(process.stdout)), queue, {
      ...handlers,
      onUpdate(update) {
        const usage = promptUsage.get(update.sessionId)
        if (usage && update.type === 'usage_update') {
          promptUsage.set(update.sessionId, mergeTokenCounts(usage, projectTokenCounts(update.usage)))
        }
        return handlers.onUpdate(update)
      },
      onMode(id, mode) {
        modeWaiters.get(id)?.(mode)
        handlers.onMode?.(id, mode)
      },
    }))

  return {
    async initialize(signal?: AbortSignal) {
      const result = await connection.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      }, { cancellationSignal: signal, stopWaitingOnCancel: true })
      if (result.protocolVersion !== acp.PROTOCOL_VERSION) throw new Error('执行器未协商 ACP v1')
      supportsPromptAppend = promptAppendCapability.safeParse(result.agentCapabilities?._meta).success
        || promptAppendCapability.safeParse(result._meta).success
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
    async newSession(cwd: string, { mcpServers = [], model, thoughtLevel, requireMode, signal, onSession, routeModel, providerVersion = null,
      systemPromptAppend, requireSystemPromptAppend }: AcpSessionOptions = {}) {
      const boundary = signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000)
      if (requireSystemPromptAppend && !supportsPromptAppend) throw new Error('ACP systemPrompt.append unavailable')
      const response = await connection.agent.request(acp.methods.agent.session.new, {
        cwd, mcpServers: [...mcpServers],
        ...(supportsPromptAppend && systemPromptAppend !== undefined && { _meta: { antigravity: { systemPrompt: { append: systemPromptAppend } } } }),
      }, { cancellationSignal: boundary, stopWaitingOnCancel: true })
      const { sessionId, modes } = response
      onSession?.(sessionId)
      let { configOptions } = response
      let modeId = modes?.currentModeId ?? configOption(configOptions, 'mode')?.currentValue
      if (requireMode !== false && modeId !== 'accept-edits' && (requireMode || modes || configOption(configOptions, 'mode'))) {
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
      const initial = sessionOffer(configOptions)
      async function setOption(category: string, value: string) {
        const option = configOption(configOptions, category)
        if (value === option?.currentValue) return true
        if (!option?.options.some((entry) => entry.value === value)) return false
        const update = await connection.agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId, configId: option.configId, value,
        }, { cancellationSignal: boundary, stopWaitingOnCancel: true })
        configOptions = update.configOptions
        return configOption(configOptions, category)?.currentValue === value
      }
      if (routeModel) {
        async function select(category: string, value: string) {
          try {
            return await setOption(category, value)
          } catch (error) {
            if (!(error instanceof acp.RequestError) || error.code !== -32602) throw error
            return false
          }
        }
        await routeModel({
          providerVersion, initial,
          async selectModel(modelId) {
            if (await select('model', modelId)) return sessionOffer(configOptions)
          },
          async confirmArm({ modelId, thoughtLevel: level }) {
            if (!await select('model', modelId) || (level && !await select('thought_level', level))) return false
            const actual = sessionOffer(configOptions)
            return actual.model === modelId && (actual.thoughtLevel ?? '') === level
          },
        })
      } else {
        if (model && !await setOption('model', model)) throw new Error('ACP model unavailable')
        if (thoughtLevel && configOption(configOptions, 'thought_level')?.options.some(({ value }) => value === thoughtLevel)
          && !await setOption('thought_level', thoughtLevel)) throw new Error('ACP thought_level unavailable')
      }
      const negotiated = sessionOffer(configOptions)
      return { sessionId, modeId, modelId: negotiated.model ?? undefined, ...negotiated, initial }
    },
    async prompt(sessionId: string, prompt: acp.ContentBlock[], onUsage?: (counts: TokenCounts) => void) {
      if (promptUsage.has(sessionId)) throw new Error('ACP prompt already active for session')
      if (onUsage) promptUsage.set(sessionId, projectTokenCounts(null))
      try {
        return await connection.agent.request(acp.methods.agent.session.prompt, { sessionId, prompt })
      } finally {
        try {
          await queue.drain(sessionId)
          const usage = promptUsage.get(sessionId)
          if (usage) onUsage?.(usage)
        } finally {
          if (onUsage) promptUsage.delete(sessionId)
        }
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
