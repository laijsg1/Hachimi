import { z } from 'zod'
import { redactForLlmAndArtifacts } from './multimodal-sanitization.ts'
import type {
  MultimodalLlmClient,
  MultimodalMessage,
  MultimodalToolCall,
  MultimodalTurnRequest,
  MultimodalTurnResponse,
} from './multimodal-types.ts'

export type MultimodalModelPresetId = 'glm-5.3-flash' | 'deepseek-flash'

export type MultimodalModelPreset = {
  readonly id: MultimodalModelPresetId
  readonly defaultTemperature: number
  readonly defaultMaxTokens: number
  readonly supportsToolCalls: boolean
  readonly imageDetail: 'high'
}

export const MULTIMODAL_MODEL_PRESETS: Readonly<Record<MultimodalModelPresetId, MultimodalModelPreset>> = {
  'glm-5.3-flash': {
    id: 'glm-5.3-flash',
    defaultTemperature: 0.2,
    defaultMaxTokens: 1600,
    supportsToolCalls: true,
    imageDetail: 'high',
  },
  'deepseek-flash': {
    id: 'deepseek-flash',
    defaultTemperature: 0.2,
    defaultMaxTokens: 1600,
    supportsToolCalls: true,
    imageDetail: 'high',
  },
}

const SAFE_MODEL_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,79}$/u
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const toolCallSchema = z.object({
  id: z.string().min(1).optional(),
  type: z.literal('function').optional(),
  function: z.object({
    name: z.string().min(1),
    arguments: z.union([z.string(), z.record(z.string(), z.unknown())]),
  }),
})

const chatCompletionResponseSchema = z.object({
  choices: z.array(
    z.object({
      finish_reason: z.string().nullable().optional(),
      message: z.object({
        role: z.string().optional(),
        content: z.union([
          z.string(),
          z.null(),
          z.array(z.object({ type: z.string(), text: z.string().optional() })),
        ]).optional(),
        reasoning_content: z.string().nullable().optional(),
        tool_calls: z.array(toolCallSchema).nullable().optional(),
      }),
    }),
  ).min(1),
  usage: z.object({
    prompt_tokens: z.number().int().nonnegative().optional(),
    completion_tokens: z.number().int().nonnegative().optional(),
    prompt_tokens_details: z.object({
      cached_tokens: z.number().int().nonnegative().optional(),
    }).optional(),
  }).optional(),
})

const fallbackToolCallItemSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).default({}),
})

const fallbackPayloadSchema = z.union([
  z.object({
    tool_calls: z.array(fallbackToolCallItemSchema).min(1),
    assistant_text: z.string().optional(),
  }),
  z.object({
    tool: z.string().min(1),
    arguments: z.record(z.string(), z.unknown()).default({}),
    assistant_text: z.string().optional(),
  }),
])

export function isAllowedMultimodalModel(model: string): boolean {
  return model in MULTIMODAL_MODEL_PRESETS || SAFE_MODEL_PATTERN.test(model)
}

export function resolveModelPreset(model: string): MultimodalModelPreset | undefined {
  if (model === 'glm-5.3-flash' || model === 'deepseek-flash') {
    return MULTIMODAL_MODEL_PRESETS[model]
  }
  return undefined
}

export function validateLlmBaseUrl(rawUrl: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('Invalid LLM base URL')
  }

  if (parsed.username || parsed.password) {
    throw new Error('LLM base URL must not embed credentials')
  }

  const host = parsed.hostname.toLowerCase()
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'
  if (parsed.protocol === 'https:') {
    return parsed
  }
  if (parsed.protocol === 'http:' && isLoopback) {
    return parsed
  }
  throw new Error(`LLM base URL must use https:// (or loopback http:// for local tests); got ${parsed.protocol}//${host}`)
}

export function encodePngDataUrl(png: Buffer): string {
  if (png.length < PNG_SIGNATURE.length || !png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new Error('Multimodal vision payload requires lossless PNG bytes')
  }
  return `data:image/png;base64,${png.toString('base64')}`
}

export type OpenAiCompatibleVisionClientConfig = {
  readonly baseUrl: string
  readonly apiKey: string
  readonly model: string
  readonly perRequestTimeoutMs?: number
  readonly totalTimeoutBudgetMs?: number
  readonly maxRetries?: number
  readonly initialBackoffMs?: number
  readonly extraHeaders?: Readonly<Record<string, string>>
  readonly fetchImpl?: typeof fetch
  readonly delayFn?: (ms: number, signal?: AbortSignal) => Promise<void>
}

function defaultDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort(): void {
      clearTimeout(timer)
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null
  const seconds = Number(headerValue)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(30_000, Math.round(seconds * 1000))
  }
  const timestamp = Date.parse(headerValue)
  if (Number.isFinite(timestamp)) {
    return Math.min(30_000, Math.max(0, timestamp - Date.now()))
  }
  return null
}

