import http from 'node:http'
import { isAbsolute } from 'node:path'

export type DesktopTransportTarget =
  | { kind: 'tcp'; raw: string; origin: string; host: '127.0.0.1'; port: number; mcpPath: '/mcp' }
  | { kind: 'unix'; raw: string; origin: string; socketPath: string; mcpPath: '/mcp' }

const nullBodyStatuses = new Set([101, 204, 205, 304])

/** Parses either http://127.0.0.1:<port>/mcp or unix://<absSocketPath> transport targets. */
export function parseDesktopTransportTarget(value: string): DesktopTransportTarget {
  if (value.startsWith('unix://')) {
    if (/\s/u.test(value) || value.includes('?') || value.includes('#')) {
      throw new Error('HACHIMI_DESKTOP_MCP_URL unix:// 路径不能包含空白字符或查询参数')
    }
    const socketPath = value.slice('unix://'.length)
    if (!socketPath || socketPath.length <= 1 || !isAbsolute(socketPath) || socketPath.endsWith('/') || socketPath.includes('..')) {
      throw new Error('HACHIMI_DESKTOP_MCP_URL unix:// 必须为合法绝对路径且不能包含 ..')
    }
    return {
      kind: 'unix',
      raw: value,
      origin: value,
      socketPath,
      mcpPath: '/mcp',
    }
  }

  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/mcp$/u.exec(value)?.[1]
  if (!port || Number(port) > 65535) {
    throw new Error('HACHIMI_DESKTOP_MCP_URL 必须为 http://127.0.0.1:<port>/mcp')
  }
  const numericPort = Number(port)
  return {
    kind: 'tcp',
    raw: value,
    origin: `http://127.0.0.1:${numericPort}`,
    host: '127.0.0.1',
    port: numericPort,
    mcpPath: '/mcp',
  }
}

export type DesktopHttpRequestOptions = {
  method?: string
  headers?: Headers | Record<string, string> | Array<[string, string]>
  body?: string | Uint8Array
  signal?: AbortSignal
  timeoutMs?: number
}

function normalizeHeaders(input?: DesktopHttpRequestOptions['headers']): Record<string, string> {
  if (!input) return {}
  const headers = new Headers(input)
  const out: Record<string, string> = {}
  headers.forEach((value, key) => {
    out[key] = value
  })
  return out
}

function responseHeadersFromIncoming(raw: http.IncomingHttpHeaders): Headers {
  const headers = new Headers()
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item)
    } else {
      headers.set(key, value)
    }
  }
  return headers
}

/** Performs an HTTP/SSE request over TCP or Unix Domain Socket using node:http. */
export function requestDesktopHttp(
  target: DesktopTransportTarget,
  pathname: string,
  options: DesktopHttpRequestOptions = {},
): Promise<Response> {
  const signal = options.timeoutMs !== undefined
    ? (options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]) : AbortSignal.timeout(options.timeoutMs))
    : options.signal

  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'))
  }

  const headers = normalizeHeaders(options.headers)
  if (options.body !== undefined && !('content-length' in headers)) {
    headers['content-length'] = String(typeof options.body === 'string' ? Buffer.byteLength(options.body) : options.body.byteLength)
  }

  return new Promise<Response>((resolve, reject) => {
    let settled = false
    const transportOpts: http.RequestOptions = target.kind === 'unix'
      ? { socketPath: target.socketPath, path: pathname, method: options.method ?? 'GET', headers }
      : { hostname: target.host, port: target.port, path: pathname, method: options.method ?? 'GET', headers }

    const req = http.request(transportOpts, (res) => {
      const status = res.statusCode ?? 500
      const resHeaders = responseHeadersFromIncoming(res.headers)

      if (nullBodyStatuses.has(status)) {
        signal?.removeEventListener('abort', onAbortBeforeResponse)
        res.resume()
        settled = true
        resolve(new Response(null, { status, statusText: res.statusMessage ?? '', headers: resHeaders }))
        return
      }

      let streamClosed = false
      const bodyStream = new ReadableStream<Uint8Array>({
        start(controller) {
          const onAbortStream = () => {
            if (streamClosed) return
            streamClosed = true
            const err = signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')
            res.destroy(err)
            controller.error(err)
          }
          if (signal) {
            if (signal.aborted) {
              onAbortStream()
              return
            }
            signal.addEventListener('abort', onAbortStream, { once: true })
          }
          res.on('data', (chunk: Buffer) => {
            if (streamClosed) return
            controller.enqueue(new Uint8Array(chunk))
            if ((controller.desiredSize ?? 1) <= 0) {
              res.pause()
            }
          })
          res.on('end', () => {
            if (streamClosed) return
            streamClosed = true
            signal?.removeEventListener('abort', onAbortStream)
            controller.close()
          })
          res.on('error', (err) => {
            if (streamClosed) return
            streamClosed = true
            signal?.removeEventListener('abort', onAbortStream)
            controller.error(err)
          })
        },
        pull() {
          if (!streamClosed) res.resume()
        },
        cancel() {
          streamClosed = true
          res.destroy()
          req.destroy()
        },
      })

      signal?.removeEventListener('abort', onAbortBeforeResponse)
      settled = true
      resolve(new Response(bodyStream, { status, statusText: res.statusMessage ?? '', headers: resHeaders }))
    })

    const onAbortBeforeResponse = () => {
      const err = signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')
      req.destroy(err)
      if (!settled) {
        settled = true
        reject(err)
      }
    }

    signal?.addEventListener('abort', onAbortBeforeResponse, { once: true })
    req.once('error', (err) => {
      signal?.removeEventListener('abort', onAbortBeforeResponse)
      if (!settled) {
        settled = true
        reject(err)
      }
    })

    if (options.body !== undefined) {
      req.write(options.body)
    }
    req.end()
  })
}

/** Dispatches a desktop daemon HTTP request over fetch (TCP) or node:http (UDS). */
export function fetchDesktopTransport(
  target: DesktopTransportTarget,
  pathname: string,
  options: DesktopHttpRequestOptions = {},
): Promise<Response> {
  if (target.kind === 'unix') {
    return requestDesktopHttp(target, pathname, options)
  }
  const signal = options.timeoutMs !== undefined
    ? (options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs)]) : AbortSignal.timeout(options.timeoutMs))
    : options.signal
  const body = options.body === undefined || typeof options.body === 'string'
    ? options.body
    : new Uint8Array(options.body)
  return fetch(`${target.origin}${pathname}`, {
    method: options.method ?? 'GET',
    headers: options.headers,
    body,
    signal,
    redirect: 'error',
  })
}
