import { gatewayOrigin } from '../gateway-origin.ts'
import { getResolvedLocale, t } from '../i18n/index.ts'
import type { ScopedConnection } from '../storage.ts'

export class GatewayError extends Error {
  readonly status: number
  readonly code?: string
  readonly body?: unknown

  constructor(status: number, code?: string, body?: unknown) {
    super(t('errors.gatewayRequestFailed'))
    this.status = status
    this.code = code
    this.body = body
  }
}

export function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason ?? new DOMException(t('errors.requestAborted'), 'AbortError')
}

export async function withRequestSignal<T>(
  sources: (AbortSignal | undefined)[], timeoutMs: number, work: (signal: AbortSignal) => Promise<T>,
) {
  const controller = new AbortController()
  const remove: (() => void)[] = []
  const timer = setTimeout(() => controller.abort(new DOMException(t('errors.requestTimeout'), 'TimeoutError')), timeoutMs)
  try {
    for (const source of sources) {
      if (!source) continue
      throwIfAborted(source)
      const abort = () => controller.abort(source.reason)
      source.addEventListener('abort', abort, { once: true })
      remove.push(() => source.removeEventListener('abort', abort))
    }
    const result = await work(controller.signal)
    throwIfAborted(controller.signal)
    return result
  } finally {
    clearTimeout(timer)
    for (const cleanup of remove) cleanup()
  }
}

export type RequestOptions = { method?: string; body?: object; file?: File; signal?: AbortSignal; timeoutMs?: number }

export function createGatewayTransport(serverUrl: string, bearerToken: string, signal?: AbortSignal, onUnauthorized?: () => void) {
  const origin = gatewayOrigin(serverUrl)

  function transport<T>(path: string, options: RequestOptions, read: (response: Response) => Promise<T>) {
    const timeout = options.timeoutMs ?? (options.file ? 120000 : 20000)
    return withRequestSignal([signal, options.signal], timeout, async (lifetime) => {
      const headers = new Headers({
        Authorization: 'Bearer ' + bearerToken,
        'Accept-Language': getResolvedLocale(),
      })
      if (options.body) headers.set('Content-Type', 'application/json')
      if (options.file) {
        headers.set('Content-Type', options.file.type || 'application/octet-stream')
        headers.set('X-File-Name', encodeURIComponent(options.file.name))
      }
      const response = await fetch(new URL('/api/' + path, origin), {
        method: options.method ?? 'GET',
        headers,
        body: options.file ?? (options.body && JSON.stringify(options.body)),
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        signal: lifetime,
      })
      throwIfAborted(lifetime)
      if (!response.ok) {
        if (response.status === 401) onUnauthorized?.()
        const hasErrorBody = /^(?:(?:apps|vault|voice|agy\/auth|pairing|desktop|cards)\/|ambient(?:[/?]|$)|reminders(?:[/?]|$)|routines(?:[/?]|$)|heartbeat$)/u.test(path)
        const body: unknown = hasErrorBody ? await response.json().catch(() => undefined) : undefined
        const code = body && typeof body === 'object'
          ? ('code' in body && typeof body.code === 'string'
            ? body.code
            : 'error' in body && typeof body.error === 'string'
              ? body.error
              : undefined)
          : undefined
        throw new GatewayError(response.status, code, body)
      }
      return read(response)
    })
  }

  function request(path: string, options: RequestOptions = {}): Promise<unknown> {
    return transport(path, options, async (response) => {
      if (response.status !== 204) return response.json()
    })
  }

  return { request, transport }
}

export function connectionRequest(connection: ScopedConnection, signal?: AbortSignal) {
  const { request } = createGatewayTransport(connection.serverUrl, connection.bearerToken, connection.signal, connection.onUnauthorized)
  return (path: string, options?: Omit<RequestOptions, 'signal'>) => request(path, { ...options, signal })
}
