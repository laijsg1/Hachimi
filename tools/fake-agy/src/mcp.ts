import { createHash } from 'node:crypto'
import { appendFile } from 'node:fs/promises'
import { mcpToolBytes } from '@hachimi/protocol'
import { z } from 'zod'
import { preToolUse } from './profile.ts'

export const httpMcpServer = z.object({
  type: z.literal('http'), name: z.string().regex(/^[a-zA-Z0-9_-]+$/u), url: z.url(),
  headers: z.array(z.object({ name: z.string(), value: z.string() })).default([]),
})

export const mcpCall = z.strictObject({
  type: z.literal('mcp_call'), server: z.string().optional(), name: z.string(),
  arguments: z.record(z.string(), z.unknown()).default({}),
  expect: z.string().default('broker_succeeded'),
  expectPrefix: z.string().optional(),
  capture: z.boolean().default(false),
})

type Server = z.output<typeof httpMcpServer>
const definition = z.object({
  name: z.string().regex(/^[a-zA-Z0-9_-]+$/u), description: z.string().optional(), inputSchema: z.unknown().optional(),
})
const listed = z.object({ tools: z.array(definition), nextCursor: z.string().optional() })
const envelope = z.object({
  id: z.unknown().optional(), result: z.unknown().optional(), error: z.object({ message: z.string() }).optional(),
})
const names = new Map<string, string>()

function registeredName(server: Server) {
  if (server.name === 'hachimi_coord') return server.name
  const identity = createHash('sha256').update(JSON.stringify([server.url, server.headers])).digest('hex')
  const first = names.get(server.name)
  if (first === undefined) names.set(server.name, identity)
  return first === undefined || first === identity ? server.name : server.name + '_' + identity.slice(0, 8)
}

async function readEvents(response: Response, id: unknown) {
  const stream = response.body?.pipeThrough(new TextDecoderStream()).getReader()
  if (!stream) throw new Error('MCP response missing')
  let pending = ''
  try {
    while (true) {
      const { value, done } = await stream.read()
      if (done) throw new Error('MCP response missing')
      pending += value
      if (pending.length > 1024 * 1024) throw new Error('MCP response too large')
      const frames = pending.split(/\r?\n\r?\n/u)
      pending = frames.pop() ?? ''
      for (const frame of frames) {
        const data = frame.split(/\r?\n/u).filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart()).join('\n')
        if (!data) continue
        const message = envelope.parse(JSON.parse(data))
        if (message.id === id) return message
      }
    }
  } finally {
    await stream.cancel().catch(() => undefined)
  }
}

function connect(server: Server) {
  const url = new URL(server.url)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password) {
    throw new Error('MCP loopback endpoint required')
  }
  let number = 0
  let session: string | null = null
  let protocolVersion = '2025-06-18'
  async function post(method: string, params?: unknown, signal?: AbortSignal) {
    const id = method === 'notifications/initialized' ? undefined : ++number
    const headers = new Headers(Object.fromEntries(server.headers.map(({ name, value }) => [name, value])))
    headers.set('content-type', 'application/json')
    headers.set('accept', 'application/json, text/event-stream')
    if (method !== 'initialize') headers.set('mcp-protocol-version', protocolVersion)
    if (session) headers.set('mcp-session-id', session)
    const deadline = AbortSignal.timeout(20 * 60_000)
    const response = await fetch(url, {
      method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method, id, params }),
      redirect: 'error', signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    })
    session = response.headers.get('mcp-session-id') ?? session
    if (!response.ok) {
      await response.body?.cancel()
      return { error: { message: 'HTTP ' + response.status } }
    }
    if (response.status === 202 || response.status === 204) return {}
    return response.headers.get('content-type')?.startsWith('text/event-stream')
      ? readEvents(response, id) : envelope.parse(await response.json())
  }
  return {
    async setup() {
      const init = await post('initialize', {
        protocolVersion, clientInfo: { name: 'fake-agy', version: '1.5.16' }, capabilities: {},
      })
      if (init.error) throw new Error('MCP initialize failed: ')
      protocolVersion = z.object({ protocolVersion: z.string() }).parse(init.result).protocolVersion
      const initialized = await post('notifications/initialized')
      if (initialized.error) throw new Error('MCP notification failed: ')
      const tools: z.infer<typeof definition>[] = []
      const seen = new Set<string>()
      let cursor: string | undefined
      do {
        const response = await post('tools/list', cursor ? { cursor } : {})
        if (response.error) throw new Error('MCP tools/list failed: ')
        const page = listed.parse(response.result)
        tools.push(...page.tools)
        cursor = page.nextCursor
        if (cursor && (seen.has(cursor) || seen.size >= 32)) throw new Error('MCP tools/list cursor invalid')
        if (cursor) seen.add(cursor)
      } while (cursor)
      return tools
    },
    call: (name: string, args: Record<string, unknown>, signal: AbortSignal) =>
      post('tools/call', { name, arguments: args }, signal),
  }
}

