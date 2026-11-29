import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { OutboundHttp } from '../security/outbound-http.ts'
import { BrokerError } from './broker-http.ts'
import { legacySse } from './mcp-legacy-sse.ts'
import { mcpReply } from './mcp-rpc.ts'
import type { BeforeConnectorSend, McpReply, McpRequest } from './mcp-rpc.ts'
import { UpstreamFailureError, extractMcpContentError, formatHttpError } from './upstream-error.ts'

export type { BeforeConnectorSend } from './mcp-rpc.ts'
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const
type Version = typeof versions[number]
const initialized = z.object({ protocolVersion: z.enum(versions) })
const toolsPage = z.object({ tools: z.array(z.unknown()).max(500), nextCursor: z.string().max(2048).optional() })

class LegacySseRequired extends Error {}

function unavailable() {
  return new BrokerError(502, 'apps_mcp_upstream_failed')
}

function streamable(outbound: OutboundHttp, endpoint: string, beforeSend: BeforeConnectorSend, signal?: AbortSignal) {
  let version: Version | undefined
  let sessionId: string | undefined
  const request: McpRequest = async (method, params, notification = false, authorizeCall = false) => {
    const id = notification ? undefined : randomUUID()
    let eventReply: McpReply
    let response: Awaited<ReturnType<OutboundHttp>>
    try {
      response = await outbound(endpoint, {
        method: 'POST', signal, headers: {
          accept: 'application/json, text/event-stream', 'content-type': 'application/json',
          ...(version && { 'mcp-protocol-version': version }), ...(sessionId && { 'mcp-session-id': sessionId }),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        beforeSend: () => beforeSend(authorizeCall),
        ...(id && { onEvent: ({ data }) => Boolean(eventReply = mcpReply(data, id)) }),
      })
    } catch {
      throw unavailable()
    }
    if (response.status === 401 || response.status === 403) throw new BrokerError(409, 'apps_mcp_auth_required')
    if (!version && (response.status === 404 || response.status === 405)) throw new LegacySseRequired()
    if (response.status < 200 || response.status >= 300) {
      throw authorizeCall ? new UpstreamFailureError(formatHttpError(response.status, response.body)) : unavailable()
    }
    if (!version) {
      const issued = response.headers['mcp-session-id']
      if (issued !== undefined && (typeof issued !== 'string' || !/^[\x21-\x7e]{1,512}$/u.test(issued))) throw unavailable()
      sessionId = issued
    }
    if (!id) {
      if (response.status !== 202 && response.status !== 204) throw unavailable()
      return
    }
    const reply = eventReply ?? mcpReply(response.body.toString('utf8'), id)
    if (!reply?.ok) throw authorizeCall && reply?.error ? new UpstreamFailureError(reply.error) : unavailable()
    return reply.result
  }
  return { request, version: (value: Version) => { version = value }, close: () => undefined }
}

async function initialize(request: McpRequest, version: Version) {
  const init = initialized.safeParse(await request('initialize', {
    protocolVersion: version, capabilities: {}, clientInfo: { name: 'hachimi', version: '2' },
  }))
  if (!init.success) throw unavailable()
  return init.data.protocolVersion
}

async function mcpSession(outbound: OutboundHttp, endpoint: string, beforeSend: BeforeConnectorSend, signal?: AbortSignal) {
  const modern = streamable(outbound, endpoint, beforeSend, signal)
  try {
    modern.version(await initialize(modern.request, versions[0]))
  } catch (error) {
    if (!(error instanceof LegacySseRequired)) throw error
    const legacy = await legacySse(outbound, endpoint, beforeSend, signal)
    try {
      await initialize(legacy.request, '2024-11-05')
      await legacy.request('notifications/initialized', undefined, true)
      return legacy
    } catch (failure) {
      legacy.close()
      throw failure
    }
  }
  await modern.request('notifications/initialized', undefined, true)
  return modern
}

export async function discoverMcpTools(outbound: OutboundHttp, endpoint: string, beforeSend: BeforeConnectorSend) {
  const { request, close } = await mcpSession(outbound, endpoint, beforeSend)
  try {
    const tools: unknown[] = []
    const cursors = new Set<string>()
    let cursor: string | undefined
    do {
      const page = toolsPage.safeParse(await request('tools/list', cursor ? { cursor } : {}))
      if (!page.success || tools.length + page.data.tools.length > 500) throw unavailable()
      tools.push(...page.data.tools)
      cursor = page.data.nextCursor
      if (cursor) {
        if (cursors.has(cursor) || cursors.size >= 16) throw unavailable()
        cursors.add(cursor)
      }
    } while (cursor)
    return tools
  } finally {
    close()
  }
}

function contentData(content: unknown[] | undefined) {
  const text = z.object({ type: z.literal('text'), text: z.string() })
  const json = z.object({ type: z.literal('json'), data: z.unknown() })
  const blocks = (content ?? []).flatMap((block) => {
    const structured = json.safeParse(block)
    if (structured.success) return [structured.data.data]
    const plain = text.safeParse(block)
    if (!plain.success) return []
    try { return [JSON.parse(plain.data.text) as unknown] }
    catch { return [plain.data.text] }
  })
  return blocks.length === 1 ? blocks[0] : blocks
}

export async function callRemoteMcp(outbound: OutboundHttp, endpoint: string, name: string, args: unknown,
  signal: AbortSignal, beforeSend: BeforeConnectorSend) {
  const { request, close } = await mcpSession(outbound, endpoint, beforeSend, signal)
  try {
    const result = z.object({ isError: z.boolean().optional(), structuredContent: z.unknown().optional(), content: z.array(z.unknown()).optional() })
      .safeParse(await request('tools/call', { name, arguments: args }, false, true))
    if (!result.success) return { ok: false }
    if (result.data.isError) return { ok: false, error: extractMcpContentError(result.data.content) }
    const { structuredContent, content } = result.data
    return { ok: true, data: structuredContent === undefined ? contentData(content) : structuredContent }
  } catch (error) {
    if (error instanceof UpstreamFailureError) return { ok: false, error: error.detail }
    throw error
  } finally {
    close()
  }
}
