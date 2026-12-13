import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runIsolatedCommand } from '../../hachimi-ctl/src/isolated-process.ts'
import type {
  ClawAnythingEffectiveJudge,
  ClawAnythingJudgeCallRecord,
  ClawAnythingJudgeVariant,
} from './types.ts'

export const CLAW_CODEX_SHIM_DEFAULT_MODEL = 'gpt-6.2-astra'
export const CLAW_CODEX_SHIM_DEFAULT_REASONING_EFFORT = 'medium'
export const CLAW_DEFAULT_GRADING_TIMEOUT_MS = 240_000

export const CLAW_JUDGE_PROXY_ENV_KEYS = [
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
] as const

const hachimiRepoRoot = fileURLToPath(new URL('../../..', import.meta.url))

export type OpenAIChatMessage = {
  readonly role: string
  readonly content: unknown
}

export type ClawJudgeCompletionRequest = {
  readonly kind: ClawAnythingJudgeCallRecord['kind']
  readonly requestModel: string
  readonly effectiveModel: string
  readonly messages: readonly OpenAIChatMessage[]
  readonly temperature: number | null
  readonly maxTokens: number | null
  readonly rawBody: Readonly<Record<string, unknown>>
  readonly remainingMs: number
}

export type ClawJudgeCompletionResult = {
  readonly httpStatus: number
  readonly content: string | null
  readonly effectiveModel?: string
  readonly error?: string
}

export type ClawJudgeCompletionHandler = (
  req: ClawJudgeCompletionRequest,
) => Promise<ClawJudgeCompletionResult>

export function extractProxyEnv(sourceEnv: Readonly<Record<string, string | undefined>>): {
  readonly env: Record<string, string>
  readonly proxyConfigured: boolean
} {
  const env: Record<string, string> = {}
  let proxyConfigured = false
  for (const key of CLAW_JUDGE_PROXY_ENV_KEYS) {
    const val = sourceEnv[key]
    if (val && val.trim()) {
      env[key] = val
      if (key.toLowerCase() !== 'no_proxy') {
        proxyConfigured = true
      }
    }
  }
  return { env, proxyConfigured }
}

function messageContentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object' && 'text' in part && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text
        }
        return JSON.stringify(part)
      })
      .join('\n')
  }
  if (content == null) return ''
  return JSON.stringify(content)
}

export function classifyClawJudgeCall(
  messages: readonly OpenAIChatMessage[],
): ClawAnythingJudgeCallRecord['kind'] {
  const systemText = messages
    .filter((m) => m.role === 'system')
    .map((m) => messageContentToText(m.content))
    .join('\n')
    .toLowerCase()
  const userText = messages
    .filter((m) => m.role === 'user')
    .map((m) => messageContentToText(m.content))
    .join('\n')
    .toLowerCase()

  if (
    systemText.includes('extract structured facts')
    || userText.includes('output json only, item ids as keys')
  ) {
    return 'extraction'
  }
  if (systemText.includes('scoring one answer-sheet item')) {
    return 'rubric_item'
  }
  return 'rubric'
}

function stripMarkdownFences(raw: string): string {
  return raw
    .trim()
    .replace(/^```(?:json)?\s*/u, '')
    .replace(/\s*```$/u, '')
    .trim()
}

/**
 * Mirrors upstream `claw_anything/graders/llm_judge.py` parsing rules (`_parse_score_json`
 * and `extract_json`) so silent `{}` or `0.0` fallbacks are caught deterministically.
 */
