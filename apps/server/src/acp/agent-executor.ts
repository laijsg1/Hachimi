import type { WorkerActivation } from './worker-cache-scope.ts'
import type { UsageCapture, UsageContext } from '../model-usage-types.ts'
import type { ContentBlock, McpServer } from '@agentclientprotocol/sdk'
import type { PermissionDecision, SessionConfigPatch } from '@hachimi/protocol'
import type { ProjectTurn } from './project-execution.ts'
import type { ToolPermission } from './event-collapser.ts'
import type { AcpSessionUpdate } from './session-updates.ts'
import type { NegotiatedConfig, SessionOffer, SessionRouter } from './session-config.ts'

export type WorkerSetup = {
  path: 'new' | 'resume'; sessionId: string; providerVersion: string | null; model: string | null; thought: string | null
  mode?: string
  processId: string; processGeneration: number
}

export type WorkerContinuation = {
  activation: WorkerActivation
  expected?: { model: string; thought: string; providerVersion: string | null; route: SessionRouter }
  verifyIdentity?: () => Promise<boolean>
  blocks(kind: 'seed' | 'delta'): Promise<ContentBlock[]>
  onPrepared(setup: WorkerSetup): void
  beforePrompt(setup: WorkerSetup): void
  onQuiescent(result: {
    setup?: WorkerSetup; sent: boolean; drained: boolean; cached: boolean; nonRetryable?: boolean; usage?: UsageCapture; modelCallMs?: number; contextTokens?: number
  }): void
}

export type AgentTurn = {
  invocationId?: string
  usage: UsageContext
  sessionId: string
  text: string
  transient?: boolean
  isolated?: boolean
  freshProcess?: boolean
  cwd?: string
  project?: ProjectTurn
  scopedReport?: { cwd: string; reportScope: string }
  blocks?: ContentBlock[]
  systemPromptAppend?: string
  continuation?: WorkerContinuation
  mcpServers?: McpServer[]
  onDisconnected?: () => boolean | void | Promise<boolean | void>
  beforePrompt?: () => void | boolean
  config?: SessionConfigPatch
  routeModel?: SessionRouter
  onNegotiated?: (config: NegotiatedConfig, initial: SessionOffer) => void
  onEndTurn?: () => void
  pendingWrite?: () => Promise<void> | undefined
  onDrainingUpdate?: (update: AcpSessionUpdate) => void
  onIsolated?: (quiescence: Promise<unknown>) => void
  onUpdate: (update: AcpSessionUpdate) => void | Promise<void>
  onProviderError?: (status: number) => void
  signal: AbortSignal
  onPermission: (request: ToolPermission, signal: AbortSignal) => Promise<PermissionDecision>
}

export interface AgentExecutor {
  readonly sessionCacheBackend?: 'local' | 'socket'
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
