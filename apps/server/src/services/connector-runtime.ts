import type { OutputFields } from './broker-projection.ts'
import type { BeforeConnectorSend } from './mcp-remote.ts'
import type { RegisteredTool } from './broker-tools.ts'

export type ConnectorTool = RegisteredTool & { outputFields: OutputFields }
export type ConnectorRuntime = {
  id: string
  connectionId: string
  targetAccountId?: string
  label: string
  endpoint: string
  credentials?: () => Readonly<Record<string, string>>
  tools: ConnectorTool[]
  execute: (tool: string, args: unknown, signal: AbortSignal, beforeSend: BeforeConnectorSend) => Promise<{ ok: boolean; data?: unknown }>
  verified?: (tool: ConnectorTool) => void
}