export function validateJudgeResponseContent(
  kind: ClawAnythingJudgeCallRecord['kind'],
  rawContent: string | null,
): { readonly parseValid: boolean; readonly error?: string } {
  if (rawContent === null || !rawContent.trim()) {
    return { parseValid: false, error: 'empty_judge_response' }
  }
  const stripped = stripMarkdownFences(rawContent)
  if (!stripped) {
    return { parseValid: false, error: 'empty_judge_response' }
  }

  if (kind === 'extraction') {
    let parsed: unknown = null
    try {
      parsed = JSON.parse(stripped)
    } catch {
      const match = /\{[\s\S]*\}/u.exec(stripped)
      if (match) {
        try {
          parsed = JSON.parse(match[0])
        } catch {
          parsed = null
        }
      }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { parseValid: false, error: 'invalid_extraction_json' }
    }
    if (Object.keys(parsed as Record<string, unknown>).length === 0) {
      return { parseValid: false, error: 'empty_extraction_object' }
    }
    return { parseValid: true }
  }

  let score: number | null = null
  try {
    const parsed: unknown = JSON.parse(stripped)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'score' in parsed) {
      const candidate = Number((parsed as Record<string, unknown>).score)
      if (Number.isFinite(candidate)) {
        score = candidate
      }
    }
  } catch {
    // Fall through to upstream regex check.
  }
  if (score === null) {
    const matches = [...stripped.matchAll(/"score"\s*:\s*([0-9]*\.?[0-9]+)/gu)]
    const last = matches.at(-1)
    if (last?.[1]) {
      const candidate = Number(last[1])
      if (Number.isFinite(candidate)) {
        score = candidate
      }
    }
  }
  if (score === null || score < 0 || score > 1) {
    return { parseValid: false, error: 'unparseable_rubric_score' }
  }
  return { parseValid: true }
}

const UPSTREAM_SILENT_FAILURE_PATTERNS: readonly { readonly label: string; readonly regex: RegExp }[] = [
  { label: 'judge_parse_fail', regex: /\[judge-parse-fail\]/u },
  { label: 'judge_error', regex: /\[judge-error\]/u },
  { label: 'judge_fatal', regex: /\[judge-fatal\]/u },
  { label: 'answer_sheet_fill_fatal', regex: /\[answer_sheet_fill-fatal\]/u },
  { label: 'judge_item_fatal', regex: /\[judge_item-fatal\]/u },
  { label: 'parse_fail_marker', regex: /\[parse-fail\]/u },
  { label: 'judge_item_failed', regex: /\bjudge_item failed:/u },
  { label: 'answer_sheet_fill_failed', regex: /\banswer_sheet_fill failed:/u },
]

export function detectUpstreamJudgeStdoutFailures(stdout: string, stderr: string): readonly string[] {
  const combined = `${stdout}\n${stderr}`
  const found: string[] = []
  for (const { label, regex } of UPSTREAM_SILENT_FAILURE_PATTERNS) {
    if (regex.test(combined)) {
      found.push(label)
    }
  }
  return found
}

export function formatMessagesPreservingRoles(messages: readonly OpenAIChatMessage[]): string {
  return messages
    .map((msg, idx) => {
      const role = String(msg.role || 'user').toUpperCase()
      const body = messageContentToText(msg.content)
      return [
        `===== HACHIMI_JUDGE_MESSAGE_${idx + 1} ROLE=${role} BEGIN =====`,
        body,
        `===== HACHIMI_JUDGE_MESSAGE_${idx + 1} ROLE=${role} END =====`,
      ].join('\n')
    })
    .join('\n\n')
}

const RUBRIC_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    reasoning: { type: 'string' },
    score: { type: 'number' },
  },
  required: ['reasoning', 'score'],
  additionalProperties: false,
} as const

