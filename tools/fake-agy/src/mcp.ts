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
  lazy: z.boolean().optional(),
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

function registeredName(server: Server, suffix: boolean) {
  const identity = createHash('sha256').update(JSON.stringify([server.url, server.headers])).digest('hex')
  if (suffix) return server.name + '_' + identity.slice(0, 8)
  if (server.name === 'hachimi_coord') return server.name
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

type McpOptions = { version?: string; disableMcpOnHttpError?: boolean; mcpNameSuffix?: boolean }

function connect(server: Server, options: McpOptions) {
  const disableOnHttpError = options.disableMcpOnHttpError
  const url = new URL(server.url)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password) {
    throw new Error('MCP loopback endpoint required')
  }
  let disabled = false
  let number = 0
  let session: string | null = null
  let protocolVersion = '2025-06-18'
  async function post(method: string, params?: unknown, signal?: AbortSignal) {
    if (disabled) return { error: { message: 'mcp_server_disabled' } }
    const id = method === 'notifications/initialized' ? undefined : ++number
    const headers = new Headers(Object.fromEntries(server.headers.map(({ name, value }) => [name, value])))
    headers.set('content-type', 'application/json')
    headers.set('accept', 'application/json, text/event-stream')
    if (method !== 'initialize') headers.set('mcp-protocol-version', protocolVersion)
    if (session) headers.set('mcp-session-id', session)
    const deadline = AbortSignal.timeout(20 * 60_000)
    const response = await fetch(url, {
      method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method, id, params }),
      redirect: method === 'tools/call' && disableOnHttpError ? 'manual' : 'error',
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    })
    session = response.headers.get('mcp-session-id') ?? session
    if (method === 'tools/call' && disableOnHttpError && response.status !== 200) disabled = true
    if (!response.ok || disabled) {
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
        protocolVersion, clientInfo: { name: 'fake-agy', version: options.version ?? '1.5.26' }, capabilities: {},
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

export async function mountMcp(input: unknown[], sessionId: string, cwd = process.cwd(),
  options: McpOptions = {}) {
  const rawBudget = process.env.FAKE_AGY_TOOL_BUDGET
  const budget = rawBudget === undefined ? null : Number(rawBudget)
  if (budget !== null && (!Number.isSafeInteger(budget) || budget < 0)) throw new Error('MCP tool byte budget invalid')
  const tools: { server: string; registeredServer: string; tool: z.infer<typeof definition>; connection: ReturnType<typeof connect>; name: string; bytes: number }[] = []
  const mountedServers: { server: string; registeredServer: string; connection: ReturnType<typeof connect> }[] = []
  const servers = z.array(httpMcpServer).parse(input)
  const exposed = new Set<string>()
  for (const server of servers) {
    const connection = connect(server, options)
    const name = registeredName(server, options.mcpNameSuffix === true)
    mountedServers.push({ server: server.name, registeredServer: name, connection })
    for (const tool of await connection.setup()) {
      let qualified = 'mcp_' + name + '_' + tool.name
      if (exposed.has(qualified)) qualified += '_' + createHash('sha256').update(JSON.stringify([server, tool.name, tools.length])).digest('hex').slice(0, 8)
      if (qualified.length > 64) continue
      exposed.add(qualified)
      tools.push({ server: server.name, registeredServer: name, tool, connection, name: qualified, bytes: mcpToolBytes(tool) })
    }
  }
  const bytes = tools.reduce((sum, tool) => sum + tool.bytes, 0)
  let visibleBytes = bytes
  const hidden = new Set<string>()
  if (budget !== null) {
    for (const tool of tools.toSorted((a, b) => b.bytes - a.bytes)) {
      if (visibleBytes <= budget) break
      visibleBytes -= tool.bytes
      hidden.add(tool.name)
    }
  }
  const report = { sessionId, budget, bytes, visibleBytes, visible: tools.filter(({ name }) => !hidden.has(name)).map(({ name }) => name),
    hidden: [...hidden] }
  const dump = process.env.FAKE_AGY_DUMP
  if (dump && input.length) await appendFile(dump + '.mcp', JSON.stringify(report) + '\n', { mode: 0o600 })
  function resolveTool(step: z.output<typeof mcpCall>) {
    const matches = tools.filter((entry) => (step.server ? entry.server === step.server : entry.server !== 'hachimi_coord')
      && (entry.name === step.name || entry.tool.name === step.name))
    return matches.length === 1 ? matches[0] : undefined
  }
  function resolveMountedServer(step: z.output<typeof mcpCall>) {
    if (step.server) {
      const matches = mountedServers.filter((entry) => entry.server === step.server || entry.registeredServer === step.server)
      return matches.length === 1 ? matches[0] : undefined
    }
    const nonCoord = mountedServers.filter((entry) => entry.server !== 'hachimi_coord')
    return nonCoord.length === 1 ? nonCoord[0] : undefined
  }
  async function invoke(step: z.output<typeof mcpCall>, signal: AbortSignal) {
    const lazy = step.lazy ?? (process.env.FAKE_AGY_LAZY_MCP === '1')
    const tool = resolveTool(step)
    if (tool && hidden.has(tool.name)) return { text: 'mcp_tool_dropped_1530', failed: true }
    const target = tool
      ? { registeredServer: tool.registeredServer, toolName: tool.tool.name, connection: tool.connection, exposedName: tool.name }
      : lazy
        ? (() => {
            const mounted = resolveMountedServer(step)
            return mounted ? { registeredServer: mounted.registeredServer, toolName: step.name, connection: mounted.connection, exposedName: step.name } : undefined
          })()
        : undefined
    if (!target) return { text: 'mcp_tool_unavailable', failed: true }
    const hookAllowed = lazy
      ? await preToolUse('call_mcp_tool', { ServerName: target.registeredServer, ToolName: target.toolName, Arguments: step.arguments }, sessionId, cwd, signal)
      : await preToolUse(target.exposedName, step.arguments, sessionId, cwd, signal)
    if (!hookAllowed) return { text: 'tool_hook_denied', failed: true }
    const response = await target.connection.call(target.toolName, step.arguments, signal)
    if (response.error) return { text: response.error.message, failed: true }
    const result = z.object({ isError: z.boolean().optional(), content: z.array(z.object({ text: z.string() })) }).parse(response.result)
    return { text: result.content[0]?.text ?? (result.isError ? 'mcp_tool_error' : 'mcp_result_missing'), failed: result.isError === true }
  }
  return {
    report,
    registeredServer: (server: string) =>
      mountedServers.find((entry) => entry.server === server || entry.registeredServer === server)?.registeredServer,
    exposedName: (step: z.output<typeof mcpCall>) => resolveTool(step)?.name,
    lazyIdentity: (step: z.output<typeof mcpCall>) => {
      const resolved = resolveTool(step)
      if (resolved) return { server: resolved.registeredServer, tool: resolved.tool.name }
      const mounted = resolveMountedServer(step)
      return mounted ? { server: mounted.registeredServer, tool: step.name } : undefined
    },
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
    invoke,
    call: async (step: z.output<typeof mcpCall>, signal: AbortSignal) => (await invoke(step, signal)).text,
  }
}

export function promptMcp(text: string) {
  const match = /^\/mcp\s+([a-zA-Z0-9_-]+)\s+([a-zA-Z0-9_-]+)(?:\s+([\s\S]+))?$/u.exec(text)
  if (match) return mcpCall.parse({
    type: 'mcp_call', server: match[1], name: match[2], arguments: match[3] ? JSON.parse(match[3]) : {},
  })
}

export async function emitMcpCall(mcp: Awaited<ReturnType<typeof mountMcp>>, call: z.output<typeof mcpCall>,
  toolCallId: string, update: (value: object) => void, signal: AbortSignal) {
  const lazy = call.lazy ?? (process.env.FAKE_AGY_LAZY_MCP === '1')
  const identity = lazy ? mcp.lazyIdentity(call) : undefined
  if (identity) {
    update({
      sessionUpdate: 'tool_call', toolCallId, title: 'MCP Tool ' + identity.tool, name: 'call_mcp_tool',
      rawInput: { ServerName: identity.server, ToolName: identity.tool, Arguments: call.arguments }, status: 'in_progress',
    })
  } else {
    update({ sessionUpdate: 'tool_call', toolCallId, title: call.name, name: mcp.exposedName(call) ?? (call.server ? 'mcp_' + call.server + '_' + call.name : call.name), status: 'in_progress' })
  }
  const result = await mcp.invoke(call, signal)
  update({
    sessionUpdate: 'tool_call_update', toolCallId, status: result.failed ? 'failed' : 'completed',
    ...(identity && { name: 'call_mcp_tool', rawInput: { ServerName: identity.server, ToolName: identity.tool, Arguments: call.arguments } }),
  })
  return result.text
}
