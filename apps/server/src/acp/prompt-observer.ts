import type { SessionOffer } from './session-config.ts'

export type PromptObservation = { invocationId?: string } & (
  | { kind: 'start'; mode: 'zero_tool' | 'coord' | 'worker' }
  | { kind: 'session'; mode?: 'zero_tool' | 'coord' | 'worker'; sessionId: string; processGeneration: number; providerVersion: string | null; path?: 'new' | 'resume' | 'load' | 'hot' }
  | { kind: 'negotiated'; mode?: 'zero_tool' | 'coord' | 'worker'; confirmedMode?: string; sessionId: string; processGeneration: number; providerVersion: string | null; offer: SessionOffer; setupMs: number }
  | { kind: 'usage'; wire: Readonly<Record<string, unknown>>; decoded: Readonly<Record<string, number>> | null }
  | { kind: 'tool'; id: string; toolName?: string }
  | { kind: 'prompt'; usage: unknown; elapsedMs: number }
  | { kind: 'end'; status: string }
)

export type PromptObserver = (event: PromptObservation) => void

export function observePrompt(observer: PromptObserver | undefined, event: PromptObservation) {
  // Diagnostics must not change the execution or error path.
  try { observer?.(event) } catch { /* observer is best-effort */ }
}