export function createCodexShimCompletionHandler(options: {
  readonly model?: string
  readonly reasoningEffort?: string
  readonly clawRepoDir?: string
  readonly sourceEnv?: Readonly<Record<string, string | undefined>>
  readonly commandRunner?: typeof runIsolatedCommand
}): ClawJudgeCompletionHandler {
  const effectiveModel = options.model ?? CLAW_CODEX_SHIM_DEFAULT_MODEL
  const reasoningEffort = options.reasoningEffort ?? CLAW_CODEX_SHIM_DEFAULT_REASONING_EFFORT
  const sourceEnv = options.sourceEnv ?? process.env
  const runner = options.commandRunner ?? runIsolatedCommand

  return async (req: ClawJudgeCompletionRequest): Promise<ClawJudgeCompletionResult> => {
    const cwd = await mkdtemp(join(tmpdir(), 'hachimi-claw-codex-judge-'))
    try {
      const args = [
        'exec',
        '-m',
        effectiveModel,
        '-c',
        `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`,
        '-s',
        'read-only',
        '--skip-git-repo-check',
        '--ephemeral',
        '--ignore-user-config',
        '--ignore-rules',
        '-c',
        'project_doc_max_bytes=0',
        '--disable',
        'memories',
        '--disable',
        'plugins',
        '--disable',
        'apps',
        '--disable',
        'shell_tool',
        '--disable',
        'unified_exec',
      ]

      if (req.kind === 'rubric' || req.kind === 'rubric_item') {
        await writeFile(join(cwd, 'schema.json'), JSON.stringify(RUBRIC_OUTPUT_SCHEMA), { mode: 0o600 })
        args.push('--output-schema', 'schema.json')
      }
      args.push('-')

      const promptParts = [
        'Respond strictly according to the system and user instructions below.',
        'Output valid JSON only with no extra commentary outside JSON.',
        formatMessagesPreservingRoles(req.messages),
      ]
      const promptBody = promptParts.join('\n\n')

      const denyPaths: string[] = []
      try {
        denyPaths.push(await realpath(hachimiRepoRoot))
      } catch {
        // Ignore if repo root cannot be resolved.
      }
      if (options.clawRepoDir) {
        try {
          denyPaths.push(await realpath(options.clawRepoDir))
        } catch {
          // Ignore if benchmark repo cannot be resolved.
        }
      }

      const mac = process.platform === 'darwin'
      const command = mac ? '/usr/bin/sandbox-exec' : 'bwrap'
      let isolation: string[]
      if (mac) {
        const params: string[] = []
        const clauses: string[] = []
        denyPaths.forEach((p, idx) => {
          const name = `DENY_${idx}`
          params.push('-D', `${name}=${p}`)
          clauses.push(`(deny file-read* (subpath (param "${name}")))`)
        })
        isolation = [...params, '-p', `(version 1)(allow default)${clauses.join('')}`]
      } else {
        const tmpfsMounts = denyPaths.flatMap((p) => ['--tmpfs', p])
        isolation = [
          '--die-with-parent',
          '--unshare-pid',
          '--bind',
          '/',
          '/',
          '--proc',
          '/proc',
          ...tmpfsMounts,
          '--chdir',
          cwd,
          '--',
        ]
      }

      const { env: proxyEnv } = extractProxyEnv(sourceEnv)
      const childEnv: NodeJS.ProcessEnv = {
        HOME: sourceEnv.HOME ?? homedir(),
        PATH: sourceEnv.PATH ?? process.env.PATH,
        ...(sourceEnv.CODEX_HOME ? { CODEX_HOME: sourceEnv.CODEX_HOME } : {}),
        ...(sourceEnv.SSL_CERT_FILE ? { SSL_CERT_FILE: sourceEnv.SSL_CERT_FILE } : {}),
        ...(sourceEnv.NODE_EXTRA_CA_CERTS ? { NODE_EXTRA_CA_CERTS: sourceEnv.NODE_EXTRA_CA_CERTS } : {}),
        LANG: 'en_US.UTF-8',
        ...proxyEnv,
      }

      const timeoutMs = Math.max(1_000, Math.min(req.remainingMs, 180_000))
      const res = await runner(command, [...isolation, 'codex', ...args], {
        cwd,
        env: childEnv,
        input: promptBody,
        signal: AbortSignal.timeout(timeoutMs),
      })

      if (res.exitCode !== 0) {
        return {
          httpStatus: 502,
          content: null,
          effectiveModel,
          error: `codex_exec_exit_${String(res.exitCode)}:${(res.errors || res.output).slice(0, 240)}`,
        }
      }
      return {
        httpStatus: 200,
        content: res.output.trim(),
        effectiveModel,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        httpStatus: 502,
        content: null,
        effectiveModel,
        error: `codex_exec_error:${message.slice(0, 240)}`,
      }
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  }
}

function isLocalhostUrl(urlString: string): boolean {
  try {
    const host = new URL(urlString).hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '::1'
  } catch {
    return false
  }
}

export function createUpstreamOpenAICompatHandler(options: {
  readonly baseUrl: string
  readonly apiKey: string
  readonly model: string
  readonly pythonPath?: string
  readonly sourceEnv?: Readonly<Record<string, string | undefined>>
}): ClawJudgeCompletionHandler {
  const normalizedBase = options.baseUrl.replace(/\/+$/u, '')
  const endpoint = `${normalizedBase}/chat/completions`
  const sourceEnv = options.sourceEnv ?? process.env
  const { env: proxyEnv, proxyConfigured } = extractProxyEnv(sourceEnv)

  return async (req: ClawJudgeCompletionRequest): Promise<ClawJudgeCompletionResult> => {
    const forwardBody: Record<string, unknown> = {
      ...req.rawBody,
      model: options.model || req.requestModel,
      messages: req.messages,
    }
    const timeoutMs = Math.max(1_000, Math.min(req.remainingMs, 180_000))

    // Use httpx via benchmark Python venv when an external HTTP(S)/SOCKS proxy is configured
    // for non-localhost endpoints, ensuring full proxy compatibility without extra npm deps.
    if (proxyConfigured && !isLocalhostUrl(endpoint) && options.pythonPath) {
      const pyScript = [
        'import json, os, sys, httpx',
        'payload = json.loads(sys.stdin.read())',
        'headers = {"Authorization": f"Bearer {os.environ[\'HACHIMI_UPSTREAM_JUDGE_KEY\']}", "Content-Type": "application/json"}',
        'with httpx.Client(trust_env=True, timeout=payload["timeoutSec"]) as client:',
        '    r = client.post(payload["url"], headers=headers, json=payload["body"])',
        '    print(json.dumps({"status": r.status_code, "text": r.text}))',
      ].join('\n')

      try {
        const res = await runIsolatedCommand(options.pythonPath, ['-c', pyScript], {
          env: {
            PATH: sourceEnv.PATH ?? process.env.PATH,
            HOME: sourceEnv.HOME ?? homedir(),
            LANG: 'C.UTF-8',
            ...proxyEnv,
            HACHIMI_UPSTREAM_JUDGE_KEY: options.apiKey,
          },
          input: JSON.stringify({
            url: endpoint,
            body: forwardBody,
            timeoutSec: Math.max(1, Math.ceil(timeoutMs / 1000)),
          }),
          signal: AbortSignal.timeout(timeoutMs + 5_000),
        })
        if (res.exitCode !== 0) {
          return {
            httpStatus: 502,
            content: null,
            effectiveModel: options.model,
            error: `upstream_proxy_exit_${String(res.exitCode)}:${res.errors.slice(0, 240)}`,
          }
        }
        const envelope = JSON.parse(res.output) as { status: number; text: string }
        return parseUpstreamCompletionHttp(envelope.status, envelope.text, options.model)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return {
          httpStatus: 502,
          content: null,
          effectiveModel: options.model,
          error: `upstream_proxy_error:${message.slice(0, 240)}`,
        }
      }
    }

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${options.apiKey}`,
        },
        body: JSON.stringify(forwardBody),
        signal: AbortSignal.timeout(timeoutMs),
      })
      const text = await response.text()
      return parseUpstreamCompletionHttp(response.status, text, options.model)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        httpStatus: 502,
        content: null,
        effectiveModel: options.model,
        error: `upstream_fetch_error:${message.slice(0, 240)}`,
      }
    }
  }
}

function parseUpstreamCompletionHttp(
  status: number,
  bodyText: string,
  fallbackModel: string,
): ClawJudgeCompletionResult {
  if (status >= 400) {
    return {
      httpStatus: status,
      content: null,
      effectiveModel: fallbackModel,
      error: `upstream_http_${status}:${bodyText.slice(0, 240)}`,
    }
  }
  try {
    const parsed = JSON.parse(bodyText) as {
      model?: string
      choices?: { message?: { content?: string | null } }[]
    }
    const content = parsed.choices?.[0]?.message?.content ?? null
    return {
      httpStatus: status,
      content: typeof content === 'string' ? content : null,
      effectiveModel: typeof parsed.model === 'string' && parsed.model ? parsed.model : fallbackModel,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      httpStatus: 502,
      content: null,
      effectiveModel: fallbackModel,
      error: `upstream_invalid_json:${message.slice(0, 200)}`,
    }
  }
}

export type ClawJudgeProxyOptions = {
  readonly judgeVariant: Exclude<ClawAnythingJudgeVariant, 'none'>
  readonly backend: 'upstream_openai_compat' | 'codex_cli'
  readonly effectiveModel: string
  readonly reasoningEffort: string | null
  readonly proxyConfigured: boolean
  readonly handler: ClawJudgeCompletionHandler
  readonly deadlineMs?: number
  readonly maxRepeatedFailures?: number
  readonly onAbortGrading?: (reason: string) => void
}

export type ActiveClawJudgeProxy = {
  readonly port: number
  readonly baseUrl: string
  readonly token: string
  readonly configPath: string
  readonly calls: readonly ClawAnythingJudgeCallRecord[]
  summarize(stdout: string, stderr: string, options?: { readonly deadlineExceeded?: boolean }): {
    readonly effectiveJudge: ClawAnythingEffectiveJudge
    readonly judgingSucceeded: boolean
  }
  close(): Promise<void>
}

function constantTimeBearerCheck(authHeader: string | undefined, expectedToken: string): boolean {
  const expected = Buffer.from(`Bearer ${expectedToken}`, 'utf8')
  const actual = Buffer.from(authHeader ?? '', 'utf8')
  if (expected.length !== actual.length) return false
  return timingSafeEqual(expected, actual)
}

async function readRequestBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer))
  }
  return Buffer.concat(chunks).toString('utf8')
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const raw = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', Buffer.byteLength(raw))
  res.end(raw)
}

/**
 * Starts an ephemeral loopback (`127.0.0.1:0`) OpenAI-compatible `/v1/chat/completions`
 * intercepting server with a random per-run bearer token for out-of-process Claw-Anything
 * grading. Tracks every extraction & rubric call, preserves roles & params, enforces a
 * bounded deadline, and intercepts upstream `llm_judge.py` silent `{}` / `0` failures.
 */
export async function startClawJudgeProxy(
  options: ClawJudgeProxyOptions,
): Promise<ActiveClawJudgeProxy> {
  const token = randomBytes(24).toString('base64url')
  const tempDir = await mkdtemp(join(tmpdir(), 'hachimi-claw-judge-proxy-'))
  const configPath = join(tempDir, 'judge-config.yaml')
  const deadlineMs = options.deadlineMs ?? Date.now() + CLAW_DEFAULT_GRADING_TIMEOUT_MS
  const maxRepeatedFailures = Math.max(1, options.maxRepeatedFailures ?? 3)

  const calls: ClawAnythingJudgeCallRecord[] = []
  const failuresByRequestHash = new Map<string, number>()
  let retryExhausted = false
  let deadlineExceeded = false
  let closed = false

  const server: Server = createServer((req, res) => {
    void (async () => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        sendJson(res, 404, { error: { message: 'not_found' } })
        return
      }
      if (!constantTimeBearerCheck(req.headers.authorization, token)) {
        sendJson(res, 401, { error: { message: 'unauthorized' } })
        return
      }

      const rawText = await readRequestBody(req)
      let rawBody: Record<string, unknown>
      try {
        const parsed: unknown = JSON.parse(rawText || '{}')
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Request body must be a JSON object')
        }
        rawBody = parsed as Record<string, unknown>
      } catch (error) {
        sendJson(res, 400, {
          error: { message: error instanceof Error ? error.message : 'invalid_json' },
        })
        return
      }

      const rawMessages = Array.isArray(rawBody.messages) ? rawBody.messages : []
      const messages: OpenAIChatMessage[] = rawMessages
        .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
        .map((m) => ({
          role: typeof m.role === 'string' ? m.role : 'user',
          content: m.content,
        }))

      const kind = classifyClawJudgeCall(messages)
      const requestModel = typeof rawBody.model === 'string' ? rawBody.model : options.effectiveModel
      const temperature = typeof rawBody.temperature === 'number' ? rawBody.temperature : null
      const maxTokens = typeof rawBody.max_tokens === 'number' ? rawBody.max_tokens : null
      const requestHash = createHash('sha256')
        .update(JSON.stringify({ model: requestModel, messages }))
        .digest('hex')
      const callIndex = calls.length + 1
      const started = performance.now()
      const remainingMs = deadlineMs - Date.now()

      if (remainingMs <= 0) {
        deadlineExceeded = true
        calls.push({
          index: callIndex,
          kind,
          requestModel,
          effectiveModel: options.effectiveModel,
          messageRoles: messages.map((m) => m.role),
          temperature,
          maxTokens,
          httpStatus: 504,
          ok: false,
          parseValid: false,
          latencyMs: 0,
          responseLength: 0,
          error: 'judge_deadline_exceeded',
        })
        sendJson(res, 504, { error: { message: 'judge_deadline_exceeded' } })
        options.onAbortGrading?.('judge_deadline_exceeded')
        return
      }

      const completion = await options.handler({
        kind,
        requestModel,
        effectiveModel: options.effectiveModel,
        messages,
        temperature,
        maxTokens,
        rawBody,
        remainingMs,
      })
      const latencyMs = Math.round(performance.now() - started)
      const effectiveModel = completion.effectiveModel ?? options.effectiveModel
      const httpOk = completion.httpStatus >= 200 && completion.httpStatus < 300

      if (!httpOk) {
        const failCount = (failuresByRequestHash.get(requestHash) ?? 0) + 1
        failuresByRequestHash.set(requestHash, failCount)
        calls.push({
          index: callIndex,
          kind,
          requestModel,
          effectiveModel,
          messageRoles: messages.map((m) => m.role),
          temperature,
          maxTokens,
          httpStatus: completion.httpStatus,
          ok: false,
          parseValid: false,
          latencyMs,
          responseLength: completion.content?.length ?? 0,
          error: completion.error ?? `http_${completion.httpStatus}`,
        })
        sendJson(res, completion.httpStatus, {
          error: { message: completion.error ?? `http_${completion.httpStatus}` },
        })
        if (failCount >= maxRepeatedFailures) {
          retryExhausted = true
          options.onAbortGrading?.('judge_retry_exhausted')
        }
        return
      }

      const content = completion.content ?? ''
      const validation = validateJudgeResponseContent(kind, content)
      calls.push({
        index: callIndex,
        kind,
        requestModel,
        effectiveModel,
        messageRoles: messages.map((m) => m.role),
        temperature,
        maxTokens,
        httpStatus: 200,
        ok: validation.parseValid,
        parseValid: validation.parseValid,
        latencyMs,
        responseLength: content.length,
        ...(validation.error ? { error: validation.error } : {}),
      })

      sendJson(res, 200, {
        id: `chatcmpl-${randomUUID()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: effectiveModel,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
        },
      })
    })().catch((error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error)
      if (!res.headersSent) {
        sendJson(res, 500, { error: { message: msg } })
      }
    })
  })

  try {
    await new Promise<void>((resolveReady, rejectReady) => {
      server.once('error', rejectReady)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', rejectReady)
        resolveReady()
      })
    })

    const address = server.address()
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind ephemeral Claw judge proxy port')
    }
    const port = address.port
    const baseUrl = `http://127.0.0.1:${port}/v1`

    // Ephemeral config pointing upstream `claw-anything grade` strictly to our loopback proxy.
    const configYaml = [
      'judge:',
      '  enabled: true',
      `  api_key: ${JSON.stringify(token)}`,
      `  base_url: ${JSON.stringify(baseUrl)}`,
      `  model_id: ${JSON.stringify(options.effectiveModel)}`,
      '  tls_verify: true',
      'logging:',
      '  llm_log: false',
      '',
    ].join('\n')
    await writeFile(configPath, configYaml, { mode: 0o600, encoding: 'utf8' })

    return {
      port,
      baseUrl,
      token,
      configPath,
      calls,
      summarize(stdout: string, stderr: string, sumOpts?: { readonly deadlineExceeded?: boolean }) {
        const callsTotal = calls.length
        const callsSucceeded = calls.filter((c) => c.ok && c.parseValid).length
        const callsFailed = callsTotal - callsSucceeded
        const extractionCalls = calls.filter((c) => c.kind === 'extraction').length
        const rubricCalls = calls.filter((c) => c.kind === 'rubric' || c.kind === 'rubric_item').length
        const parseFailures = calls.filter((c) => c.httpStatus >= 200 && c.httpStatus < 300 && !c.parseValid).length
        const httpErrors = calls.filter((c) => c.httpStatus < 200 || c.httpStatus >= 300).length
        const effectiveDeadlineExceeded = deadlineExceeded || Boolean(sumOpts?.deadlineExceeded)
        const stdoutMarkers = detectUpstreamJudgeStdoutFailures(stdout, stderr)

        const failureReasons: string[] = []
        if (callsTotal === 0) failureReasons.push('zero_judge_calls')
        if (httpErrors > 0) failureReasons.push(`judge_http_errors:${httpErrors}`)
        if (parseFailures > 0) failureReasons.push(`judge_parse_failures:${parseFailures}`)
        if (retryExhausted) failureReasons.push('judge_retry_exhausted')
        if (effectiveDeadlineExceeded) failureReasons.push('judge_deadline_exceeded')
        for (const marker of stdoutMarkers) {
          failureReasons.push(`upstream_stdout:${marker}`)
        }

        const effectiveJudge: ClawAnythingEffectiveJudge = {
          judgeVariant: options.judgeVariant,
          backend: options.backend,
          model: options.effectiveModel,
          reasoningEffort: options.reasoningEffort,
          proxyConfigured: options.proxyConfigured,
          callsTotal,
          callsSucceeded,
          callsFailed,
          extractionCalls,
          rubricCalls,
          parseFailures,
          httpErrors,
          retryExhausted,
          deadlineExceeded: effectiveDeadlineExceeded,
          failureReasons,
          calls: [...calls],
        }

        const judgingSucceeded =
          callsTotal > 0
          && callsFailed === 0
          && parseFailures === 0
          && httpErrors === 0
          && !retryExhausted
          && !effectiveDeadlineExceeded
          && stdoutMarkers.length === 0

        return { effectiveJudge, judgingSucceeded }
      },
      async close() {
        if (closed) return
        closed = true
        await new Promise<void>((resolveClose) => {
          server.close(() => resolveClose())
        })
        await rm(tempDir, { recursive: true, force: true })
      },
    }
  } catch (error) {
    server.close()
    await rm(tempDir, { recursive: true, force: true })
    throw error
  }
}

export function createDisabledEffectiveJudge(): ClawAnythingEffectiveJudge {
  return {
    judgeVariant: 'none',
    backend: 'none',
    model: null,
    reasoningEffort: null,
    proxyConfigured: false,
    callsTotal: 0,
    callsSucceeded: 0,
    callsFailed: 0,
    extractionCalls: 0,
    rubricCalls: 0,
    parseFailures: 0,
    httpErrors: 0,
    retryExhausted: false,
    deadlineExceeded: false,
    failureReasons: ['judge_disabled'],
    calls: [],
  }
}
