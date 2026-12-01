import type { UsageContext } from '../model-usage-types.ts'
import type { ContentBlock, McpServer } from '@agentclientprotocol/sdk'
import type { PermissionDecision, SessionConfigPatch } from '@hachimi/protocol'
import type { ProjectTurn } from './project-execution.ts'
import type { ToolPermission } from './event-collapser.ts'
import type { AcpSessionUpdate } from './session-updates.ts'
import type { NegotiatedConfig, SessionOffer, SessionRouter } from './session-config.ts'

export type AgentTurn = {
  usage: UsageContext
  sessionId: string
  text: string
  transient?: boolean
  isolated?: boolean
  freshProcess?: boolean
  cwd?: string
  project?: ProjectTurn
  blocks?: ContentBlock[]
  mcpServers?: McpServer[]
  onDisconnected?: () => void
  config?: SessionConfigPatch
  routeModel?: SessionRouter
  onNegotiated?: (config: NegotiatedConfig, initial: SessionOffer) => void
  onDrainingUpdate?: (update: AcpSessionUpdate) => void
  onIsolated?: (quiescence: Promise<unknown>) => void
  onUpdate: (update: AcpSessionUpdate) => void | Promise<void>
  onProviderError?: (status: number) => void
  signal: AbortSignal
  onPermission: (request: ToolPermission, signal: AbortSignal) => Promise<PermissionDecision>
}

export interface AgentExecutor {
  execute(turn: AgentTurn): Promise<'completed' | 'cancelled' | 'failed' | 'interrupted_unknown'>
  close(): Promise<void>
}

export async function executeUntilQuiescent(executor: AgentExecutor, turn: Omit<AgentTurn, 'onIsolated'>) {
  let quiescence: Promise<unknown> | undefined
  try {
    return await executor.execute({ ...turn, onIsolated(pending) { quiescence = pending } })
  } finally {
    await quiescence?.catch(() => undefined)
  }
}
