import { z } from 'zod'

export type DesktopControlView = {
  scopeId: string
  label: string
  kind: 'main' | 'worker'
  ownerId: string
  incarnation: number
  tabCount: number
  activeUrl: string
  activeTitle: string
  needsAttention: boolean
  windowAlive: boolean
  lastActiveAtMs: number
}

export type DesktopControlStatus = {
  daemonInstanceId?: string
  browserEpoch: number
  controllerEpoch: number
  controlSeq: number
  cdpConnected: boolean
  cdpState: 'connecting' | 'connected' | 'reconnecting'
  daemonFence: 'open' | 'fenced' | 'cdp_suspended'
  daemonFenceOwner: number
  takeoverGen: number
  focusedScopeId: string | null
  views: DesktopControlView[]
}

export type DesktopControlEvent =
  | { type: 'stream_lost' }
  | { type: 'status'; status: DesktopControlStatus }
  | { type: 'views_changed'; browserEpoch: number; views: DesktopControlView[] }
  | { type: 'cdp_disconnected'; browserEpoch: number }
  | { type: 'cdp_reconnected'; browserEpoch: number; sameBrowser: boolean }
  | { type: 'browser_restarted'; browserEpoch: number }

export class DesktopControlHttpError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message?: string) {
    super(message ?? code)
    this.status = status
    this.code = code
  }
}

const viewSchema = z.object({
  scopeId: z.string(),
  label: z.string(),
  kind: z.enum(['main', 'worker']),
  ownerId: z.string(),
  incarnation: z.number().int(),
  tabCount: z.number().int(),
  activeUrl: z.string(),
  activeTitle: z.string(),
  needsAttention: z.boolean(),
  windowAlive: z.boolean(),
  lastActiveAtMs: z.number(),
})

const statusSchema = z.object({
  daemonInstanceId: z.string().min(1).optional(),
  browserEpoch: z.number().int(),
  controllerEpoch: z.number().int(),
  controlSeq: z.number().int(),
  cdpConnected: z.boolean(),
  cdpState: z.enum(['connecting', 'connected', 'reconnecting']),
  daemonFence: z.enum(['open', 'fenced', 'cdp_suspended']),
  daemonFenceOwner: z.number().int(),
  takeoverGen: z.number().int(),
  focusedScopeId: z.string().nullable(),
  views: z.array(viewSchema),
})

const fenceResultSchema = z.object({
  ok: z.literal(true),
  browserEpoch: z.number().int(),
  takeoverGen: z.number().int(),
  focusedScopeId: z.string(),
  activeXid: z.number().int().nullable(),
  controlSeq: z.number().int(),
})

const focusResultSchema = z.object({
  ok: z.literal(true),
  browserEpoch: z.number().int(),
  focusedScopeId: z.string(),
  activeXid: z.number().int().nullable(),
  controlSeq: z.number().int(),
})

const unfenceResultSchema = z.object({
  ok: z.literal(true),
  lifted: z.boolean(),
  browserEpoch: z.number().int(),
  controlSeq: z.number().int(),
})

const vaultInspectResultSchema = z.object({
  tokenId: z.string().min(1),
  url: z.string(),
  origin: z.string(),
  protocol: z.string(),
  documentBaseUri: z.string(),
  targetId: z.string(),
  expiresAtMs: z.number(),
})

const vaultFillResultSchema = z.object({
  status: z.enum(['filled', 'filled_username', 'filled_password', 'origin_mismatch', 'input_missing', 'stale_context', 'unknown_outcome']),
  submitted: z.boolean(),
  reason: z.string().optional(),
})

function controlOriginFromMcpUrl(mcpUrl: string): string {
  const parsed = new URL(mcpUrl)
  return parsed.origin
}

