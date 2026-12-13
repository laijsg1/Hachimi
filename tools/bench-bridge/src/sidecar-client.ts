import { randomBytes, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { startIsolatedProcess } from '../../hachimi-ctl/src/isolated-process.ts'
import type { BenchmarkKind, SidecarStartResponse, SidecarToolCallResult } from './types.ts'

const sidecarEntryPath = fileURLToPath(new URL('../python/sidecar_server.py', import.meta.url))
const bridgeRootDir = fileURLToPath(new URL('..', import.meta.url))

export function defaultPublicBenchmarksDir(): string {
  return process.env.HACHIMI_PUBLIC_BENCHMARKS_DIR
    ? resolve(process.env.HACHIMI_PUBLIC_BENCHMARKS_DIR)
    : join(homedir(), '.hachimi-evals', 'public-benchmarks')
}

export async function resolveBenchPython(explicitPython?: string): Promise<string> {
  const candidates = [
    explicitPython,
    process.env.HACHIMI_BENCH_PYTHON,
    join(defaultPublicBenchmarksDir(), 'venv', 'bin', 'python'),
    join(defaultPublicBenchmarksDir(), '.venv', 'bin', 'python'),
    join(bridgeRootDir, '.venv', 'bin', 'python'),
  ].filter((item): item is string => Boolean(item && item.trim()))

  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK)
      return candidate
    } catch {
      // Try next Python candidate.
    }
  }
  throw new Error(
    'Benchmark Python venv not found. Create ~/.hachimi-evals/public-benchmarks/venv (see tools/bench-bridge/README.md) or set HACHIMI_BENCH_PYTHON.',
  )
}

export type SidecarLaunchOptions = {
  readonly benchmark: BenchmarkKind
  readonly pythonPath?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly startupTimeoutMs?: number
  readonly onStderr?: (chunk: string) => void
}

type RpcResponse<T> = {
  readonly jsonrpc: '2.0'
  readonly id: string
  readonly result?: T
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown }
}

export class BenchmarkSidecarClient {
  readonly url: string
  readonly port: number
  readonly token: string
  private readonly stopProcess: () => Promise<unknown>
  private readonly stderrTail: string[] = []
  private closed = false

  private constructor(
    url: string,
    port: number,
    token: string,
    stopProcess: () => Promise<unknown>,
    stderrTail: string[],
  ) {
    this.url = url
    this.port = port
    this.token = token
    this.stopProcess = stopProcess
    this.stderrTail = stderrTail
  }

  static async launch(options: SidecarLaunchOptions): Promise<BenchmarkSidecarClient> {
    const python = await resolveBenchPython(options.pythonPath)
    const token = randomBytes(24).toString('base64url')
    const stderrTail: string[] = []
    const childEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      LANG: 'C.UTF-8',
      PYTHONUNBUFFERED: '1',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      HACHIMI_SIDECAR_TOKEN: token,
      HACHIMI_SIDECAR_BENCHMARK: options.benchmark,
      HACHIMI_PUBLIC_BENCHMARKS_DIR: defaultPublicBenchmarksDir(),
      ...options.env,
    }

    const proc = startIsolatedProcess(python, [sidecarEntryPath, '--benchmark', options.benchmark], {
      cwd: bridgeRootDir,
      env: childEnv,
    })

    proc.child.stderr?.setEncoding('utf8')
    proc.child.stderr?.on('data', (chunk: string) => {
      stderrTail.push(chunk)
      if (stderrTail.length > 40) stderrTail.shift()
      options.onStderr?.(chunk)
    })

    if (!proc.child.stdout) {
      await proc.stop()
      throw new Error('Benchmark sidecar stdout unavailable')
    }

    const lines = createInterface({ input: proc.child.stdout })
    const timeoutMs = options.startupTimeoutMs ?? 30_000
    const deadline = AbortSignal.timeout(timeoutMs)

    try {
      const ready = await new Promise<{ host: string; port: number }>((resolveReady, rejectReady) => {
        const fail = (err: Error) => {
          const tail = stderrTail.join('').trim()
          rejectReady(new Error(tail ? `${err.message}\nSidecar stderr:\n${tail.slice(-1500)}` : err.message))
        }
        proc.child.once('error', (error) => fail(error instanceof Error ? error : new Error(String(error))))
        proc.child.once('close', (code) => fail(new Error(`Benchmark sidecar exited before ready (code=${String(code)})`)))
        lines.once('close', () => fail(new Error('Benchmark sidecar closed stdout before ready')))
        deadline.addEventListener('abort', () => fail(new Error(`Benchmark sidecar start timed out after ${timeoutMs}ms`)), { once: true })
        lines.on('line', (line) => {
          const trimmed = line.trim()
          if (!trimmed.startsWith('{')) return
          try {
            const parsed: unknown = JSON.parse(trimmed)
            if (
              typeof parsed === 'object' && parsed !== null
              && 'ready' in parsed && parsed.ready === true
              && 'host' in parsed && typeof parsed.host === 'string'
              && 'port' in parsed && typeof parsed.port === 'number'
              && Number.isInteger(parsed.port) && parsed.port > 0 && parsed.port <= 65535
            ) {
              resolveReady({ host: parsed.host, port: parsed.port })
            }
          } catch {
            // Ignore non-JSON startup log lines.
          }
        })
      })
      lines.close()
      const url = `http://${ready.host}:${ready.port}/rpc`
      return new BenchmarkSidecarClient(url, ready.port, token, () => proc.stop(), stderrTail)
    } catch (error) {
      lines.close()
      await proc.stop()
      throw error
    }
  }

  async rpc<T>(method: string, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
    if (this.closed) throw new Error(`Sidecar client already closed (method=${method})`)
    const id = randomUUID()
    const combinedSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(120_000)])
      : AbortSignal.timeout(120_000)

    const response = await fetch(this.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal: combinedSignal,
    })

    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new Error(`Sidecar HTTP ${response.status} on ${method}: ${text.slice(0, 500)}`)
    }

    const payload = await response.json() as RpcResponse<T>
    if (payload.error) {
      throw new Error(`Sidecar RPC error [${payload.error.code}] on ${method}: ${payload.error.message}`)
    }
    if (payload.result === undefined) {
      throw new Error(`Sidecar RPC returned empty result on ${method}`)
    }
    return payload.result
  }

  startEpisode(params: Record<string, unknown>, signal?: AbortSignal): Promise<SidecarStartResponse> {
    return this.rpc<SidecarStartResponse>('episode/start', params, signal)
  }

  callTool(
    tool: string,
    args: Record<string, unknown>,
    callId: string,
    signal?: AbortSignal,
  ): Promise<SidecarToolCallResult> {
    return this.rpc<SidecarToolCallResult>('tool/call', { tool, args, callId }, signal)
  }

  gradeEpisode<T>(params: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    return this.rpc<T>('episode/grade', params, signal)
  }

  inspectMetadata<T>(params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
    return this.rpc<T>('benchmark/inspect', params, signal)
  }

  recentStderr(): string {
    return this.stderrTail.join('').slice(-2000)
  }

  async close(): Promise<void> {
    if (this.closed) return
    try {
      await this.rpc('episode/shutdown', {}, AbortSignal.timeout(5_000))
    } catch {
      // Process termination below guarantees cleanup even if shutdown RPC fails.
    } finally {
      this.closed = true
      await this.stopProcess()
    }
  }
}
