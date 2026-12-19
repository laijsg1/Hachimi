import { z } from 'zod'
import type { HumanInputAction } from '@hachimi/protocol'
import { sanitizeDesktopErrorMessage } from '../desktop-daemon/scope-types.ts'
import { fetchDesktopTransport, parseDesktopTransportTarget } from './desktop-http-transport.ts'

export { sanitizeDesktopErrorMessage as sanitizeControlErrorMessage }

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
  fencedScopeId?: string | null
  browserMode?: 'headless' | 'external'
  views: DesktopControlView[]
}

export type DesktopScreencastEvent =
  | {
    type: 'meta'
    scopeId: string
    targetId: string
    browserEpoch: number
    url: string
    title: string
    canGoBack: boolean
  }
  | {
    type: 'frame'
    scopeId: string
    targetId: string
    browserEpoch: number
    data: string
    metadata: {
      offsetTop: number
      pageScaleFactor: number
      deviceWidth: number
      deviceHeight: number
      scrollOffsetX: number
      scrollOffsetY: number
      timestamp?: number
    }
  }
  | {
    type: 'error'
    code: string
    message: string
  }

export type DesktopControlEvent =
  | { type: 'stream_lost' }
  | { type: 'status'; status: DesktopControlStatus }
  | { type: 'views_changed'; browserEpoch: number; views: DesktopControlView[]; focusedScopeId?: string | null }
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
  fencedScopeId: z.string().nullable().optional(),
  browserMode: z.enum(['headless', 'external']).optional(),
  views: z.array(viewSchema),
})

const fenceResultSchema = z.object({
  ok: z.literal(true),
  browserEpoch: z.number().int(),
  takeoverGen: z.number().int(),
  focusedScopeId: z.string(),
  activeXid: z.number().int().nullable(),
  boundTargetId: z.string().nullable().optional(),
  controlSeq: z.number().int(),
})

const focusResultSchema = z.object({
  ok: z.literal(true),
  browserEpoch: z.number().int(),
  takeoverGen: z.number().int().optional(),
  focusedScopeId: z.string(),
  activeXid: z.number().int().nullable(),
  boundTargetId: z.string().nullable().optional(),
  controlSeq: z.number().int(),
})

