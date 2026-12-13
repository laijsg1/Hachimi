import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { runIsolatedCommand } from '@hachimi/ctl/isolated-process'
import { repository } from '../core/storage.ts'
import {
  BENCHMARK_JUDGE_PARSER_VERSIONS,
  DEFAULT_JUDGE_MODEL,
  DEFAULT_JUDGE_REASONING_EFFORT,
  getBenchmarkJudgeMetadata,
} from './judge-prompts.ts'
import type {
  EffectiveJudgeMetadata,
  JudgeBackendKind,
  PublicMemoryBenchmark,
} from './types.ts'

export const CODEX_JUDGE_PROXY_ENV_KEYS = [
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
] as const

export function isProxyConfigured(sourceEnv: NodeJS.ProcessEnv = process.env): boolean {
  return ['http_proxy', 'https_proxy', 'all_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'].some((key) =>
    Boolean(sourceEnv[key]?.trim()),
  )
}

export function buildCodexJudgeEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  options: { homeDir?: string } = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: options.homeDir ?? homedir(),
    PATH: sourceEnv.PATH,
    CODEX_HOME: sourceEnv.CODEX_HOME,
    LANG: 'en_US.UTF-8',
  }
  for (const key of CODEX_JUDGE_PROXY_ENV_KEYS) {
    const value = sourceEnv[key]
    if (value) env[key] = value
  }
  return env
}

export type JudgeCallInput = {
  systemPrompt?: string
  userPrompt: string
  jsonSchema?: Record<string, unknown>
}

export type JudgeCallOutput = {
  text: string
  usage?: {
    inputTokens?: number
    outputTokens?: number
  }
}

export type JudgeBackend = {
  backend?: JudgeBackendKind
  model: string
  reasoningEffort?: string
  proxyConfigured?: boolean
  call: (input: JudgeCallInput) => Promise<JudgeCallOutput>
}

export function resolveEffectiveJudgeMetadata(
  benchmark: PublicMemoryBenchmark,
  backend: JudgeBackend | null,
  options: { skipped?: boolean; env?: NodeJS.ProcessEnv } = {},
): EffectiveJudgeMetadata {
  const skipped = Boolean(options.skipped || !backend)
  const meta = getBenchmarkJudgeMetadata(benchmark, {
    ...(backend?.model && { model: backend.model }),
    ...(backend?.reasoningEffort && { reasoningEffort: backend.reasoningEffort }),
  })
  return {
    backend: skipped ? 'none' : (backend?.backend ?? 'custom'),
    model: skipped ? null : (backend?.model ?? null),
    reasoningEffort: skipped ? null : (backend?.reasoningEffort ?? null),
    rubricHash: meta.rubricHash,
    promptVersion: meta.promptVersion,
    parserVersion: BENCHMARK_JUDGE_PARSER_VERSIONS[benchmark],
    proxyConfigured: backend?.proxyConfigured ?? isProxyConfigured(options.env ?? process.env),
    skipped,
  }
}

/**
 * Sandboxed Codex CLI judge backend matching `tools/evals/src/adapters/hachimi/memory-judge.ts`.
 * Hides the repository checkout from the judge process, disables all tools/plugins, and forwards proxy vars.
 */
export function createCodexPublicMemoryJudge(options: {
  model?: string
  reasoningEffort?: string
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
} = {}): JudgeBackend {
  const model = options.model ?? DEFAULT_JUDGE_MODEL
  const reasoningEffort = options.reasoningEffort ?? DEFAULT_JUDGE_REASONING_EFFORT
  const timeoutMs = options.timeoutMs ?? 180_000
  const sourceEnv = options.env ?? process.env

  return {
    backend: 'codex_cli',
    model,
    reasoningEffort,
    proxyConfigured: isProxyConfigured(sourceEnv),
    async call(input: JudgeCallInput): Promise<JudgeCallOutput> {
      const cwd = await mkdtemp(join(tmpdir(), 'hachimi-pub-memory-judge-'))
      try {
        const args = [
          'exec',
          '-m',
          model,
          '-c',
          'model_reasoning_effort=' + JSON.stringify(reasoningEffort),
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
        if (input.jsonSchema) {
          await writeFile(join(cwd, 'schema.json'), JSON.stringify(input.jsonSchema), { mode: 0o600 })
          args.push('--output-schema', 'schema.json')
        }
        args.push('-')

        const repo = await realpath(repository)
        const mac = process.platform === 'darwin'
        const command = mac ? '/usr/bin/sandbox-exec' : 'bwrap'
        const isolation = mac
          ? ['-D', 'REPO=' + repo, '-p', '(version 1)(allow default)(deny file-read* (subpath (param "REPO")))']
          : ['--die-with-parent', '--unshare-pid', '--bind', '/', '/', '--proc', '/proc', '--tmpfs', repo, '--chdir', cwd, '--']

        const promptBody = input.systemPrompt
          ? `${input.systemPrompt.trim()}\n\n${input.userPrompt.trim()}`
          : input.userPrompt

        const { exitCode, output, errors } = await runIsolatedCommand(command, [...isolation, 'codex', ...args], {
          cwd,
          env: buildCodexJudgeEnv(sourceEnv),
          input: promptBody,
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (exitCode !== 0) {
          throw new Error(`codex_judge_exit_${exitCode}:${errors.slice(0, 200)}`)
        }
        return { text: output.trim() }
      } finally {
        await rm(cwd, { recursive: true, force: true })
      }
    },
  }
}

/**
 * Optional OpenAI-compatible HTTP judge backend (configured via `apiUrl`, `apiKey`, `model`).
 */
export function createOpenAICompatibleJudge(options: {
  apiUrl: string
  apiKey: string
  model: string
  reasoningEffort?: string
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
}): JudgeBackend {
  const timeoutMs = options.timeoutMs ?? 120_000
  const sourceEnv = options.env ?? process.env
  return {
    backend: 'openai_compatible_http',
    model: options.model,
    ...(options.reasoningEffort && { reasoningEffort: options.reasoningEffort }),
    proxyConfigured: isProxyConfigured(sourceEnv),
    async call(input: JudgeCallInput): Promise<JudgeCallOutput> {
      const messages: Array<{ role: 'system' | 'user'; content: string }> = []
      if (input.systemPrompt) messages.push({ role: 'system', content: input.systemPrompt })
      messages.push({ role: 'user', content: input.userPrompt })
      const response = await fetch(options.apiUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${options.apiKey}`,
        },
        body: JSON.stringify({
          model: options.model,
          temperature: 0,
          messages,
          ...(input.jsonSchema && { response_format: { type: 'json_object' } }),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      const raw = await response.text()
      if (!response.ok) {
        throw new Error(`http_judge_${response.status}:${raw.slice(0, 200)}`)
      }
      const parsed = JSON.parse(raw) as {
        choices?: Array<{ message?: { content?: string } }>
        usage?: { prompt_tokens?: number; completion_tokens?: number }
      }
      const text = parsed.choices?.[0]?.message?.content ?? ''
      return {
        text,
        usage: {
          inputTokens: parsed.usage?.prompt_tokens,
          outputTokens: parsed.usage?.completion_tokens,
        },
      }
    },
  }
}
