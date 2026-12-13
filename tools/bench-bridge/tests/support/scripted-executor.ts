import type { AgentExecutor } from '../../../../apps/server/src/eval-exports.ts'

async function mcpRpc(url: string, auth: string, method: string, params?: unknown, id?: number) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      ...(id !== undefined && { id }),
      method,
      ...(params !== undefined && { params }),
    }),
    signal: AbortSignal.timeout(10_000),
  })
  return {
    status: response.status,
    body: response.status === 202 ? null : (await response.json()) as Record<string, unknown>,
  }
}

export function createScriptedMcpExecutor(
  runScript: (ctx: {
    readonly prompt: string
    readonly listTools: () => Promise<readonly { readonly name: string; readonly description: string }[]>
    readonly callTool: (exposedName: string, args: Record<string, unknown>) => Promise<{
      readonly isError: boolean
      readonly text: string
    }>
  }) => Promise<string>,
): AgentExecutor {
  return {
    async close() {},
    async execute(turn) {
      const connectorServer = turn.mcpServers?.find((srv) => srv.name.startsWith('hachimi_c_'))
      if (!connectorServer || !('url' in connectorServer)) {
        throw new Error('Expected published Hachimi connector MCP server on worker turn')
      }
      const authHeader = connectorServer.headers.find((h) => h.name.toLowerCase() === 'authorization')?.value
      if (!authHeader) throw new Error('Missing MCP Authorization header')

      const init = await mcpRpc(connectorServer.url, authHeader, 'initialize', { protocolVersion: '2025-06-18' }, 1)
      if (init.status !== 200) throw new Error(`MCP initialize failed: ${init.status}`)
      const ready = await mcpRpc(connectorServer.url, authHeader, 'notifications/initialized')
      if (ready.status !== 202) throw new Error(`MCP notifications/initialized failed: ${ready.status}`)

      let nextId = 2
      const listTools = async () => {
        const res = await mcpRpc(connectorServer.url, authHeader, 'tools/list', {}, nextId++)
        const result = (res.body?.result ?? {}) as { tools?: { name: string; description: string }[] }
        return result.tools ?? []
      }
      const callTool = async (exposedName: string, args: Record<string, unknown>) => {
        const res = await mcpRpc(
          connectorServer.url,
          authHeader,
          'tools/call',
          { name: exposedName, arguments: args },
          nextId++,
        )
        if (res.body && 'error' in res.body && res.body.error) {
          return { isError: true, text: JSON.stringify(res.body.error) }
        }
        const result = (res.body?.result ?? {}) as {
          isError?: boolean
          content?: { type: string; text?: string }[]
        }
        const text = (result.content ?? []).map((c) => c.text ?? '').join('\n')
        return { isError: Boolean(result.isError), text }
      }

      const finalText = await runScript({ prompt: turn.text, listTools, callTool })
      await turn.onUpdate({ sessionId: turn.sessionId, type: 'agent_message_chunk', text: finalText })
      return 'completed'
    },
  }
}
