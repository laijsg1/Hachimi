import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { normalizeFailureCause } from './attempt-ledger.ts'
import type { StructuredFailureCause } from './types.ts'

export class LocalHttpRequestError extends Error {
  readonly httpStatus: number | null
  readonly responseText: string
  readonly failureCause: StructuredFailureCause

  constructor(message: string, httpStatus: number | null, responseText: string, failureCause: StructuredFailureCause) {
    super(message)
    this.name = 'LocalHttpRequestError'
    this.httpStatus = httpStatus
    this.responseText = responseText
    this.failureCause = failureCause
  }
}

/**
 * Performs an HTTP JSON request via `node:http`/`node:https` with NO 300s undici
 * `headersTimeout`/`bodyTimeout`, guarded strictly by an explicit finite outer
 * `AbortSignal.timeout(timeoutMs)` (default 1800s for local consolidation steps).
 */
export async function localJsonHttpRequest<T = unknown>(params: {
  url: string
  method: string
  headers?: Record<string, string>
  body?: unknown
  timeoutMs: number
  stage?: StructuredFailureCause['stage']
}): Promise<T> {
  const stage = params.stage ?? 'consolidate'
  if (!Number.isFinite(params.timeoutMs) || params.timeoutMs <= 0) {
    throw new Error(`INVALID_FINITE_TIMEOUT_MS: ${String(params.timeoutMs)}`)
  }
  const parsedUrl = new URL(params.url)
  const requestFn = parsedUrl.protocol === 'https:' ? httpsRequest : httpRequest
  const bodyString = params.body !== undefined ? JSON.stringify(params.body) : undefined
  const headers: Record<string, string> = {
    ...(params.headers ?? {}),
    ...(bodyString !== undefined && {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(bodyString)),
    }),
  }

  const signal = AbortSignal.timeout(params.timeoutMs)

  return new Promise<T>((resolvePromise, rejectPromise) => {
    let settled = false
    const finishError = (err: Error) => {
      if (settled) return
      settled = true
      rejectPromise(err)
    }
    const finishOk = (value: T) => {
      if (settled) return
      settled = true
      resolvePromise(value)
    }

    const req = requestFn(
      parsedUrl,
      {
        method: params.method,
        headers,
        agent: false,
        timeout: 0,
        signal,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
        })
        res.on('error', (err) => {
          finishError(
            new LocalHttpRequestError(
              `HTTP_STREAM_ERROR ${params.method} ${parsedUrl.pathname}: ${err.message}`,
              res.statusCode ?? null,
              '',
              normalizeFailureCause(err, stage),
            ),
          )
        })
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          const status = res.statusCode ?? 0
          if (status < 200 || status >= 300) {
            const msg = `HTTP_${status} ${params.method} ${parsedUrl.pathname}: ${text}`
            const cause = normalizeFailureCause(msg, stage)
            finishError(new LocalHttpRequestError(msg, status, text, cause))
            return
          }
          if (!text) {
            finishOk(undefined as T)
            return
          }
          try {
            finishOk(JSON.parse(text) as T)
          } catch (err) {
            const msg = `HTTP_JSON_PARSE_ERROR ${params.method} ${parsedUrl.pathname}: ${err instanceof Error ? err.message : String(err)}`
            finishError(
              new LocalHttpRequestError(msg, status, text, {
                code: 'invalid_json_response',
                detail: msg,
                httpStatus: status,
                retryable: false,
                stage,
              }),
            )
          }
        })
      },
    )

    req.on('error', (err: NodeJS.ErrnoException) => {
      if (signal.aborted || err.name === 'AbortError' || err.name === 'TimeoutError' || err.code === 'ABORT_ERR') {
        const msg = `CONSOLIDATE_STEP_TIMEOUT (${params.timeoutMs}ms) ${params.method} ${parsedUrl.pathname}`
        finishError(
          new LocalHttpRequestError(msg, null, '', {
            code: 'consolidate_step_timeout',
            detail: msg,
            httpStatus: null,
            retryable: false,
            stage,
          }),
        )
        return
      }
      finishError(
        new LocalHttpRequestError(
          `HTTP_TRANSPORT_ERROR ${params.method} ${parsedUrl.pathname}: ${err.message}`,
          null,
          '',
          normalizeFailureCause(err, stage),
        ),
      )
    })

    if (bodyString !== undefined) {
      req.write(bodyString)
    }
    req.end()
  })
}
