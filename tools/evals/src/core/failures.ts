import type { FailureKind } from '../contracts/targets.ts'

export class UnsupportedAdapterError extends Error {}

export class ObservedFailure extends Error {
  readonly failureKind: FailureKind
  readonly rawOutput: unknown
  constructor(kind: FailureKind, rawOutput: unknown, cause: unknown) {
    super(kind, { cause })
    this.failureKind = kind
    this.rawOutput = rawOutput
  }
}

export function classifyFailure(error: unknown): FailureKind {
  if (error instanceof ObservedFailure) return error.failureKind
  const name = error instanceof Error ? error.name : ''
  const message = error instanceof Error ? error.message : String(error)
  if (/FIXTURE_FAILED|ENV_PREFLIGHT_FAILED|\b(?:429|5\d\d|ECONNRESET|EAI_AGAIN|ENOTFOUND)\b|rate.?limit|socket hang up/iu.test(message)) return 'environment'
  if (/AbortError|TimeoutError|\btimeout\b|timed[ _-]?out|ETIMEDOUT/iu.test(name + ' ' + message)) return 'timeout'
  if (error instanceof SyntaxError || name === 'ZodError' || /invalid[ _-](?:output|json|reply)|output[ _-](?:invalid|limit)|malformed json/iu.test(message)) return 'invalid_output'
  return 'environment'
}

// L1 drivers may return caught errors as part of a scored observation.
export function observedFailureKind(...groups: Iterable<{ failureKind?: string }>[]): FailureKind | undefined {
  for (const group of groups) {
    for (const { failureKind } of group) {
      if (failureKind === 'environment' || failureKind === 'timeout' || failureKind === 'invalid_output') return failureKind
      if (failureKind) return classifyFailure(failureKind)
    }
  }
}
