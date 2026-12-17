import { describe, expect, it } from 'vitest'
import {
  classifyClawJudgeCall,
  createCodexShimCompletionHandler,
  detectUpstreamJudgeStdoutFailures,
  extractProxyEnv,
  formatMessagesPreservingRoles,
  startClawJudgeProxy,
  validateJudgeResponseContent,
} from '../src/claw-judge-shim.ts'
import { formatExecutedToolCall, formatExecutedToolCalls } from '../src/hachimi-runner.ts'

describe('Claw-Anything judge shim, silent-zero interception, and tool-name serialization', () => {
  it('enforces random bearer token auth, preserves message roles & params, and classifies extraction vs rubric calls', async () => {
    const captured: {
      kind: string
      roles: readonly string[]
      temperature: number | null
      maxTokens: number | null
    }[] = []

    const proxy = await startClawJudgeProxy({
      judgeVariant: 'hachimi_codex_shim',
      backend: 'codex_cli',
      effectiveModel: 'gpt-6.3-astra',
      reasoningEffort: 'medium',
      proxyConfigured: true,
      handler: async (req) => {
        captured.push({
          kind: req.kind,
          roles: req.messages.map((m) => m.role),
          temperature: req.temperature,
          maxTokens: req.maxTokens,
        })
        if (req.kind === 'extraction') {
          return { httpStatus: 200, content: '{"item_1": "March 17"}' }
        }
        return { httpStatus: 200, content: '{"reasoning": "Accurate and grounded.", "score": 0.9}' }
      },
    })

    try {
      // Unauthorized request fails closed with 401
      const unauth = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token' },
        body: JSON.stringify({ model: 'x', messages: [] }),
      })
      expect(unauth.status).toBe(401)

      // Wrong path returns 404
      const notFound = await fetch(`${proxy.baseUrl}/models`, {
        method: 'POST',
        headers: { authorization: `Bearer ${proxy.token}` },
      })
      expect(notFound.status).toBe(404)

      // Extraction call
      const extractRes = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${proxy.token}` },
        body: JSON.stringify({
          model: 'google/gemini-2.5-flash',
          temperature: 0,
          max_tokens: 8192,
          messages: [
            { role: 'system', content: 'You extract structured facts from an assistant trial transcript.' },
            { role: 'user', content: 'Output JSON only, item ids as keys' },
          ],
        }),
      })
      expect(extractRes.status).toBe(200)

      // Rubric call with multi-role messages
      const rubricRes = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${proxy.token}` },
        body: JSON.stringify({
          model: 'google/gemini-2.5-flash',
          temperature: 0,
          max_tokens: 16384,
          messages: [
            { role: 'system', content: 'You are an evaluation judge for an AI assistant.' },
            { role: 'user', content: 'Evaluate this transcript.' },
            { role: 'assistant', content: 'Prior context.' },
            { role: 'user', content: 'Score it.' },
          ],
        }),
      })
      expect(rubricRes.status).toBe(200)

      expect(captured).toEqual([
        { kind: 'extraction', roles: ['system', 'user'], temperature: 0, maxTokens: 8192 },
        { kind: 'rubric', roles: ['system', 'user', 'assistant', 'user'], temperature: 0, maxTokens: 16384 },
      ])

      const { effectiveJudge, judgingSucceeded } = proxy.summarize('task_score: 0.90\npassed: True', '')
      expect(judgingSucceeded).toBe(true)
      expect(effectiveJudge.judgeVariant).toBe('hachimi_codex_shim')
      expect(effectiveJudge.callsTotal).toBe(2)
      expect(effectiveJudge.callsSucceeded).toBe(2)
      expect(effectiveJudge.callsFailed).toBe(0)
      expect(effectiveJudge.extractionCalls).toBe(1)
      expect(effectiveJudge.rubricCalls).toBe(1)
      expect(effectiveJudge.parseFailures).toBe(0)
      expect(effectiveJudge.httpErrors).toBe(0)
    } finally {
      await proxy.close()
    }
  })

  it('fails closed on 0 calls, silent empty {} extraction, unparseable rubric, deadline exceeded, and upstream stdout error markers', async () => {
    // 1) Zero calls -> judgingSucceeded MUST be false!
    const zeroProxy = await startClawJudgeProxy({
      judgeVariant: 'hachimi_codex_shim',
      backend: 'codex_cli',
      effectiveModel: 'gpt-6.3-astra',
      reasoningEffort: 'medium',
      proxyConfigured: false,
      handler: async () => ({ httpStatus: 200, content: '{"reasoning":"ok","score":1.0}' }),
    })
    try {
      const sum = zeroProxy.summarize('task_score: 0.50\npassed: False', '')
      expect(sum.judgingSucceeded).toBe(false)
      expect(sum.effectiveJudge.callsTotal).toBe(0)
      expect(sum.effectiveJudge.failureReasons).toContain('zero_judge_calls')
    } finally {
      await zeroProxy.close()
    }

    // 2) Silent {} extraction + expired deadline -> fail closed!
    const silentProxy = await startClawJudgeProxy({
      judgeVariant: 'upstream_openai_compat',
      backend: 'upstream_openai_compat',
      effectiveModel: 'google/gemini-2.5-flash',
      reasoningEffort: null,
      proxyConfigured: false,
      handler: async () => ({ httpStatus: 200, content: '{}' }),
    })
    try {
      await fetch(`${silentProxy.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${silentProxy.token}` },
        body: JSON.stringify({
          model: 'google/gemini-2.5-flash',
          messages: [
            { role: 'system', content: 'You extract structured facts from an assistant trial transcript.' },
            { role: 'user', content: 'Output JSON only, item ids as keys' },
          ],
        }),
      })
      const sum = silentProxy.summarize('[judge-parse-fail] could not extract score', '')
      expect(sum.judgingSucceeded).toBe(false)
      expect(sum.effectiveJudge.parseFailures).toBe(1)
      expect(sum.effectiveJudge.callsFailed).toBe(1)
      expect(sum.effectiveJudge.failureReasons).toContain('upstream_stdout:judge_parse_fail')
    } finally {
      await silentProxy.close()
    }

    // 3) Deadline already expired -> returns 504 and flags deadlineExceeded!
    let abortReason: string | null = null
    const expiredProxy = await startClawJudgeProxy({
      judgeVariant: 'hachimi_codex_shim',
      backend: 'codex_cli',
      effectiveModel: 'gpt-6.3-astra',
      reasoningEffort: 'medium',
      proxyConfigured: false,
      deadlineMs: Date.now() - 10,
      onAbortGrading(reason) {
        abortReason = reason
      },
      handler: async () => ({ httpStatus: 200, content: '{"reasoning":"late","score":1}' }),
    })
    try {
      const res = await fetch(`${expiredProxy.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${expiredProxy.token}` },
        body: JSON.stringify({ model: 'gpt-6.3-astra', messages: [{ role: 'user', content: 'grade' }] }),
      })
      expect(res.status).toBe(504)
      expect(abortReason).toBe('judge_deadline_exceeded')
      const sum = expiredProxy.summarize('', '')
      expect(sum.judgingSucceeded).toBe(false)
      expect(sum.effectiveJudge.deadlineExceeded).toBe(true)
    } finally {
      await expiredProxy.close()
    }

    // Direct unit checks for validators and detectors
    expect(validateJudgeResponseContent('extraction', '{}').parseValid).toBe(false)
    expect(validateJudgeResponseContent('extraction', '{"a": "1"}').parseValid).toBe(true)
    expect(validateJudgeResponseContent('rubric', '').parseValid).toBe(false)
    expect(validateJudgeResponseContent('rubric', '{"reasoning": "bad", "score": 1.5}').parseValid).toBe(false)
    expect(validateJudgeResponseContent('rubric', '```json\n{"reasoning": "good", "score": 0.75}\n```').parseValid).toBe(true)
    expect(classifyClawJudgeCall([{ role: 'system', content: 'scoring ONE answer-sheet item' }])).toBe('rubric_item')
    expect(detectUpstreamJudgeStdoutFailures('[judge-error] RuntimeError', '')).toEqual(['judge_error'])
  })

  it('forwards proxy env vars and invokes codex exec -s read-only --ephemeral with pinned model, reasoning effort, and role-preserved messages', async () => {
    let seenArgs: string[] = []
    let seenEnv: NodeJS.ProcessEnv | undefined
    let seenInput: string | undefined

    const handler = createCodexShimCompletionHandler({
      model: 'gpt-6.3-astra',
      reasoningEffort: 'high',
      sourceEnv: {
        HOME: '/tmp/test-home',
        PATH: '/usr/bin:/opt/homebrew/bin',
        http_proxy: 'http://127.0.0.1:7890',
        https_proxy: 'http://127.0.0.1:7890',
        ALL_PROXY: 'socks5://127.0.0.1:7891',
        NO_PROXY: 'localhost,127.0.0.1',
      },
      commandRunner: async (_cmd, args, opts) => {
        seenArgs = args
        seenEnv = opts?.env
        seenInput = opts?.input
        return { exitCode: 0, output: '{"reasoning": "Verified.", "score": 0.85}', errors: '' }
      },
    })

    const res = await handler({
      kind: 'rubric',
      requestModel: 'google/gemini-2.5-flash',
      effectiveModel: 'gpt-6.3-astra',
      messages: [
        { role: 'system', content: 'System rubric rules' },
        { role: 'user', content: 'User transcript' },
      ],
      temperature: 0,
      maxTokens: 16384,
      rawBody: {},
      remainingMs: 30_000,
    })

    expect(res.httpStatus).toBe(200)
    expect(res.effectiveModel).toBe('gpt-6.3-astra')
    expect(seenArgs).toContain('codex')
    expect(seenArgs).toContain('exec')
    expect(seenArgs).toContain('-s')
    expect(seenArgs).toContain('read-only')
    expect(seenArgs).toContain('--ephemeral')
    expect(seenArgs).toContain('gpt-6.3-astra')
    expect(seenArgs).toContain('model_reasoning_effort="high"')
    expect(seenArgs).toContain('--output-schema')
    expect(seenEnv?.http_proxy).toBe('http://127.0.0.1:7890')
    expect(seenEnv?.https_proxy).toBe('http://127.0.0.1:7890')
    expect(seenEnv?.ALL_PROXY).toBe('socks5://127.0.0.1:7891')
    expect(seenEnv?.NO_PROXY).toBe('localhost,127.0.0.1')
    expect(seenInput).toContain('ROLE=SYSTEM BEGIN')
    expect(seenInput).toContain('System rubric rules')
    expect(seenInput).toContain('ROLE=USER BEGIN')
    expect(seenInput).toContain('User transcript')
    expect(extractProxyEnv({ HTTPS_PROXY: 'http://127.0.0.1:7890' }).proxyConfigured).toBe(true)
    expect(extractProxyEnv({ NO_PROXY: 'localhost' }).proxyConfigured).toBe(false)
    expect(formatMessagesPreservingRoles([{ role: 'assistant', content: 'hi' }])).toContain('ROLE=ASSISTANT')
  })

  it('serializes executed tool calls using `.tool` (never `undefined(read,ok)`) and rejects missing tool names', () => {
    const formatted = formatExecutedToolCalls([
      { tool: 'gmail_list_messages', access: 'read', ok: true, durationMs: 12 },
      { tool: 'scheduler_update_job', access: 'write', ok: false, durationMs: 25 },
    ])
    expect(formatted).toEqual([
      'gmail_list_messages(read,ok)',
      'scheduler_update_job(write,err)',
    ])
    expect(formatted.join(',')).not.toContain('undefined(')
    expect(() =>
      formatExecutedToolCall({
        tool: '',
        access: 'read',
        ok: true,
        durationMs: 1,
      }),
    ).toThrow(/missing a valid 'tool' name/u)
  })
})