export function createDesktopControlClient(mcpEndpointUrl: string) {
  const origin = controlOriginFromMcpUrl(mcpEndpointUrl)

  async function requestJson<T>(
    method: 'GET' | 'POST',
    pathname: string,
    schema: z.ZodType<T>,
    body?: unknown,
    signal?: AbortSignal,
    timeoutMs = 15_000,
  ): Promise<T> {
    const reqSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs)
    const response = await fetch(`${origin}${pathname}`, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: reqSignal,
      redirect: 'error',
    })
    const text = await response.text()
    let parsed: unknown
    try {
      parsed = text ? JSON.parse(text) : {}
    } catch {
      parsed = {}
    }
    if (!response.ok) {
      const errObj = parsed as { error?: string; message?: string }
      throw new DesktopControlHttpError(response.status, errObj.error ?? `http_${response.status}`, errObj.message)
    }
    return schema.parse(parsed)
  }

  function subscribeEvents(signal: AbortSignal, onEvent: (event: DesktopControlEvent) => void): () => void {
    const localAbort = new AbortController()
    const combined = AbortSignal.any([signal, localAbort.signal])
    let stopped = false

    const loop = async () => {
      while (!stopped && !combined.aborted) {
        const connection = new AbortController()
        const watchdog = setTimeout(() => connection.abort(), 35_000)
        try {
          const response = await fetch(`${origin}/control/events`, {
            method: 'GET',
            headers: { accept: 'text/event-stream' },
            signal: AbortSignal.any([combined, connection.signal]),
            redirect: 'error',
          })
          if (!response.ok || !response.body) {
            throw new Error('desktop_event_stream_unavailable')
          }
          const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
          let pending = ''
          let dataLines: string[] = []
          try {
            for (;;) {
              const { value, done } = await reader.read()
              if (done || stopped || combined.aborted) break
              watchdog.refresh()
              pending += value
              for (;;) {
                const match = /\r\n|\n|\r(?!$)/u.exec(pending)
                if (!match) break
                const line = pending.slice(0, match.index)
                pending = pending.slice(match.index + match[0].length)
                if (line.startsWith('data:')) {
                  dataLines.push(line.slice(5).replace(/^ /u, ''))
                } else if (line === '' && dataLines.length > 0) {
                  try {
                    const payload = JSON.parse(dataLines.join('\n')) as DesktopControlEvent
                    if (payload && typeof payload === 'object' && 'type' in payload) {
                      onEvent(payload)
                    } else {
                      const status = statusSchema.safeParse(payload)
                      if (status.success) onEvent({ type: 'status', status: status.data })
                    }
                  } catch {
                    // ignore malformed SSE line
                  }
                  dataLines = []
                }
              }
            }
          } finally {
            await reader.cancel().catch(() => undefined)
          }
        } catch {
          if (stopped || combined.aborted) break
        } finally {
          clearTimeout(watchdog)
        }
        if (!combined.aborted) {
          onEvent({ type: 'stream_lost' })
          await new Promise(resolve => setTimeout(resolve, 1_000))
        }
      }
    }

    void loop()
    return () => {
      stopped = true
      localAbort.abort()
    }
  }

  return {
    origin,
    getStatus: (signal?: AbortSignal) => requestJson('GET', '/control/status', statusSchema, undefined, signal, 5_000),
    getViews: (signal?: AbortSignal) => requestJson('GET', '/control/views', statusSchema, undefined, signal, 5_000),
    reconcile: (params: { controllerEpoch: number; allowEqualEpoch?: boolean; expectedTakeoverGen?: number; retireThroughSeq?: number }, signal?: AbortSignal) =>
      requestJson('POST', '/control/reconcile', statusSchema, params, signal, 10_000),
    fence: (params: {
      controllerEpoch: number
      controlSeq: number
      browserEpoch: number
      leaseId: number
      targetScopeId: string
      expectedOwnerId?: string
      expectedIncarnation?: number
      drainTimeoutMs?: number
    }, signal?: AbortSignal) => requestJson('POST', '/control/fence', fenceResultSchema, params, signal, 15_000),
    focus: (params: {
      controllerEpoch: number
      controlSeq: number
      browserEpoch: number
      leaseId: number
      targetScopeId: string
      expectedOwnerId?: string
      expectedIncarnation?: number
    }, signal?: AbortSignal) => requestJson('POST', '/control/focus', focusResultSchema, params, signal, 10_000),
    unfence: (params: {
      controllerEpoch: number
      controlSeq: number
      browserEpoch: number
      leaseId: number
      restoreMain?: boolean
    }, signal?: AbortSignal) => requestJson('POST', '/control/unfence', unfenceResultSchema, params, signal, 10_000),
    activateScope: (params: { scopeId: string; label: string; ownerId: string; grantGen: number }, signal?: AbortSignal) =>
      requestJson(
        'POST',
        '/control/scopes/activate',
        z.object({ scopeId: z.string(), label: z.string(), ownerId: z.string(), incarnation: z.number().int(), grantGen: z.number().int() }),
        params,
        signal,
        5_000,
      ),
    revokeScope: (params: { scopeId: string; grantGen: number; closeWindows?: boolean }, signal?: AbortSignal) =>
      requestJson('POST', '/control/scopes/revoke', z.object({ ok: z.boolean(), ignored: z.boolean().optional() }), params, signal, 5_000),
    vaultInspect: (params: { scopeId: string; grantGen: number }, signal?: AbortSignal) =>
      requestJson('POST', '/control/vault/inspect', vaultInspectResultSchema, params, signal, 10_000),
    vaultFill: (params: {
      tokenId: string
      scopeId: string
      grantGen: number
      expectedOrigin: string
      fields:
        | { username: string; password: string; usernameSelector?: string; passwordSelector?: string; submitSelector?: string }
        | { code: string; codeSelector?: string }
    }, signal?: AbortSignal) => requestJson('POST', '/control/vault/fill', vaultFillResultSchema, params, signal, 15_000),
    subscribeEvents,
  }
}

export type DesktopControlClient = ReturnType<typeof createDesktopControlClient>
