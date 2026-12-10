import type { OutputFields } from './broker-projection.ts'
import type { BeforeConnectorSend } from './mcp-remote.ts'
import type { VaultRequest } from './vault-request.ts'
import type { RegisteredTool } from './broker-tools.ts'

export type ConnectorTool = RegisteredTool & { outputFields: OutputFields }
type Credentials = () => Readonly<Record<string, string>>

type VaultExecution = { prepare: (name: string, args: unknown) => VaultRequest & { credentials: Credentials; credentialVersion: number }; execute?: never }
type ConnectorExecution = {
  prepare?: never
  credentials?: Credentials
  execute: (tool: string, args: unknown, signal: AbortSignal, beforeSend: BeforeConnectorSend) => Promise<{
    ok: boolean; data?: unknown; error?: string; rejectedBeforeExecution?: boolean
  }>
}

export type ConnectorRuntime = {
  id: string
  connectionId: string
  targetAccountId?: string
  label: string
  endpoint: string
  tools: ConnectorTool[]
} & (VaultExecution | ConnectorExecution)
