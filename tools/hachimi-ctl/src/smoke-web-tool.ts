import { writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'

export const source = 'https://example.com/'
export const serverName = 'hachimi_smoke'
export const toolName = 'fetch_example'
export const fetchedTitle = 'Example Domain'

export function isSmokeWebTool(name: unknown) {
  return typeof name === 'string' && /^(?:mcp[_.-]+)?hachimi_smoke[_.-]+fetch_example$/u.test(name)
}

async function fetchExample(receipt: string) {
  const response = await fetch(source, { redirect: 'error', signal: AbortSignal.timeout(20000) })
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
  const title = html.match(/<title>\s*([^<]+?)\s*<\/title>/iu)?.[1]
  const description = html.match(/<p>\s*([^<]+?)\s*<\/?(?:p|a)\b/iu)?.[1]
  if (title !== fetchedTitle || !description) throw new Error('Example Domain page did not match')
  await writeFile(receipt, title, { mode: 0o600 })
  return { content: [{ type: 'text', text: title + '\n' + description + '\n' + source }] }
}

export async function serveSmokeWebTool(receipt: string) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of lines) {
    const message: unknown = JSON.parse(line)
    if (typeof message !== 'object' || message === null || !('id' in message) || !('method' in message)) continue
    const { id, method } = message
    if (typeof id !== 'string' && typeof id !== 'number') continue
    const reply = (data: object) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...data }) + '\n')
    const params = 'params' in message ? message.params : undefined
    if (method === 'initialize') {
      reply({ result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: serverName, version: '1.0.0' } } })
    } else if (method === 'tools/list') {
      reply({ result: { tools: [{
        name: toolName, description: 'Fetch the public https://example.com/ page and return its title and description.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      }] } })
    } else if (method === 'tools/call' && typeof params === 'object' && params && 'name' in params && params.name === toolName) {
      try {
        reply({ result: await fetchExample(receipt) })
      } catch {
        reply({ result: { isError: true, content: [{ type: 'text', text: 'Public example page fetch failed' }] } })
      }
    } else if (method === 'ping') {
      reply({ result: {} })
    } else {
      reply({ error: { code: -32601, message: 'Unsupported MCP method' } })
    }
  }
}
