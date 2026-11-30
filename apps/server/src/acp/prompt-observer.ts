import type { SessionOffer } from './session-config.ts'

export type PromptObservation =
  | { kind: 'start'; mode: 'zero_tool' | 'coord' | 'worker' }
  | { kind: 'session'; sessionId: string; processGeneration: number; providerVersion: string | null }
  | { kind: 'negotiated'; sessionId: string; processGeneration: number; providerVersion: string | null; offer: SessionOffer; setupMs: number }
  | { kind: 'usage'; wire: Readonly<Record<string, unknown>>; decoded: Readonly<Record<string, number>> | null }
  | { kind: 'tool'; id: string }
  | { kind: 'prompt'; usage: unknown; elapsedMs: number }
  | { kind: 'end'; status: string }

export type PromptObserver = (event: PromptObservation) => void

export function observePrompt(observer: PromptObserver | undefined, event: PromptObservation) {
  // Diagnostics must not change the execution or error path.
  try { observer?.(event) } catch { /* observer is best-effort */ }
}