function normalizeMessageText(
  content: string | null | readonly { readonly type: string; readonly text?: string }[] | undefined,
): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

function safeJsonParseObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Fall through to empty object
  }
  return {}
}

function extractJsonCandidates(text: string): string[] {
  const candidates: string[] = []
  const trimmed = text.trim()
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    candidates.push(trimmed)
  }
  const fencedPattern = /```(?:json)?\s*([\s\S]*?)```/giu
  for (const match of text.matchAll(fencedPattern)) {
    const body = match[1]?.trim()
    if (body && body.startsWith('{') && body.endsWith('}')) {
      candidates.push(body)
    }
  }
  const firstBrace = text.indexOf('{')
  const lastBrace = text.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(text.slice(firstBrace, lastBrace + 1))
  }
  return candidates
}

function tryExtractFallbackToolCalls(assistantText: string): {
  readonly toolCalls: readonly MultimodalToolCall[]
  readonly cleanedText: string
} | null {
  for (const candidate of extractJsonCandidates(assistantText)) {
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(candidate)
    } catch {
      continue
    }
    const validated = fallbackPayloadSchema.safeParse(parsedJson)
    if (!validated.success) continue
    const data = validated.data
    if ('tool_calls' in data) {
      return {
        toolCalls: data.tool_calls.map((call, idx) => ({
          id: call.id ?? `fallback_call_${idx + 1}`,
          name: call.name,
          arguments: call.arguments,
        })),
        cleanedText: data.assistant_text ?? '',
      }
    }
    return {
      toolCalls: [{
        id: 'fallback_call_1',
        name: data.tool,
        arguments: data.arguments,
      }],
      cleanedText: data.assistant_text ?? '',
    }
  }
  return null
}

function serializeMessagesForOpenAi(messages: readonly MultimodalMessage[]): unknown[] {
  return messages.map((msg) => {
    const base: Record<string, unknown> = {
      role: msg.role,
      content: msg.content,
    }
    if (msg.tool_call_id !== undefined) {
      base.tool_call_id = msg.tool_call_id
    }
    if (msg.name !== undefined) {
      base.name = msg.name
    }
    if (msg.role === 'assistant' && msg.reasoningContent !== undefined) {
      base.reasoning_content = msg.reasoningContent
    }
    if (msg.tool_calls && msg.tool_calls.length > 0) {
      base.tool_calls = msg.tool_calls.map((call) => ({
        id: call.id,
        type: 'function',
        function: {
          name: call.name,
          arguments: JSON.stringify(call.arguments),
        },
      }))
    }
    return base
  })
}

function buildCompletionsEndpoint(baseUrl: URL): string {
  const normalized = baseUrl.toString().replace(/\/+$/u, '')
  if (normalized.endsWith('/chat/completions')) {
    return normalized
  }
  return `${normalized}/chat/completions`
}

