import type { SupportedLocale, TurnV2 } from '@hachimi/protocol'
import type { ModelUsageSink, UsageContext } from '../model-usage-types.ts'
import type { RouterCoordServer } from '../services/router-coord-server.ts'
import type { RouterTool } from '../services/router-tools.ts'
import type { PromptUsageSource } from './prompt-usage.ts'
import type { Readable, Writable } from 'node:stream'
import type { ContentBlock, McpServer } from '@agentclientprotocol/sdk'
import type { SessionOffer } from './session-config.ts'
import type { ModelTier, RouterFallback } from './router-tier-negotiation.ts'
import type { PromptObserver } from './prompt-observer.ts'
import type { RouterActivation, RouterCacheScope } from './router-cache-scope.ts'
import type { UsageCapture } from '../model-usage-types.ts'
import type { ModelTierDiagnostic } from '../observability-types.ts'
import type { AcpFailurePhase } from './failure-diagnostics.ts'
import type { RouterProcess } from './router-transport.ts'

export type RouterTransport = { stdin: Writable; stdout: Readable; closed: Promise<unknown>; stop: (retain?: boolean) => Promise<void>; stored?: () => Promise<boolean>; disconnected?: Promise<void>; seal?: (sessionId?: string, preservePrevious?: boolean) => Promise<boolean>; drained?: () => boolean; usageSource?: PromptUsageSource; routerHome?: string; routerHomeRemote?: boolean }
export type RouterBoundary = {
  cwd: string
  port: number
  available: () => boolean
  launch: (signal: AbortSignal, mode: RouterRound['mode'], activation?: RouterActivation, mount?: McpServer) => Promise<RouterTransport>
  cleanup: () => Promise<void>
  purge?: (homeScope?: string) => Promise<void>
}
export type RouterTurnLease = {
  task: Pick<TurnV2, 'id' | 'sessionId' | 'userMessageId' | 'generation' | 'runEpoch'>
  live: () => boolean
  tool: RouterTool
}
export type RouterResolvedModel = {
  model: string | null
  tier: ModelTier
  resolvedTier: ModelTier | null
  thoughtLevel: string | null
}
export type RouterRound = {
  usage: UsageContext
  signal: AbortSignal
  blocks: ContentBlock[]
  tier?: ModelTier
  text: (delta: string) => void
  onUsage?: (usage: Readonly<Record<string, number>>) => void
  onResolved?: (info: RouterResolvedModel) => void
  onDiagnostic?: (diagnostic: ModelTierDiagnostic) => void
  beforePrompt?: () => void
  drain?: () => Promise<boolean | void>
  onDisconnected?: () => void
  onPolicyViolation?: (reason: string) => void
  compact?: boolean
} & ({ mode: 'coord'; coordination?: McpServer; turnLease?: RouterTurnLease; continuation?: RouterContinuation; locale?: SupportedLocale } | { mode: 'zero_tool' })
export type RouterSetup = {
  sessionId: string; providerVersion: string | null; model: string | null; thought: string | null
  processId: string; processGeneration: number
}
export type RouterContinuation = {
  scope: RouterCacheScope
  residentHold?: () => void
  expected?: Pick<RouterSetup, 'providerVersion' | 'model' | 'thought'>
  verifyIdentity(): Promise<boolean>
  beforePrompt(setup: RouterSetup): void
  observeContext(tokens: number): void
  captured(capture: UsageCapture): void
  settled(stored: boolean, drained: boolean): void
  onCompactStarted?: () => void
  onCompacted?: (info: { contextTokens: number | null; modelCallMs: number }) => void
  cancelled?(live: () => boolean, discard: () => Promise<void>): boolean
  activated?(processId: string, generation: number): void
  onResumeModelUnreported?(): void
  storageConfirmed?: boolean
  storageResult?(stored: boolean): void
  compactInvalidation?(): string | undefined
  verifyCompact?: () => Promise<boolean | string>
  watchCompact?: (invalidate: (reason?: string) => void) => () => void
  invalidateBinding?: (reason: string) => void
}
export type ActiveRound = RouterRound & {
  invocationId: string
  session?: string
  tools: Set<string>
  failed: boolean
  sent?: boolean
  terminal?: boolean
  unconfirmed?: boolean
  cancelledReply?: boolean
  owned?: RouterProcess
  observedContext?: boolean
  failurePhase?: AcpFailurePhase
  wireFailureReason?: string
  wireFailureError?: Error
  resolvedModel?: string | null
  resolvedTier?: ModelTier | null
  resolvedThoughtLevel?: string | null
}
export type RouterExecutorOptions = {
  allowRouter?: () => Promise<boolean>
  model?: string; thought?: string; maxSessions?: number; idleMs?: number; cancelMs?: number
  modelRetryDelaysMs?: readonly number[]
  compactThresholdTokens?: number; compactInstructions?: string; compactTimeoutMs?: number
  coord?: Pick<RouterCoordServer, 'openConnection'>
  systemPromptAppend?: string
  observePrompt?: PromptObserver
  onError?: (error: unknown, info: { invocationId: string; mode: RouterRound['mode'] }) => void
  usageSink?: ModelUsageSink
  onTiming?: (timing: { tier: ModelTier; mode: RouterRound['mode']; sessionSetupMs: number; promptMs: number }) => void
  onNegotiated?: (offer: SessionOffer & { sessionId: string; modeId: 'default'; mode: RouterRound['mode']; tier: ModelTier; fallback: RouterFallback[] }) => void
}
