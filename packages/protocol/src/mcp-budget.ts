export type McpToolDefinition = {
  name: string
  description?: string
  inputSchema?: unknown
}

export function mcpToolBytes(tool: McpToolDefinition) {
  return new TextEncoder().encode(JSON.stringify({
    name: tool.name, description: tool.description ?? '', parameters: tool.inputSchema ?? { type: 'object' },
  })).length
}