const viewFocusResultSchema = z.object({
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

const dispatchInputResultSchema = z.object({
  ok: z.literal(true),
  data: z.unknown().optional(),
})

const takeoverVerifyResultSchema = z.object({
  alive: z.boolean(),
  changed: z.boolean(),
  url: z.string().optional(),
  title: z.string().optional(),
  snapshot: z.string().optional(),
})

// Cold-starting the local headless Chrome instance (`ensureBrowserReady`) can
// take up to Playwright's 30s launch budget under CPU/IO contention, so control
// RPCs that synchronously trigger lazy browser startup share the 35s budget
// already used by the SSE/screencast watchdogs.
const COLD_START_CONTROL_TIMEOUT_MS = 35_000

export function createDesktopControlClient(mcpEndpointUrl: string) {
  const target = parseDesktopTransportTarget(mcpEndpointUrl)
  const origin = target.origin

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
    const response = await fetchDesktopTransport(target, pathname, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: reqSignal,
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
      const code = errObj.error ?? `http_${response.status}`
      const sanitized = sanitizeDesktopErrorMessage(errObj.message, code)
      if (errObj.message && sanitized !== errObj.message) {
        process.stderr.write(`[desktop-control-client] upstream error (${code}): ${errObj.message}\n`)
      }
      throw new DesktopControlHttpError(response.status, code, sanitized)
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
          const response = await fetchDesktopTransport(target, '/control/events', {
            method: 'GET',
            headers: { accept: 'text/event-stream' },
            signal: AbortSignal.any([combined, connection.signal]),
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

  function subscribeScreencast(
    params: { scopeId: string; maxWidth?: number; maxHeight?: number; quality?: number },
    signal: AbortSignal,
    onEvent: (event: DesktopScreencastEvent) => void,
  ): () => void {
    const localAbort = new AbortController()
    const combined = AbortSignal.any([signal, localAbort.signal])
    let stopped = false

    const query = new URLSearchParams({ scopeId: params.scopeId })
    if (params.maxWidth !== undefined) query.set('maxWidth', String(params.maxWidth))
    if (params.maxHeight !== undefined) query.set('maxHeight', String(params.maxHeight))
    if (params.quality !== undefined) query.set('quality', String(params.quality))
    const pathname = `/control/screencast?${query.toString()}`

    const run = async () => {
      const connection = new AbortController()
      const watchdog = setTimeout(() => connection.abort(), 35_000)
      try {
        const response = await fetchDesktopTransport(target, pathname, {
          method: 'GET',
          headers: { accept: 'text/event-stream' },
          signal: AbortSignal.any([combined, connection.signal]),
        })
        if (!response.ok || !response.body) {
          const text = await response.text().catch(() => '')
          let parsed: { error?: string; message?: string } = {}
          try {
            parsed = text ? (JSON.parse(text) as { error?: string; message?: string }) : {}
          } catch {
            // ignore non-json error body
          }
          if (!stopped && !combined.aborted) {
            const code = parsed.error ?? `http_${response.status}`
            const fallback = `Screencast stream failed (${response.status})`
            const sanitized = sanitizeDesktopErrorMessage(parsed.message, fallback)
            if (parsed.message && sanitized !== parsed.message) {
              process.stderr.write(`[desktop-control-client] screencast upstream error (${code}): ${parsed.message}\n`)
            }
            onEvent({
              type: 'error',
              code,
              message: sanitized,
            })
          }
          return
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
                  const payload = JSON.parse(dataLines.join('\n')) as DesktopScreencastEvent
                  if (payload && typeof payload === 'object' && 'type' in payload) {
                    onEvent(payload)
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
      } catch (error) {
        if (!stopped && !combined.aborted) {
          process.stderr.write(`[desktop-control-client] screencast stream error: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
          onEvent({
            type: 'error',
            code: 'screencast_stream_error',
            message: sanitizeDesktopErrorMessage(error, 'Screencast stream error'),
          })
        }
      } finally {
        clearTimeout(watchdog)
      }
    }

    void run()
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
      requestJson('POST', '/control/reconcile', statusSchema, params, signal, COLD_START_CONTROL_TIMEOUT_MS),
    fence: (params: {
      controllerEpoch: number
      controlSeq: number
      browserEpoch: number
      leaseId: number
      targetScopeId: string
      expectedOwnerId?: string
      expectedIncarnation?: number
      drainTimeoutMs?: number
    }, signal?: AbortSignal) => requestJson('POST', '/control/fence', fenceResultSchema, params, signal, COLD_START_CONTROL_TIMEOUT_MS),
    focus: (params: {
      controllerEpoch: number
      controlSeq: number
      browserEpoch: number
      leaseId: number
      targetScopeId: string
      expectedOwnerId?: string
      expectedIncarnation?: number
    }, signal?: AbortSignal) => requestJson('POST', '/control/focus', focusResultSchema, params, signal, 10_000),
    viewFocus: (params: {
      controllerEpoch: number
      controlSeq: number
      browserEpoch: number
      targetScopeId: string
      expectedOwnerId?: string
      expectedIncarnation?: number
    }, signal?: AbortSignal) => requestJson('POST', '/control/view-focus', viewFocusResultSchema, params, signal, 10_000),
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
        COLD_START_CONTROL_TIMEOUT_MS,
      ),
    revokeScope: (params: { scopeId: string; grantGen: number; closeWindows?: boolean }, signal?: AbortSignal) =>
      requestJson('POST', '/control/scopes/revoke', z.object({ ok: z.boolean(), ignored: z.boolean().optional() }), params, signal, 5_000),
    vaultInspect: (params: { scopeId: string; grantGen: number }, signal?: AbortSignal) =>
      requestJson('POST', '/control/vault/inspect', vaultInspectResultSchema, params, signal, 10_000),
    verifyTakeoverState: (params: { scopeId: string; grantGen: number }, signal?: AbortSignal) =>
      requestJson('POST', '/control/takeover/verify', takeoverVerifyResultSchema, params, signal, 15_000),
    vaultFill: (params: {
      tokenId: string
      scopeId: string
      grantGen: number
      expectedOrigin: string
      fields:
        | { username: string; password: string; usernameSelector?: string; passwordSelector?: string; submitSelector?: string }
        | { code: string; codeSelector?: string }
    }, signal?: AbortSignal) => requestJson('POST', '/control/vault/fill', vaultFillResultSchema, params, signal, 15_000),
    setSecurityPolicy: (params: { deniedPorts: number[]; deniedHosts?: string[] }, signal?: AbortSignal) =>
      requestJson('POST', '/control/security', z.object({ ok: z.literal(true) }), params, signal, 5_000),
    dispatchInput: (params: {
      leaseId: number
      scopeId: string
      targetId: string
      browserEpoch: number
      action: HumanInputAction
    }, signal?: AbortSignal) =>
      requestJson('POST', '/control/input', dispatchInputResultSchema, params, signal, 10_000),
    subscribeScreencast,
    subscribeEvents,
  }
}

export type DesktopControlClient = ReturnType<typeof createDesktopControlClient>
