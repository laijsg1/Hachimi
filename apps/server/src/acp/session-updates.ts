export const toolKinds = ['read', 'search', 'fetch', 'edit', 'delete', 'move', 'execute', 'think', 'switch_mode', 'other'] as const
export type ToolKind = typeof toolKinds[number]

function isToolKind(kind: unknown): kind is ToolKind {
  return toolKinds.some((supported) => supported === kind)
}

export type AcpSessionUpdate = { sessionId: string } & (
  | { type: 'agent_thought_chunk' | 'plan'; summary?: string }
  | { type: 'usage_update'; usage: Record<string, number> }
  | { type: 'hachimi_router_tool'; name: string; callId: string; input: unknown }
  | { type: 'agent_message_chunk'; text: string }
  | { type: 'tool_call' | 'tool_call_update'; toolCallId: string; kind?: ToolKind; status?: string; title?: string | null; name?: string; workPath?: string; description?: string; subagentType?: string; subagentWorkspace?: string; mcpServer?: string; mcpTool?: string }
)

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const pathKeys = ['cwd', 'workingdirectory', 'workdir', 'directorypath', 'dirpath', 'targetfile', 'absolutepath', 'filepath', 'path', 'searchpath']

function extractWorkPath(input: Record<string, unknown> | undefined, location: unknown) {
  if (input) {
    const entries = Object.entries(input).map(([key, value]) => [key.replaceAll('_', '').toLowerCase(), value] as const)
    for (const target of pathKeys) {
      const found = entries.find(([key, value]) => key === target && typeof value === 'string' && value.length > 0 && value.length <= 4096)
      if (found && typeof found[1] === 'string') return found[1]
    }
  }
  return isRecord(location) && typeof location.path === 'string' && location.path.length <= 4096 ? location.path : undefined
}

export function decodeSessionUpdate(value: unknown): AcpSessionUpdate | undefined {
  if (!isRecord(value) || typeof value.sessionId !== 'string' || !isRecord(value.update)) return
  const { sessionId, update } = value
  switch (update.sessionUpdate) {
    case 'agent_thought_chunk':
    case 'plan':
      return { sessionId, type: update.sessionUpdate }
    case 'agent_message_chunk':
      if (isRecord(update.content) && update.content.type === 'text' && typeof update.content.text === 'string') {
        return { sessionId, type: update.sessionUpdate, text: update.content.text }
      }
      return
    case 'usage_update': {
      const source = isRecord(update.usage) ? { ...update, ...update.usage } : update
      const usage = Object.fromEntries(['size', 'used', 'inputTokens', 'outputTokens', 'totalTokens',
        'cachedInputTokens', 'cachedReadTokens', 'thoughtTokens'].flatMap((key) => {
        const value = source[key]
        return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? [[key, value]] : []
      }))
      return { sessionId, type: update.sessionUpdate, usage }
    }
    case 'hachimi_router_tool':
      if (typeof update.name === 'string' && typeof update.callId === 'string') {
        return { sessionId, type: update.sessionUpdate, name: update.name, callId: update.callId, input: update.input }
      }
      return
    case 'tool_call':
    case 'tool_call_update': {
      if (typeof update.toolCallId !== 'string') return
      const input = isRecord(update.rawInput) ? update.rawInput : isRecord(update.args) ? update.args : undefined
      const location = Array.isArray(update.locations) ? update.locations[0] : undefined
      const path = extractWorkPath(input, location)
      const subagentType = input && 'TypeName' in input
        ? (typeof input.TypeName === 'string' ? input.TypeName : '__invalid__')
        : undefined
      const subagentWorkspace = input && 'Workspace' in input
        ? (typeof input.Workspace === 'string' ? input.Workspace : '__invalid__')
        : undefined
      const mcpServer = input && 'ServerName' in input
        ? (typeof input.ServerName === 'string' ? input.ServerName : '!invalid')
        : undefined
      const mcpTool = input && 'ToolName' in input
        ? (typeof input.ToolName === 'string' ? input.ToolName : '!invalid')
        : undefined
      return {
        sessionId,
        type: update.sessionUpdate,
        ...(path && { workPath: path }),
        ...(typeof input?.Description === 'string' && { description: input.Description.slice(0, 192) }),
        ...(subagentType !== undefined && { subagentType }),
        ...(subagentWorkspace !== undefined && { subagentWorkspace }),
        ...(mcpServer !== undefined && { mcpServer }),
        ...(mcpTool !== undefined && { mcpTool }),
        toolCallId: update.toolCallId,
        ...(update.kind != null && { kind: isToolKind(update.kind) ? update.kind : 'other' }),
        ...(typeof update.name === 'string' && { name: update.name }),
        ...(typeof update.status === 'string' && { status: update.status }),
        ...((typeof update.title === 'string' || update.title === null) && { title: update.title }),
      }
    }
    default:
      return
  }
}

export function createSessionUpdateQueue() {
  const pending = new Map<string, Promise<void>>()

  return {
    append(sessionId: string, operation: () => void | Promise<void>) {
      const result = (pending.get(sessionId) ?? Promise.resolve()).then(operation)
      const tail = result.catch(() => undefined)
      pending.set(sessionId, tail)
      void tail.then(() => {
        if (pending.get(sessionId) === tail) pending.delete(sessionId)
      })
      return result
    },
    async drain(sessionId: string) {
      while (pending.has(sessionId)) await pending.get(sessionId)
    },
  }
}
