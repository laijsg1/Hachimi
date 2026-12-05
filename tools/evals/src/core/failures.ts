import { failureKinds } from '../contracts/targets.ts'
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

// Only provably external failures (upstream provider 429/5xx, network, fixture construction) are
// environment failures eligible for retry and denominator exclusion (docs/EVAL_CHARTER.md §3.2).
const provableEnvironment = /FIXTURE_FAILED|ENV_PREFLIGHT_FAILED|fixture_packing_invalid|ambient_model_unavailable|\b(?:HTTP\s*(?:429|5\d\d)|429|50[0234]|ECONNRESET|EAI_AGAIN|ENOTFOUND)\b|rate.?limit|socket hang up/iu
const knownFailureKinds = new Set<string>(failureKinds)

export function isProviderEnvironmentStatus(status: number | undefined): boolean {
  return status === 429 || (status !== undefined && status >= 500)
}

function extractErrorStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  if ('status' in error && typeof error.status === 'number') return error.status
  if ('data' in error && typeof error.data === 'object' && error.data !== null
    && 'status' in error.data && typeof error.data.status === 'number') {
    return error.data.status
  }
  return undefined
}

export function classifyFailure(error: unknown): FailureKind {
  if (error instanceof ObservedFailure) return error.failureKind
  if (isProviderEnvironmentStatus(extractErrorStatus(error))) return 'environment'
  const name = error instanceof Error ? error.name
    : typeof error === 'object' && error !== null && 'name' in error ? String(error.name) : ''
  const message = error instanceof Error ? error.message
    : typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : String(error)
  if (provableEnvironment.test(message)) return 'environment'
  if (/AbortError|TimeoutError|\btimeout\b|timed[ _-]?out|ETIMEDOUT/iu.test(name + ' ' + message)) return 'timeout'
  if (error instanceof SyntaxError || name === 'ZodError' || /invalid[ _-](?:output|json|reply)|output[ _-](?:invalid|limit)|malformed json/iu.test(message)) return 'invalid_output'
  return 'product_error'
}

// L1 drivers may return caught errors as part of a scored observation.
// Prefer any non-environment failure over environment so a product crash or timeout cannot be hidden.
export function observedFailureKind(...groups: Iterable<{ failureKind?: string }>[]): FailureKind | undefined {
  let environment: FailureKind | undefined
  for (const group of groups) {
    for (const { failureKind } of group) {
      if (!failureKind) continue
      const kind: FailureKind = knownFailureKinds.has(failureKind) ? failureKind as FailureKind : classifyFailure(failureKind)
      if (kind !== 'environment') return kind
      environment = kind
    }
  }
  return environment
}
