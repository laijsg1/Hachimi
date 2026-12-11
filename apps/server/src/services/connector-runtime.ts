import type { OutputFields } from './broker-projection.ts'
import type { BeforeConnectorSend } from './mcp-remote.ts'
import type { VaultRequest } from './vault-request.ts'
import type { RegisteredTool } from './broker-tools.ts'

export type ConnectorTool = RegisteredTool & { outputFields: OutputFields }
type Credentials = () => Readonly<Record<string, string>>

export type ConnectorPreflightResult =
  | { ok: true; resolvedVersion?: string }
  | { ok: false; error: string; rejectedBeforeExecution: true }

type VaultExecution = { prepare: (name: string, args: unknown) => VaultRequest & { credentials: Credentials; credentialVersion: number }; preflight?: never; execute?: never }
type ConnectorExecution = {
  prepare?: never
  credentials?: Credentials
  preflight?: (tool: string, args: unknown, signal: AbortSignal, beforeSend: BeforeConnectorSend) => Promise<ConnectorPreflightResult>
  execute: (tool: string, args: unknown, signal: AbortSignal, beforeSend: BeforeConnectorSend, resolvedVersion?: string) => Promise<{
    ok: boolean; data?: unknown; error?: string; rejectedBeforeExecution?: boolean
  }>
}

export type ConnectorRuntime = {
  id: string
  connectionId: string
  targetAccountId?: string
  label: string
  endpoint: string
  displayDestination?: string
  tools: ConnectorTool[]
} & (VaultExecution | ConnectorExecution)
