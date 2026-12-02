// Only the HTTP transport is substituted. The child still does discovery,
// status handling, tool selection and the JSON-RPC exchange over its ACP pipes.
import { appendFileSync } from 'node:fs'

globalThis.fetch = async (url, options) => {
  const { method, params, id } = JSON.parse(String(options?.body))
  const result = (value: unknown) => Response.json({ jsonrpc: '2.0', id, result: value })
  if (method === 'initialize') return result({ protocolVersion: '2025-06-18' })
  if (method === 'notifications/initialized') return new Response(null, { status: 202 })
  if (method === 'tools/list') return result({ tools: [{ name: process.env.TEST_TOOL }, { name: process.env.TEST_TOOL + '_other' }] })
  if (method !== 'tools/call') throw new Error('Unexpected MCP method')
  appendFileSync(process.env.TEST_CALL_LOG!, JSON.stringify([String(url), params.name, params.arguments]) + '\n')
  const { status = 200, message = 'ok', isError = false } = params.arguments
  if (status !== 200) return new Response(null, { status })
  return result({ isError, content: [{ type: 'text', text: message }] })
}
