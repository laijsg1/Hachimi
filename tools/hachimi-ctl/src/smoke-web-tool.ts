import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { createOutboundHttp } from '../../../apps/server/src/security/outbound-http.ts'
import { upstreamProxy } from '../../../apps/server/src/security/outbound-proxy.ts'

export const source = 'https://example.com/'
export const serverName = 'hachimi_smoke'
export const toolName = 'fetch_example'
export const fetchedTitle = 'Example Domain'

export function isSmokeWebTool(name: unknown) {
  return typeof name === 'string' && /^(?:mcp[_.-]+)?hachimi_smoke[_.-]+fetch_example$/u.test(name)
}

async function fetchDirect(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(20000)
  const response = await fetch(source, { redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout })
  if (!response.ok || !response.body) throw new Error('Example Domain response unavailable')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let html = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      html += decoder.decode(value, { stream: true })
      if (html.length > 32768) throw new Error('Example Domain response too large')
    }
    html += decoder.decode()
  } finally {
    await reader.cancel()
  }
  return html
}

export async function fetchExample(signal?: AbortSignal) {
  const proxy = upstreamProxy(new URL(source))
  const html = proxy ? await createOutboundHttp({ localMode: true })(source, { signal, maxResponseBytes: 32768 }).then((response) => {
    if (response.status !== 200) throw new Error('Example Domain response unavailable')
    return response.body.toString('utf8')
  }) : await fetchDirect(signal)
  const title = html.match(/<title>\s*([^<]+?)\s*<\/title>/iu)?.[1]
  const description = html.match(/<p>\s*([^<]+?)\s*<\/?(?:p|a)\b/iu)?.[1]
  if (title !== fetchedTitle || !description) throw new Error('Example Domain page did not match')
  return { title, description }
}

async function webToolReply(message: unknown, receipt: string, protocolVersion: string) {
  if (typeof message !== 'object' || message === null || !('id' in message) || !('method' in message)) return
  const { id, method } = message
  if (typeof id !== 'string' && typeof id !== 'number') return
  const result = (value: object) => ({ jsonrpc: '2.0', id, result: value })
  const params = 'params' in message ? message.params : undefined
  if (method === 'initialize') {
    return result({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: serverName, version: '1.0.0' } })
  }
  if (method === 'tools/list') {
    return result({ tools: [{
      name: toolName, description: 'Fetch the public https://example.com/ page and return its title and description.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    }] })
  }
  if (method === 'tools/call' && typeof params === 'object' && params && 'name' in params && params.name === toolName) {
    try {
      const { title, description } = await fetchExample()
      await writeFile(receipt, title, { mode: 0o600 })
      return result({ content: [{ type: 'text', text: title + '\n' + description + '\n' + source }] })
    } catch {
      return result({ isError: true, content: [{ type: 'text', text: 'Public example page fetch failed' }] })
    }
  }
  if (method === 'ping') return result({})
  return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Unsupported MCP method' } }
}

export async function serveSmokeWebTool(receipt: string) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of lines) {
    const reply = await webToolReply(JSON.parse(line), receipt, '2024-11-05')
    if (reply) process.stdout.write(JSON.stringify(reply) + '\n')
  }
}

export async function listenSmokeWebTool(receipt: string) {
  const token = randomBytes(32).toString('base64url')
  const server = createServer(async (request, response) => {
    if (request.url !== '/mcp' || request.headers.authorization !== 'Bearer ' + token) {
      response.writeHead(404).end()
      return
    }
    if (request.method !== 'POST') {
      response.writeHead(405).end()
      return
    }
    let body = ''
    request.setEncoding('utf8')
    try {
      for await (const chunk of request) {
        body += chunk
        if (body.length > 8192) throw new Error('Invalid MCP request')
      }
      const reply = await webToolReply(JSON.parse(body), receipt, '2025-06-18')
      if (reply) response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply))
      else response.writeHead(202).end()
    } catch {
      response.writeHead(400).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing web tool listener')
  return {
    url: 'http://127.0.0.1:' + address.port + '/mcp',
    token,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    }),
  }
}
