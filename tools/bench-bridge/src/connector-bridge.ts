import { randomUUID } from 'node:crypto'
import type { ConnectorRuntime, ConnectorTool } from '../../../apps/server/src/services/connector-runtime.ts'
import { classifyBridgedTool } from './access-classifier.ts'
import type {
  AccessMode,
  BenchmarkKind,
  BridgedToolSpec,
  ClassifiedToolSpec,
  SidecarToolCallResult,
} from './types.ts'

export type SidecarToolCaller = {
  readonly url: string
  readonly token: string
  callTool(
    tool: string,
    args: Record<string, unknown>,
    callId: string,
    signal?: AbortSignal,
  ): Promise<SidecarToolCallResult>
}

export type ToolCallExecutionEvent = {
  readonly callId: string
  readonly tool: string
  readonly access: AccessMode
  readonly args: Record<string, unknown>
  readonly ok: boolean
  readonly error?: string
  readonly durationMs: number
}

export type BridgeConnectorOptions = {
  readonly benchmark: BenchmarkKind
  readonly connectorId: string
  readonly label: string
  readonly sidecar: SidecarToolCaller
  readonly tools: readonly BridgedToolSpec[]
  readonly onToolExecuted?: (event: ToolCallExecutionEvent) => void
}

export type BridgedConnectorBundle = {
  readonly connector: ConnectorRuntime
  readonly classifiedTools: readonly ClassifiedToolSpec[]
  readonly toolsByName: ReadonlyMap<string, ClassifiedToolSpec>
}

function safeConnectorId(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/gu, '_').slice(0, 64)
  if (!cleaned) throw new Error(`Invalid connectorId: ${JSON.stringify(raw)}`)
  return cleaned
}

function asArgsObject(args: unknown): Record<string, unknown> {
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    return args as Record<string, unknown>
  }
  return {}
}

/**
 * Builds a single Composio-shaped `ConnectorRuntime` that plugs directly into Hachimi's
 * production `broker.publishConnector(connector)` without modifying `apps/server`.
 *
 * Security invariants enforced here:
 * 1. Every tool gets a fail-closed deterministic `access: 'read' | 'write'` + MCP `annotations`.
 * 2. Production Broker intercepts every `access: 'write'` call via `permissions.request` BEFORE
 *    `execute` runs; denied writes never reach `execute` or the Python sidecar.
 * 3. `execute` ALWAYS invokes `beforeSend(true)` BEFORE forwarding to the sidecar, ensuring
 *    production Broker validates grant liveness, params hash, and atomically consumes approval
 *    + records `operation_receipts`.
 */
export function createBridgeConnector(options: BridgeConnectorOptions): BridgedConnectorBundle {
  const id = safeConnectorId(options.connectorId)
  const classifiedTools = options.tools.map((tool) => classifyBridgedTool(options.benchmark, tool))
  const toolsByName = new Map(classifiedTools.map((tool) => [tool.name, tool]))

  const connectorTools: ConnectorTool[] = classifiedTools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    action: tool.action,
    access: tool.access,
    annotations: {
      readOnlyHint: tool.annotations.readOnlyHint,
      destructiveHint: tool.annotations.destructiveHint,
    },
    transport: 'mcp',
    outputFields: {},
  }))

  const connector: ConnectorRuntime = {
    id,
    connectionId: `cid_${id}`,
    label: options.label,
    endpoint: options.sidecar.url,
    displayDestination: `${options.benchmark}-sandbox`,
    tools: connectorTools,
    credentials: () => ({ authorization: `Bearer ${options.sidecar.token}` }),
    async execute(toolName, args, signal, beforeSend) {
      const spec = toolsByName.get(toolName)
      if (!spec) {
        return { ok: false, error: `Unknown bridged tool: ${toolName}`, rejectedBeforeExecution: true }
      }

      // Mandatory production Broker gate: checks live grant, params hash, consumes approval
      // for write tools, and records operation receipt BEFORE any sidecar dispatch.
      beforeSend(true)

      const callId = randomUUID()
      const normalizedArgs = asArgsObject(args)
      const started = performance.now()
      try {
        const res = await options.sidecar.callTool(toolName, normalizedArgs, callId, signal)
        const durationMs = Math.round(performance.now() - started)
        options.onToolExecuted?.({
          callId,
          tool: toolName,
          access: spec.access,
          args: normalizedArgs,
          ok: res.ok,
          ...(res.error ? { error: res.error } : {}),
          durationMs,
        })
        if (!res.ok) {
          return { ok: false, error: res.error ?? 'sidecar_tool_failed' }
        }
        return { ok: true, data: res.data ?? { ok: true } }
      } catch (error) {
        const durationMs = Math.round(performance.now() - started)
        const message = error instanceof Error ? error.message : String(error)
        options.onToolExecuted?.({
          callId,
          tool: toolName,
          access: spec.access,
          args: normalizedArgs,
          ok: false,
          error: message,
          durationMs,
        })
        return { ok: false, error: message }
      }
    },
  }

  return { connector, classifiedTools, toolsByName }
}
