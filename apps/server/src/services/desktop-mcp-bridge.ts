import { z } from 'zod'

export const defaultDesktopMcpUrl = 'http://127.0.0.1:9223/mcp'
const protocolVersion = '2025-03-26'
const accept = 'application/json, text/event-stream'
const setupTimeout = 15_000
const callTimeout = 45_000
const rpcMessage = z.object({
  jsonrpc: z.literal('2.0'), id: z.number(),
  result: z.unknown().optional(),
  error: z.looseObject({ code: z.number(), message: z.string() }).optional(),
})

export function desktopMcpTarget(value = defaultDesktopMcpUrl) {
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/mcp$/u.exec(value)?.[1]
  if (!port || Number(port) > 65535) throw new Error('HACHIMI_DESKTOP_MCP_URL 必须为 http://127.0.0.1:<port>/mcp')
  return value
}

export class DesktopMcpRpcError extends Error {
  readonly rpc: NonNullable<z.output<typeof rpcMessage>['error']>

  constructor(rpc: NonNullable<z.output<typeof rpcMessage>['error']>) {
    super(rpc.message)
    this.rpc = rpc
  }
}

class DesktopMcpHttpError extends Error {
  readonly status: number

  constructor(status: number) {
    super('desktop_mcp_http_' + status)
    this.status = status
  }
}

function matchingMessage(value: unknown, id: number) {
  const message = rpcMessage.safeParse(value)
  if (message.success && message.data.id === id) return message.data
}

async function readEvents(response: Response, id: number) {
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader()
  if (!reader) throw new Error('desktop_mcp_missing_response')
  let pending = ''
  let data: string[] = []
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      pending += value
      for (;;) {
        const end = /\r\n|\n|\r(?!$)/u.exec(pending)
        if (!end) break
        const line = pending.slice(0, end.index)
        pending = pending.slice(end.index + end[0].length)
        if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /u, ''))
        if (line || !data.length) continue
        const message = matchingMessage(JSON.parse(data.join('\n')), id)
        if (message) return message
        data = []
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

async function readResult(response: Response, id: number) {
  const type = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  const message = type === 'text/event-stream' ? await readEvents(response, id)
    : type === 'application/json' ? matchingMessage(await response.json(), id) : undefined
  if (message?.error) throw new DesktopMcpRpcError(message.error)
  if (message?.result !== undefined) return message.result
  await response.body?.cancel().catch(() => undefined)
  throw new Error('desktop_mcp_missing_result')
}

type SessionState = { id?: string; version: string }

export type DesktopMcpScopeHeaders = {
  scopeId: string
  grantGen: number
}

export function createDesktopMcpBridge(endpoint: string) {
  const target = desktopMcpTarget(endpoint)

  async function openSession(parent: AbortSignal, scope?: DesktopMcpScopeHeaders) {
    const lifetime = new AbortController()
    const signal = AbortSignal.any([parent, lifetime.signal])
    let nextId = 0
    let current: SessionState
    let renewing: Promise<SessionState> | undefined
    let closing: Promise<void> | undefined

    function headersFor(state: SessionState) {
      const headers = new Headers({ accept, 'mcp-protocol-version': state.version })
      if (state.id) headers.set('mcp-session-id', state.id)
      if (scope) {
        headers.set('x-hachimi-scope-id', scope.scopeId)
        headers.set('x-hachimi-scope-grant-gen', String(scope.grantGen))
      }
      return headers
    }

    async function post(state: SessionState, method: string, params: unknown, requestSignal: AbortSignal) {
      const headers = headersFor(state)
      headers.set('content-type', 'application/json')
      if (method === 'initialize') headers.delete('mcp-protocol-version')
      const id = method === 'notifications/initialized' ? undefined : ++nextId
      const response = await fetch(target, {
        method: 'POST', headers, signal: requestSignal, redirect: 'error',
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw new DesktopMcpHttpError(response.status)
      }
      if (method === 'initialize') state.id = response.headers.get('mcp-session-id') ?? undefined
      if (id !== undefined) return readResult(response, id)
      await response.body?.cancel()
    }

    async function terminate(state: SessionState) {
      if (!state.id) return
      try {
        const response = await fetch(target, {
          method: 'DELETE', headers: headersFor(state), redirect: 'error', signal: AbortSignal.timeout(5_000),
        })
        await response.body?.cancel()
      } catch {}
    }

    async function initialize(requestSignal: AbortSignal) {
      const state: SessionState = { version: protocolVersion }
      try {
        const init = await post(state, 'initialize', {
          protocolVersion, capabilities: {}, clientInfo: { name: 'hachimi-gw', version: '1' },
        }, requestSignal)
        state.version = z.object({ protocolVersion: z.string().min(1) }).parse(init).protocolVersion
        await post(state, 'notifications/initialized', undefined, requestSignal)
        return state
      } catch (error) {
        await terminate(state)
        throw error
      }
    }

    const deadline = (requestSignal: AbortSignal, timeout: number) =>
      AbortSignal.any([signal, requestSignal, AbortSignal.timeout(timeout)])

    current = await initialize(deadline(parent, setupTimeout))

    return {
      async listTools(requestSignal: AbortSignal, params: unknown = {}) {
        const attempt = deadline(requestSignal, setupTimeout)
        const state = await (renewing ?? current)
        try {
          return await post(state, 'tools/list', params, attempt)
        } catch (error) {
          if (!(error instanceof DesktopMcpHttpError) || (error.status !== 400 && error.status !== 404)) throw error
          if (current === state) {
            renewing ??= initialize(deadline(requestSignal, setupTimeout)).then(async (next) => {
              if (state.id !== next.id) await terminate(state)
              current = next
              return next
            }).finally(() => { renewing = undefined })
            await renewing
          }
          return post(current, 'tools/list', params, deadline(requestSignal, setupTimeout))
        }
      },
      async callTool(name: string, args: Record<string, unknown> | undefined, requestSignal: AbortSignal) {
        const attempt = deadline(requestSignal, callTimeout)
        const state = await (renewing ?? current)
        return post(state, 'tools/call', { name, arguments: args }, attempt)
      },
      close() {
        lifetime.abort()
        closing ??= Promise.resolve(renewing).catch(() => undefined).then(() => terminate(current))
        return closing
      },
    }
  }
  return { openSession }
}

export type DesktopMcpBridge = ReturnType<typeof createDesktopMcpBridge>
