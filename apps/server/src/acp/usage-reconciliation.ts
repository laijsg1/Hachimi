import type { GenerationWindow } from '../db/agy-usage-counts.ts'
import type { InputBasis, PromptOutcome, TokenCounts, UsageCall, UsageCapture } from '../model-usage-types.ts'
import { tokenCount, usageIdentifier } from '../model-usage-values.ts'
import { isRecord } from './session-updates.ts'

export function projectTokenCounts(usage: unknown): TokenCounts {
  const value = isRecord(usage) ? usage : {}
  const cachedRead = tokenCount(value.cachedReadTokens)
  const cachedInput = tokenCount(value.cachedInputTokens)
  return {
    input: tokenCount(value.inputTokens), output: tokenCount(value.outputTokens),
    read: cachedRead ?? cachedInput, readConflict: cachedRead !== null && cachedInput !== null && cachedRead !== cachedInput,
  }
}

export function mergeTokenCounts(previous: TokenCounts, next: TokenCounts): TokenCounts {
  return {
    input: next.input ?? previous.input, output: next.output ?? previous.output,
    read: next.read ?? previous.read, readConflict: next.read === null ? previous.readConflict : next.readConflict,
  }
}

const verifiedMissOnlyAgyVersions = new Set(['1.5.20', '1.5.21'])

export function agyInputBasis(version: string | null, resultUsage: unknown): InputBasis {
  return version !== null && verifiedMissOnlyAgyVersions.has(version)
    && isRecord(resultUsage) && tokenCount(resultUsage.inputTokens) !== null
    && tokenCount(resultUsage.cachedReadTokens) !== null && resultUsage.cachedInputTokens === undefined ? 'miss_only' : 'unknown'
}

export function reconcileUsage({
  window, notifications, final, basis, outcome, drained, singleCallKey,
}: {
  window: GenerationWindow; notifications: TokenCounts; final: TokenCounts | null
  basis: InputBasis; outcome: PromptOutcome; drained: boolean; singleCallKey?: string
}): UsageCapture {
  const acp = final === null ? notifications : mergeTokenCounts(notifications, final)
  const physical = window.capture === 'read' || window.capture === 'partial'
  // A positive tally and no physical rows indicate an incomplete source, even after a reply.
  const emptyConflict = !window.rows.length && [acp.input, acp.read, acp.output].some((value) => value !== null && value > 0)
  const complete = drained && physical && !emptyConflict
  const single = usageIdentifier(singleCallKey)
  const calls: UsageCall[] = window.rows.map((row) => ({
    rowid: row.rowid, callKey: null, evidence: 'gen', model: row.model, inputMiss: row.inputMiss,
    cacheRead: row.cacheRead, output: row.output, inputTotal: null, pairStatus: 'unknown',
  }))
  let conflict = complete && final?.readConflict === true
  if (complete && calls.length && final) {
    if (calls.length === 1 || basis !== 'unknown') {
      const comparable = calls.length === 1 ? acp : final
      conflict = compareGeneration(calls, comparable, basis)
      if (!conflict && !window.rows.some(({ bad }) => bad) && (calls.length === 1 || confirmsCallSet(calls, final, basis))) {
        fillCacheRead(calls, comparable.read)
      }
    } else if (!window.rows.some(({ bad }) => bad) && final.read !== null
      && confirmsCallSet(calls, final, 'miss_only') && !compareGeneration(calls, final, 'miss_only')) {
      fillCacheRead(calls, final.read)
    }
  } else if (!physical && single) {
    const miss = basis === 'inclusive' && acp.input !== null && acp.read !== null
      ? tokenCount(acp.input - acp.read) : basis === 'miss_only' ? acp.input : null
    conflict = acp.readConflict || (basis === 'inclusive' && acp.input !== null && acp.read !== null && miss === null)
    calls.push({
      rowid: null, callKey: single, evidence: 'acp', model: null, inputMiss: miss, cacheRead: acp.read,
      output: acp.output, inputTotal: conflict ? null : basis === 'inclusive' ? acp.input : null, pairStatus: 'unknown',
    })
  }
  for (const call of calls) {
    if (call.inputMiss !== null && call.cacheRead !== null) call.inputTotal = tokenCount(call.inputMiss + call.cacheRead)
    call.pairStatus = conflict ? 'conflict'
      : call.inputTotal !== null && call.cacheRead !== null ? 'known' : 'unknown'
  }
  if (complete && calls.length === 1 && single) {
    calls[0]!.callKey = single
    calls[0]!.evidence = 'both'
  }
  return {
    capture: !complete && physical ? 'partial' : window.capture, outcome,
    expectedCalls: complete ? calls.length : calls.length === 1 && single ? 1 : null, basis, acp, calls,
  }
}

function sum(calls: UsageCall[], field: 'inputMiss' | 'cacheRead' | 'output') {
  if (calls.some((call) => call[field] === null)) return null
  return tokenCount(calls.reduce((total, call) => total + (call[field] ?? 0), 0))
}

function compareGeneration(calls: UsageCall[], final: TokenCounts, basis: InputBasis) {
  const miss = sum(calls, 'inputMiss')
  const read = sum(calls, 'cacheRead')
  const output = sum(calls, 'output')
  const acpMiss = reportedMiss(final, basis)
  return final.readConflict || (acpMiss !== null && (acpMiss < 0 || (miss !== null && miss !== acpMiss)))
    || (read !== null && final.read !== null && read !== final.read)
    || (output !== null && final.output !== null && output !== final.output)
    || (final.read !== null && calls.reduce((total, call) => total + (call.cacheRead ?? 0), 0) > final.read)
}

function reportedMiss({ input, read }: TokenCounts, basis: InputBasis) {
  if (basis === 'inclusive' && input !== null && read !== null) return input - read
  return basis === 'miss_only' ? input : null
}

function confirmsCallSet(calls: UsageCall[], final: TokenCounts, basis: InputBasis) {
  const miss = reportedMiss(final, basis)
  return miss !== null && miss === sum(calls, 'inputMiss')
    && final.output !== null && final.output === sum(calls, 'output')
}

function fillCacheRead(calls: UsageCall[], read: number | null) {
  if (read === null) return
  const missing = calls.filter(({ cacheRead }) => cacheRead === null)
  const remaining = read - calls.reduce((total, call) => total + (call.cacheRead ?? 0), 0)
  if (remaining >= 0 && (missing.length === 1 || remaining === 0)) {
    for (const call of missing) {
      call.cacheRead = remaining
      call.evidence = 'both'
    }
  }
}
