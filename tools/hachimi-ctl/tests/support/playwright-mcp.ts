import { fixtureDesktopControl } from '../../../../apps/web/tests/fixtures/desktop-control.ts'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import { setImmediate } from 'node:timers/promises'

const tool = (name: string, properties: Record<string, object> = {}) =>
  ({ name, description: name, inputSchema: { type: 'object', properties } })
export const browserTools = [
  tool('browser_navigate', { url: { type: 'string' } }),
  tool('browser_snapshot'),
  tool('browser_click', { target: { type: 'string' } }),
  tool('browser_type', { target: { type: 'string' }, text: { type: 'string' } }),
  tool('browser_take_screenshot'),
  tool('browser_handle_dialog', { accept: { type: 'boolean' } }),
  tool('browser_tabs', { action: { type: 'string' } }),
]
export const browserImage = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR7sAAAAASUVORK5CYII=' }
export const browserResults: Record<string, unknown> = {
  browser_navigate: { content: [{ type: 'text', text: '已打开测试网页' }] },
  browser_snapshot: { content: [{ type: 'text', text: 'button 提交 [ref=e3]' }] },
  browser_click: { content: [{ type: 'text', text: '网页操作完成' }] },
  browser_type: { content: [{ type: 'text', text: '已填写测试内容' }] },
  browser_take_screenshot: { content: [{ type: 'text', text: '截图' }, browserImage], _meta: { source: 'fixture' } },
}
export const browserRpcError = { code: -32602, message: 'Invalid browser tool', data: { source: 'fixture' } }
export const submittedPixel = [26, 174, 117]

type ToolCall = { name: string; arguments?: Record<string, unknown> }
type Rpc = { id?: number; method: string; params?: unknown }
type Recorded = Rpc & { scopeId?: string; session?: string; protocol?: string; authorization?: string; accept?: string }
type Options = {
  control?: Server
  format?: 'json' | 'sse'
  stateless?: boolean
  expire?: number[]
  onCall?: (call: ToolCall) => void | Promise<void>
  evaluate?: (expression: string) => Promise<unknown>
}

export async function startPlaywrightMcpFixture(options: Options = {}) {
  const control = options.control ?? fixtureDesktopControl(() => {})
  const requests: Recorded[] = []
  const sessions = new Map<string, boolean>()
  const expired = [...options.expire ?? []]
  let next = 0
  const server = createServer(async (request, response) => {
    try {
      if (request.url?.startsWith('/control/')) return control.emit('request', request, response)
      if (request.url !== '/mcp') return response.writeHead(404).end()
      const session = request.headers['mcp-session-id']?.toString()
      const protocol = request.headers['mcp-protocol-version']?.toString()
      if (request.method === 'DELETE') {
        requests.push({ method: 'DELETE', session, protocol })
        const existed = session && sessions.delete(session)
        return response.writeHead(existed ? 204 : 404).end()
      }
      if (request.method !== 'POST') return response.writeHead(405).end()
      const chunks = []
      for await (const chunk of request) if (Buffer.isBuffer(chunk)) chunks.push(chunk)
      const rpc: Rpc = JSON.parse(Buffer.concat(chunks).toString())
      requests.push({ ...rpc, scopeId: request.headers['x-hachimi-scope-id']?.toString(), session, protocol, authorization: request.headers.authorization, accept: request.headers.accept })
      let result: unknown
      if (rpc.method === 'initialize') {
        if (!options.stateless) {
          const id = 'desktop-session-' + ++next
          sessions.set(id, false)
          response.setHeader('mcp-session-id', id)
        }
        result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'playwright', version: 'fixture' } }
      } else {
        if (protocol !== '2025-06-18') return response.writeHead(400).end()
        if (!options.stateless && (!session || !sessions.has(session))) return response.writeHead(404).end()
        if (rpc.method === 'notifications/initialized') {
          if (session) sessions.set(session, true)
          return response.writeHead(202).end()
        }
        if (session && !sessions.get(session)) return response.writeHead(400).end()
        if (rpc.method === 'tools/list') {
          const status = expired.shift()
          if (status) {
            if (session) sessions.delete(session)
            return response.writeHead(status).end()
          }
          result = { tools: [...browserTools, ...(options.evaluate ? [tool('browser_evaluate', { function: { type: 'string' } })] : [])] }
        } else if (rpc.method === 'tools/call') {
          const call = rpc.params as ToolCall
          await options.onCall?.(call)
          result = call.name === 'browser_evaluate' && options.evaluate
            ? await options.evaluate(String(call.arguments?.function)) : browserResults[call.name]
        }
      }
      const payload = JSON.stringify({
        jsonrpc: '2.0', id: rpc.id, ...(result === undefined ? { error: browserRpcError } : { result }),
      })
      if (options.format === 'json') {
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }).end(payload)
      } else {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write('event: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n'
          + 'data: {"jsonrpc":"2.0","id":-1,"result":{}}\n\nevent: message\r\nda')
        await setImmediate()
        response.write('ta: ' + payload.slice(0, 20))
        await setImmediate()
        response.write(payload.slice(20) + '\r\n\r\n')
      }
    } catch {
      response.destroy()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('MCP fixture did not listen')
  return {
    url: 'http://127.0.0.1:' + address.port + '/mcp', requests,
    calls: () => requests.filter(({ method }) => method === 'tools/call').map(({ params }) => params as ToolCall),
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
