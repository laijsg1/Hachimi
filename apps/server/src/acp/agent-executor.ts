import type { PermissionDecision } from '@hachimi/protocol'
import type { ToolPermission } from './event-collapser.ts'
import type { AcpSessionUpdate } from './session-updates.ts'

export type AgentTurn = {
  sessionId: string
  text: string
  transient?: boolean
  onProviderError?: (status: number) => void
  signal: AbortSignal
  onUpdate: (update: AcpSessionUpdate) => void
  onPermission: (request: ToolPermission, signal: AbortSignal) => Promise<PermissionDecision>
}

export interface AgentExecutor {
  execute(turn: AgentTurn): Promise<'completed' | 'cancelled' | 'failed'>
  close(): Promise<void>
}