export async function mountMcp(input: unknown[], sessionId: string, cwd = process.cwd()) {
  const budget = Number(process.env.FAKE_AGY_TOOL_BUDGET ?? 60_000)
  if (!Number.isSafeInteger(budget) || budget < 0) throw new Error('MCP tool byte budget invalid')
  const tools: { server: string; tool: z.infer<typeof definition>; connection: ReturnType<typeof connect>; name: string; bytes: number }[] = []
  const servers = z.array(httpMcpServer).parse(input)
  for (const server of servers) {
    const connection = connect(server)
    const name = registeredName(server)
    for (const tool of await connection.setup()) {
      tools.push({ server: server.name, tool, connection, name: 'mcp_' + name + '_' + tool.name, bytes: mcpToolBytes(tool) })
    }
  }
  const bytes = tools.reduce((sum, tool) => sum + tool.bytes, 0)
  let visibleBytes = bytes
  const hidden = new Set<string>()
  for (const tool of tools.toSorted((a, b) => b.bytes - a.bytes)) {
    if (visibleBytes <= budget) break
    visibleBytes -= tool.bytes
    hidden.add(tool.name)
  }
  const report = { sessionId, budget, bytes, visibleBytes, visible: tools.filter(({ name }) => !hidden.has(name)).map(({ name }) => name),
    hidden: [...hidden] }
  const dump = process.env.FAKE_AGY_DUMP
  if (dump && input.length) await appendFile(dump + '.mcp', JSON.stringify(report) + '\n', { mode: 0o600 })
  return {
    report,
    redact(text: string) {
      for (const server of servers) for (const { name, value } of server.headers) {
        if (name.toLowerCase() === 'authorization' && value) {
          text = text.replaceAll(value, '[redacted]')
          const bearer = /^Bearer (\S+)$/iu.exec(value)?.[1]
          if (bearer) text = text.replaceAll(bearer, '[redacted]')
        }
      }
      return text.replace(/\bBearer[ \t]+[^\s"'<>]+/giu, 'Bearer [redacted]')
    },
    async call(step: z.output<typeof mcpCall>, signal: AbortSignal) {
      const matches = tools.filter((entry) => (step.server ? entry.server === step.server : entry.server !== 'hachimi_coord') && entry.tool.name === step.name)
      const tool = matches.length === 1 ? matches[0] : undefined
      if (!tool) return 'mcp_tool_unavailable'
      if (hidden.has(tool.name)) return 'mcp_tool_dropped_1530'
      if (!await preToolUse(tool.name, step.arguments, sessionId, cwd, signal)) return 'tool_hook_denied'
      const response = await tool.connection.call(step.name, step.arguments, signal)
      if (response.error) return response.error.message
      const result = z.object({ content: z.array(z.object({ text: z.string() })) }).parse(response.result)
      return result.content[0]?.text ?? 'mcp_result_missing'
    },
  }
}

export function promptMcp(text: string) {
  const match = /^\/mcp\s+([a-zA-Z0-9_-]+)\s+([a-zA-Z0-9_-]+)(?:\s+([\s\S]+))?$/u.exec(text)
  if (match) return mcpCall.parse({
    type: 'mcp_call', server: match[1], name: match[2], arguments: match[3] ? JSON.parse(match[3]) : {},
  })
}
