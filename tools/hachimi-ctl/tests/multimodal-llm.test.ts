import { once } from 'node:events'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createOpenAiCompatibleVisionClient,
  encodePngDataUrl,
  validateLlmBaseUrl,
} from '../src/multimodal-llm.ts'
import { EXPLORER_SYSTEM_PROMPT, EXPLORER_TOOL_SPECS } from '../src/multimodal-fuzz-agent.ts'

// Minimal valid 1x1 transparent PNG
const VALID_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

type CapturedRequest = {
  readonly authHeader: string | undefined
  readonly body: Record<string, unknown>
}

describe('multimodal-llm', () => {
  const servers: Server[] = []

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop()
      if (server) {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    }
  })

  async function startMockServer(
    handler: (req: CapturedRequest, res: ServerResponse, attemptCount: number) => void,
  ): Promise<{ readonly baseUrl: string; readonly requests: CapturedRequest[] }> {
    const requests: CapturedRequest[] = []
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
        const captured: CapturedRequest = {
          authHeader: req.headers.authorization,
          body: parsed,
        }
        requests.push(captured)
        handler(captured, res, requests.length)
      })
    })
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind mock LLM server')
    return { baseUrl: `http://127.0.0.1:${addr.port}/v1`, requests }
  }

  it('enforces HTTPS origin except loopback http:// and validates lossless PNG bytes', () => {
    expect(validateLlmBaseUrl('https://api.example.com/v1').origin).toBe('https://api.example.com')
    expect(validateLlmBaseUrl('http://127.0.0.1:8080/v1').origin).toBe('http://127.0.0.1:8080')
    expect(validateLlmBaseUrl('http://localhost:8080/v1').origin).toBe('http://localhost:8080')

    expect(() => validateLlmBaseUrl('http://evil.example.com/v1')).toThrow(/https:\/\//u)
    expect(() => validateLlmBaseUrl('https://user:pass@api.example.com/v1')).toThrow(/credentials/u)
    expect(() => validateLlmBaseUrl('file:///etc/passwd')).toThrow(/https:\/\//u)

    const dataUrl = encodePngDataUrl(VALID_1X1_PNG)
    expect(dataUrl.startsWith('data:image/png;base64,')).toBe(true)
    expect(() => encodePngDataUrl(Buffer.from('not-a-png'))).toThrow(/lossless PNG/u)
  })

  it('sends glm-5.3-flash lossless PNG payload with native tool_calls and static Prompt Cache prefix', async () => {
    const mock = await startMockServer((_req, res, count) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: count === 1 ? 'Inspecting table layout.' : 'Done.',
              tool_calls: [
                {
                  id: `call_${count}`,
                  type: 'function',
                  function: {
                    name: count === 1 ? 'run_action_batch' : 'finish_exploration',
                    arguments: count === 1
                      ? JSON.stringify({ actions: [{ kind: 'click', elementId: 'obs_1:0' }] })
                      : JSON.stringify({ summary: 'verified' }),
                  },
                },
              ],
            },
          },
        ],
        usage: {
          prompt_tokens: 420,
          completion_tokens: 45,
          prompt_tokens_details: { cached_tokens: count === 1 ? 0 : 380 },
        },
      }))
    })

    const canaryKey = 'hcm_canary_llm_key_1234567890'
    const client = createOpenAiCompatibleVisionClient({
      baseUrl: mock.baseUrl,
      apiKey: canaryKey,
      model: 'glm-5.3-flash',
      delayFn: async () => undefined,
    })

    const imgUrl = encodePngDataUrl(VALID_1X1_PNG)
    const turn1 = await client.completeTurn({
      messages: [
        { role: 'system', content: EXPLORER_SYSTEM_PROMPT },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Observation obs_1' },
            { type: 'image_url', image_url: { url: imgUrl, detail: 'high' } },
          ],
        },
      ],
      tools: EXPLORER_TOOL_SPECS,
    })

    expect(turn1.rawMode).toBe('tool_calls')
    expect(turn1.toolCalls).toHaveLength(1)
    expect(turn1.toolCalls[0]?.name).toBe('run_action_batch')
    expect(turn1.usage?.promptTokens).toBe(420)

    const turn2 = await client.completeTurn({
      messages: [
        { role: 'system', content: EXPLORER_SYSTEM_PROMPT },
        { role: 'user', content: [{ type: 'text', text: 'Observation obs_1' }] },
        { role: 'assistant', content: turn1.assistantText, tool_calls: turn1.toolCalls },
        { role: 'tool', tool_call_id: 'call_1', name: 'run_action_batch', content: '{"executed":1}' },
        { role: 'user', content: [{ type: 'text', text: 'Observation obs_2' }] },
      ],
      tools: EXPLORER_TOOL_SPECS,
    })

    expect(turn2.toolCalls[0]?.name).toBe('finish_exploration')
    expect(turn2.usage?.cachedPromptTokens).toBe(380)

    // Verify Prompt Cache stability: system message & tools byte-identical across turns
    const req1 = mock.requests[0]
    const req2 = mock.requests[1]
    expect(req1?.body.model).toBe('glm-5.3-flash')
    expect(req1?.authHeader).toBe(`Bearer ${canaryKey}`)
    expect(JSON.stringify((req1?.body.messages as unknown[])[0])).toBe(
      JSON.stringify((req2?.body.messages as unknown[])[0]),
    )
    expect(JSON.stringify(req1?.body.tools)).toBe(JSON.stringify(req2?.body.tools))
  })

  it('supports deepseek-flash JSON fallback when endpoint returns fenced JSON instead of tool_calls and retries 429', async () => {
    const backoffDelays: number[] = []
    const mock = await startMockServer((_req, res, attempt) => {
      if (attempt === 1) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' })
        res.end(JSON.stringify({ error: 'rate_limited' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content: '```json\n{"tool":"report_finding","arguments":{"title":"Clipped header","severity":"P1","summary":"th overflow"}}\n```',
            },
          },
        ],
      }))
    })

    const client = createOpenAiCompatibleVisionClient({
      baseUrl: mock.baseUrl,
      apiKey: 'hcm_canary_deepseek_key_abcdef',
      model: 'deepseek-flash',
      maxRetries: 2,
      delayFn: async (ms) => {
        backoffDelays.push(ms)
      },
    })

    const turn = await client.completeTurn({
      messages: [
        { role: 'system', content: EXPLORER_SYSTEM_PROMPT },
        { role: 'user', content: 'Inspect header geometry' },
      ],
      tools: EXPLORER_TOOL_SPECS,
    })

    expect(mock.requests).toHaveLength(2)
    expect(mock.requests[0]?.body.model).toBe('deepseek-flash')
    expect(backoffDelays).toEqual([1000])
    expect(turn.rawMode).toBe('json_fallback')
    expect(turn.toolCalls).toHaveLength(1)
    expect(turn.toolCalls[0]?.name).toBe('report_finding')
    expect(turn.toolCalls[0]?.arguments).toEqual({
      title: 'Clipped header',
      severity: 'P1',
      summary: 'th overflow',
    })
  })

  it('preserves DeepSeek reasoning_content from Turn 1 response into Turn 2 assistant message (P1-11)', async () => {
    const mock = await startMockServer((_req, res, attempt) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      if (attempt === 1) {
        res.end(JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: '',
                reasoning_content: 'Step 1 chain-of-thought: checking mobile table width.',
                tool_calls: [
                  {
                    id: 'ds_call_1',
                    type: 'function',
                    function: {
                      name: 'run_action_batch',
                      arguments: JSON.stringify({ actions: [{ kind: 'resize', viewport: 'mobile-390' }] }),
                    },
                  },
                ],
              },
            },
          ],
        }))
        return
      }
      res.end(JSON.stringify({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: 'Done.',
              reasoning_content: 'Step 2 complete.',
              tool_calls: [
                {
                  id: 'ds_call_2',
                  type: 'function',
                  function: {
                    name: 'finish_exploration',
                    arguments: JSON.stringify({ summary: 'finished' }),
                  },
                },
              ],
            },
          },
        ],
      }))
    })

    const client = createOpenAiCompatibleVisionClient({
      baseUrl: mock.baseUrl,
      apiKey: 'hcm_canary_ds_reasoning_key_12345',
      model: 'deepseek-flash',
      delayFn: async () => undefined,
    })

    const turn1 = await client.completeTurn({
      messages: [
        { role: 'system', content: EXPLORER_SYSTEM_PROMPT },
        { role: 'user', content: 'Observation obs_1' },
      ],
      tools: EXPLORER_TOOL_SPECS,
    })

    expect(turn1.reasoningContent).toBe('Step 1 chain-of-thought: checking mobile table width.')

    const turn2 = await client.completeTurn({
      messages: [
        { role: 'system', content: EXPLORER_SYSTEM_PROMPT },
        { role: 'user', content: 'Observation obs_1' },
        {
          role: 'assistant',
          content: turn1.assistantText,
          reasoningContent: turn1.reasoningContent,
          tool_calls: turn1.toolCalls,
        },
        { role: 'tool', tool_call_id: 'ds_call_1', name: 'run_action_batch', content: '{"executed":1}' },
        { role: 'user', content: 'Observation obs_2' },
      ],
      tools: EXPLORER_TOOL_SPECS,
    })

    expect(turn2.reasoningContent).toBe('Step 2 complete.')
    const req2Messages = mock.requests[1]?.body.messages as Record<string, unknown>[]
    const assistantMsgInReq2 = req2Messages.find((m) => m.role === 'assistant')
    expect(assistantMsgInReq2?.reasoning_content).toBe('Step 1 chain-of-thought: checking mobile table width.')
  })
})
