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
import { separateAdjacentTextBlocks } from './prompt-wire.ts'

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

type ReplaySink = (message: { sessionId: string; role: 'user' | 'assistant'; text: string }) => void | Promise<void>

export type SessionPath = 'new' | 'resume' | 'load' | 'hot'

type AcpSessionOptions = {
  mcpServers?: readonly acp.McpServer[]; model?: string; thoughtLevel?: string; requireMode?: boolean; signal?: AbortSignal
  preferredMode?: 'accept-edits' | 'auto'
  systemPromptAppend?: string; requireSystemPromptAppend?: boolean; allowUnreportedModel?: boolean
  onModeConfirmed?: (modeId: string) => void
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
  { onMode, onToolUpdate, onWireUsage, filterUpdate, onUpdate }: AcpHandlers,
  isolateUpdate: (params: unknown) => boolean): acp.Stream {
  const filter = new TransformStream<acp.AnyMessage, acp.AnyMessage>({
    transform(message, controller) {
      if ('method' in message && 'id' in message && message.method === acp.methods.client.session.requestPermission
        && isRecord(message.params)) {
        const toolCall = isRecord(message.params.toolCall) && message.params.toolCall.rawInput === undefined && message.params.toolCall.args !== undefined
          ? { ...message.params.toolCall, rawInput: message.params.toolCall.args }
          : undefined
        if (message.params.options == null || toolCall) {
          controller.enqueue({
            ...message,
            params: {
              ...message.params,
              ...(message.params.options == null && { options: [] }),
              ...(toolCall && { toolCall }),
            },
          })
          return
        }
      }
      if ('method' in message && !('id' in message) && message.method === acp.methods.client.session.update) {
        let params = message.params
        if (isolateUpdate(params)) return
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
  let supportsLoad = false
  let supportsResume = false
  let replay: { id: string; sink?: ReplaySink; negotiating?: boolean } | undefined
  let restoreFailed = false
  const isolatedSessions = new Set<string>()
  const firstPrompt = new Map<string, Exclude<SessionPath, 'hot'>>()
  const queue = createSessionUpdateQueue()
  const promptUsage = new Map<string, TokenCounts>()
  const prompts = new Set<string>()
  const modeWaiters = new Map<string, (mode: string) => void>()
  const connection = acp.client()
    .onRequest(acp.methods.client.session.requestPermission, async ({ params, signal }) => {
      if (replay || restoreFailed || isolatedSessions.has(params.sessionId)) return { outcome: { outcome: 'cancelled' } }
      await queue.drain(params.sessionId)
      if (replay || restoreFailed || isolatedSessions.has(params.sessionId)) return { outcome: { outcome: 'cancelled' } }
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
    }, (params) => {
      if (!replay) {
        const isolated = isRecord(params) && typeof params.sessionId === 'string' && isolatedSessions.has(params.sessionId)
        if (isolated && !restoreFailed && handlers.onMode) observeMode(params, handlers.onMode)
        return restoreFailed || isolated
      }
      if (!isRecord(params) || params.sessionId !== replay.id || !isRecord(params.update)) return true
      observeMode(params, (id, mode) => {
        modeWaiters.get(id)?.(mode)
        if (replay?.negotiating) handlers.onMode?.(id, mode)
      })
      const { sessionUpdate, content } = params.update
      const sink = replay.sink
      if (sink && (sessionUpdate === 'user_message_chunk' || sessionUpdate === 'agent_message_chunk')
        && isRecord(content) && content.type === 'text' && typeof content.text === 'string') {
        const event = { sessionId: replay.id, role: sessionUpdate === 'user_message_chunk' ? 'user' as const : 'assistant' as const, text: content.text }
        void queue.append(replay.id, () => sink(event)).catch(() => undefined)
      }
      return true
    }))

  return {
    async initialize(signal?: AbortSignal) {
      const result = await connection.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {},
      }, { cancellationSignal: signal, stopWaitingOnCancel: true })
      if (result.protocolVersion !== acp.PROTOCOL_VERSION) throw new Error('执行器未协商 ACP v1')
      supportsLoad = result.agentCapabilities?.loadSession === true
      supportsResume = Boolean(result.agentCapabilities?.sessionCapabilities?.resume)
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
    newSession(cwd: string, options: AcpSessionOptions = {}) {
      if (replay || restoreFailed) return Promise.reject(new Error('ACP restoration is not usable'))
      return setupSession('new', cwd, options)
    },
    resumeSession(id: string, cwd: string, options: AcpSessionOptions = {}) {
      return restore('resume', id, cwd, options)
    },
    loadSession(id: string, cwd: string, options: AcpSessionOptions = {}, sink?: ReplaySink) {
      return restore('load', id, cwd, options, sink)
    },
    promptPath(id: string): SessionPath { return firstPrompt.get(id) ?? 'hot' },
    async prompt(sessionId: string, prompt: acp.ContentBlock[], onUsage?: (counts: TokenCounts) => void) {
      if (replay || restoreFailed) throw new Error('ACP restoration is not usable')
      if (prompts.has(sessionId)) throw new Error('ACP prompt already active for session')
      prompts.add(sessionId)
      firstPrompt.delete(sessionId)
      isolatedSessions.delete(sessionId)
      if (onUsage) promptUsage.set(sessionId, projectTokenCounts(null))
      try {
        return await connection.agent.request(acp.methods.agent.session.prompt, {
          sessionId,
          prompt: separateAdjacentTextBlocks(prompt),
        })
      } finally {
        try {
          await queue.drain(sessionId)
          const usage = promptUsage.get(sessionId)
          if (usage) onUsage?.(usage)
        } finally {
          promptUsage.delete(sessionId)
          prompts.delete(sessionId)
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

  async function restore(path: 'load' | 'resume', id: string, cwd: string, options: AcpSessionOptions, sink?: ReplaySink) {
    if (replay || restoreFailed || prompts.size || (path === 'resume' ? !supportsResume : !supportsLoad)) {
      throw new Error('ACP session/' + path + ' unavailable')
    }
    replay = { id, sink }
    isolatedSessions.add(id)
    try {
      return await setupSession(path, cwd, options, id)
    } catch (error) {
      restoreFailed = true
      throw error
    } finally {
      await queue.drain(id)
      replay = undefined
    }
  }

  async function setupSession(path: Exclude<SessionPath, 'hot'>, cwd: string, options: AcpSessionOptions, requestedId?: string) {
    const { mcpServers = [], systemPromptAppend, requireSystemPromptAppend, signal, onSession } = options
    const setupTimeoutMs = Math.min(35_000, 25_000 + mcpServers.length * 500)
    const boundary = signal ? AbortSignal.any([signal, AbortSignal.timeout(setupTimeoutMs)]) : AbortSignal.timeout(setupTimeoutMs)
    if (requireSystemPromptAppend && !supportsPromptAppend) throw new Error('ACP systemPrompt.append unavailable')
    const params = {
      cwd, mcpServers: [...mcpServers],
      ...(supportsPromptAppend && systemPromptAppend !== undefined && { _meta: { antigravity: { systemPrompt: { append: systemPromptAppend } } } }),
    }
    const request = { cancellationSignal: boundary, stopWaitingOnCancel: true }
    const response = requestedId === undefined
      ? await connection.agent.request(acp.methods.agent.session.new, params, request)
      : path === 'resume'
        ? await connection.agent.request<acp.ResumeSessionResponse>(acp.methods.agent.session.resume, { ...params, sessionId: requestedId }, request)
        : await connection.agent.request<acp.LoadSessionResponse | void>(acp.methods.agent.session.load, { ...params, sessionId: requestedId }, request)
    if (!response || !isRecord(response)) throw new Error('ACP session setup response invalid')
    const returnedId = 'sessionId' in response ? response.sessionId : undefined
    const id = returnedId ?? requestedId
    if (typeof id !== 'string' || !id || (requestedId && id !== requestedId)) throw new Error('ACP session ID mismatch')
    if (replay) replay.negotiating = true
    onSession?.(id)
    const confirmed = await negotiate(id, response, options, boundary, path !== 'new')
    firstPrompt.set(id, path)
    return confirmed
  }

  async function negotiate(sessionId: string, response: Pick<acp.NewSessionResponse, 'configOptions' | 'modes'>,
    { model, thoughtLevel, requireMode, preferredMode, onModeConfirmed, routeModel, allowUnreportedModel, providerVersion = null }: AcpSessionOptions,
    boundary: AbortSignal, strict: boolean) {
    const { modes } = response
    let { configOptions } = response
    const modeOption = configOption(configOptions, 'mode')
    let modeId = modes?.currentModeId ?? modeOption?.currentValue
    const useAuto = requireMode !== false && preferredMode === 'auto' && (modes?.availableModes?.some(({ id }) => id === 'auto')
      || modeOption?.options.some(({ value }) => value === 'auto'))
    const expectedMode = requireMode === false ? 'default' : useAuto ? 'auto' : 'accept-edits'
    if (useAuto || ((strict || requireMode !== false) && modeId !== expectedMode && (strict || requireMode || modes || modeOption))) {
      const confirmation = Promise.withResolvers<string>()
      modeWaiters.set(sessionId, confirmation.resolve)
      const deadline = AbortSignal.any([boundary, AbortSignal.timeout(2000)])
      const abort = addAbortListener(deadline, () => confirmation.resolve('unconfirmed'))
      try {
        const response: unknown = await connection.agent.request(acp.methods.agent.session.setMode, { sessionId, modeId: expectedMode }, { cancellationSignal: deadline, stopWaitingOnCancel: true })
        modeId = isRecord(response) && typeof response.currentModeId === 'string' ? response.currentModeId : await confirmation.promise
      } finally {
        modeWaiters.delete(sessionId)
        abort[Symbol.dispose]()
      }
      if (modeId !== expectedMode) throw new Error('ACP ' + expectedMode + ' mode was not confirmed')
    }
    if (modeId !== undefined) onModeConfirmed?.(modeId)
    const initial = sessionOffer(configOptions)
    if (strict && allowUnreportedModel && !initial.model) return { sessionId, modeId, modelId: undefined, ...initial, initial }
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
      if (thoughtLevel && (strict || configOption(configOptions, 'thought_level')?.options.some(({ value }) => value === thoughtLevel))
        && !await setOption('thought_level', thoughtLevel)) throw new Error('ACP thought_level unavailable')
    }
    const negotiated = sessionOffer(configOptions)
    if (strict && ((model && negotiated.model !== model) || (thoughtLevel !== undefined && (negotiated.thoughtLevel ?? '') !== thoughtLevel))) {
      throw new Error('ACP restored model or thought_level was not confirmed')
    }
    return { sessionId, modeId, modelId: negotiated.model ?? undefined, ...negotiated, initial }
  }
}