export function createOpenAiCompatibleVisionClient(
  config: OpenAiCompatibleVisionClientConfig,
): MultimodalLlmClient {
  const validatedBaseUrl = validateLlmBaseUrl(config.baseUrl)
  if (!config.apiKey.trim()) {
    throw new Error('Multimodal LLM apiKey is required')
  }
  if (!isAllowedMultimodalModel(config.model)) {
    throw new Error(`Invalid multimodal model identifier: ${config.model}`)
  }

  const preset = resolveModelPreset(config.model)
  const endpoint = buildCompletionsEndpoint(validatedBaseUrl)
  const perRequestTimeoutMs = config.perRequestTimeoutMs ?? 45_000
  const totalTimeoutBudgetMs = config.totalTimeoutBudgetMs ?? 120_000
  const maxRetries = Math.max(0, Math.min(5, config.maxRetries ?? 2))
  const initialBackoffMs = Math.max(10, config.initialBackoffMs ?? 300)
  const fetchImpl = config.fetchImpl ?? fetch
  const delayFn = config.delayFn ?? defaultDelay
  const secretList = [config.apiKey]

  return {
    model: config.model,
    baseUrl: validatedBaseUrl.origin,

    async completeTurn(request: MultimodalTurnRequest): Promise<MultimodalTurnResponse> {
      const startedAt = Date.now()
      const bodyPayload: Record<string, unknown> = {
        model: config.model,
        messages: serializeMessagesForOpenAi(request.messages),
        temperature: request.temperature ?? preset?.defaultTemperature ?? 0.2,
        max_tokens: request.maxTokens ?? preset?.defaultMaxTokens ?? 1600,
      }

      if (request.tools && request.tools.length > 0) {
        bodyPayload.tools = request.tools
        bodyPayload.tool_choice = 'auto'
      } else if (request.expectJsonObject) {
        bodyPayload.response_format = { type: 'json_object' }
      }

      const headers: Record<string, string> = {
        'content-type': 'application/json',
        authorization: `Bearer ${config.apiKey}`,
        ...(config.extraHeaders ?? {}),
      }

      let lastError: Error | null = null

      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        const elapsed = Date.now() - startedAt
        const remainingBudget = totalTimeoutBudgetMs - elapsed
        if (remainingBudget <= 0) {
          throw new Error(`Multimodal LLM total timeout budget (${totalTimeoutBudgetMs}ms) exhausted`)
        }
        const requestTimeout = Math.min(perRequestTimeoutMs, remainingBudget)
        const signal = AbortSignal.timeout(requestTimeout)

        try {
          const response = await fetchImpl(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(bodyPayload),
            signal,
          })

          if (response.status === 429 || (response.status >= 500 && response.status <= 599)) {
            const errText = redactForLlmAndArtifacts(await response.text().catch(() => ''), secretList)
            lastError = new Error(`Multimodal LLM transient HTTP ${response.status}: ${errText.slice(0, 240)}`)
            if (attempt < maxRetries) {
              const retryAfter = parseRetryAfterMs(response.headers.get('retry-after'))
              const backoff = retryAfter ?? Math.min(10_000, initialBackoffMs * (2 ** attempt))
              const budgetLeft = totalTimeoutBudgetMs - (Date.now() - startedAt)
              if (budgetLeft > backoff) {
                await delayFn(backoff)
                continue
              }
            }
            throw lastError
          }

          if (!response.ok) {
            const errText = redactForLlmAndArtifacts(await response.text().catch(() => ''), secretList)
            throw new Error(`Multimodal LLM HTTP ${response.status}: ${errText.slice(0, 240)}`)
          }

          const rawJson: unknown = await response.json()
          const parsed = chatCompletionResponseSchema.safeParse(rawJson)
          if (!parsed.success) {
            throw new Error(`Multimodal LLM response schema validation failed: ${parsed.error.issues[0]?.message ?? 'invalid payload'}`)
          }

          const firstChoice = parsed.data.choices[0]
          if (!firstChoice) {
            throw new Error('Multimodal LLM returned empty choices array')
          }

          const assistantText = normalizeMessageText(firstChoice.message.content)
          const reasoningContent = typeof firstChoice.message.reasoning_content === 'string'
            ? firstChoice.message.reasoning_content
            : undefined
          const rawToolCalls = firstChoice.message.tool_calls ?? []
          const finishReason = firstChoice.finish_reason ?? 'stop'
          const usage = parsed.data.usage
            ? {
                promptTokens: parsed.data.usage.prompt_tokens,
                completionTokens: parsed.data.usage.completion_tokens,
                cachedPromptTokens: parsed.data.usage.prompt_tokens_details?.cached_tokens,
              }
            : undefined

          if (rawToolCalls.length > 0) {
            const toolCalls: MultimodalToolCall[] = rawToolCalls.map((call, idx) => ({
              id: call.id ?? `call_${idx + 1}`,
              name: call.function.name,
              arguments: typeof call.function.arguments === 'string'
                ? safeJsonParseObject(call.function.arguments)
                : call.function.arguments,
            }))
            return {
              assistantText,
              ...(reasoningContent !== undefined ? { reasoningContent } : {}),
              toolCalls,
              finishReason,
              rawMode: 'tool_calls',
              usage,
            }
          }

          if (request.tools && request.tools.length > 0 && assistantText.trim().length > 0) {
            const fallback = tryExtractFallbackToolCalls(assistantText)
            if (fallback) {
              return {
                assistantText: fallback.cleanedText,
                ...(reasoningContent !== undefined ? { reasoningContent } : {}),
                toolCalls: fallback.toolCalls,
                finishReason,
                rawMode: 'json_fallback',
                usage,
              }
            }
          }

          return {
            assistantText,
            ...(reasoningContent !== undefined ? { reasoningContent } : {}),
            toolCalls: [],
            finishReason,
            rawMode: 'text',
            usage,
          }
        } catch (err) {
          const safeMessage = redactForLlmAndArtifacts(
            err instanceof Error ? err.message : String(err),
            secretList,
          )
          lastError = new Error(safeMessage)
          const isPermanentHttpError = /Multimodal LLM HTTP 4(?!29)\d\d/u.test(safeMessage)
          const isSchemaError = safeMessage.includes('schema validation failed')
          if (isPermanentHttpError || isSchemaError || attempt >= maxRetries) {
            throw lastError
          }
          const backoff = Math.min(10_000, initialBackoffMs * (2 ** attempt))
          const budgetLeft = totalTimeoutBudgetMs - (Date.now() - startedAt)
          if (budgetLeft <= backoff) {
            throw lastError
          }
          await delayFn(backoff)
        }
      }

      throw lastError ?? new Error('Multimodal LLM request failed')
    },
  }
}
