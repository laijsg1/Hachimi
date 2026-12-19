import { limitBytes } from './context-text.ts'

export const watchAnchorMaxBytes = 1024

export type FirstPollPolicy = 'baseline_only' | 'check_once'

export type WatchQueryIdentity = {
  entityKind: string
  entityId: string
  queryTemplate: string
  resolvedPublicQuery?: string | null
  publicSearchQuery: string | null
  watchKind?: string | null
}

export type CapturedPrivacySnapshot = {
  forgetRevision: number
  privacyRevision: number
  sweepPrivacyRevision: number
}

export type WatchAnchorRewriteCas = {
  targetWatchId: string
  expectedPriorAnchor: string
  expectedIdentity: WatchQueryIdentity
  expectedGrantGeneration: number
  capturedPrivacy: CapturedPrivacySnapshot
  directModelNomination: boolean
}

export type WatchAnchorMergeMode = 'replace' | 'append' | 'preserve' | 'stale_abort'

export type WatchAnchorMergeResult = {
  mode: WatchAnchorMergeMode
  anchor: string
}

function normLine(line: string): string {
  return line.normalize('NFKC').replace(/[\s\u3000]+/gu, ' ').trim().toLowerCase()
}

function splitNonEmptyLines(text: string): string[] {
  return text.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean)
}

function normField(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  return value.trim()
}

/** Compares two normalized complete watch query identities. */
export function watchQueryIdentityMatches(a: WatchQueryIdentity, b: WatchQueryIdentity): boolean {
  if (a.entityKind.trim() !== b.entityKind.trim()) return false
  if (a.entityId.trim() !== b.entityId.trim()) return false
  if (a.queryTemplate.trim() !== b.queryTemplate.trim()) return false
  if (normField(a.publicSearchQuery) !== normField(b.publicSearchQuery)) return false
  if (a.resolvedPublicQuery !== undefined && b.resolvedPublicQuery !== undefined) {
    if (normField(a.resolvedPublicQuery) !== normField(b.resolvedPublicQuery)) return false
  }
  if (a.watchKind !== undefined && a.watchKind !== null && b.watchKind !== undefined && b.watchKind !== null) {
    if (a.watchKind.trim() !== b.watchKind.trim()) return false
  }
  return true
}

export const sameWatchQueryIdentity = watchQueryIdentityMatches

function privacySnapshotMatches(a: CapturedPrivacySnapshot, b: CapturedPrivacySnapshot): boolean {
  return a.forgetRevision === b.forgetRevision
    && a.privacyRevision === b.privacyRevision
    && a.sweepPrivacyRevision === b.sweepPrivacyRevision
}

/** Clamps text to at most `maxBytes` UTF-8 bytes without splitting codepoints or surrogate pairs. */
export function clampWatchAnchorBytes(text: string, maxBytes = watchAnchorMaxBytes): string {
  const clamped = limitBytes(text, maxBytes)
  if (!clamped) return ''
  const lastCode = clamped.charCodeAt(clamped.length - 1)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) return clamped.slice(0, -1)
  return clamped
}

/** Slices the UTF-8-safe tail suffix of `text` fitting within `maxBytes` without splitting codepoints or surrogate pairs. */
export function sliceUtf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return ''
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return text
  let start = bytes.length - maxBytes
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++
  let sliced = bytes.subarray(start).toString('utf8')
  if (sliced.length > 0) {
    const firstCode = sliced.charCodeAt(0)
    if (firstCode >= 0xdc00 && firstCode <= 0xdfff) sliced = sliced.slice(1)
  }
  return sliced
}

function selectNewestSuffixLines(lines: readonly string[], maxBytes: number): string {
  if (maxBytes <= 0 || lines.length === 0) return ''
  const selected: string[] = []
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    const candidate = selected.length > 0 ? `${line}\n${selected.join('\n')}` : line
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      selected.unshift(line)
    } else if (selected.length === 0) {
      const tail = sliceUtf8Tail(line, maxBytes).trim()
      if (tail) selected.unshift(tail)
      break
    } else {
      break
    }
  }
  return selected.join('\n')
}

/**
 * Appends `fresh` lines onto `prior` with complete-line deduplication and a strict UTF-8 byte cap.
 * On overflow, reserves at least 670 bytes (>= 666 bytes / >= 65% after UTF-8 boundary rounding) for
 * the head of `prior` and keeps the newest suffix lines of `fresh` in the remaining tail budget.
 */
export function appendWatchAnchorBounded(prior: string, fresh: string, maxBytes = watchAnchorMaxBytes): string {
  if (maxBytes <= 0) return ''
  const priorLines = splitNonEmptyLines(prior)
  const seen = new Set(priorLines.map(normLine))
  const freshLines: string[] = []
  for (const line of splitNonEmptyLines(fresh)) {
    const key = normLine(line)
    if (!seen.has(key)) {
      seen.add(key)
      freshLines.push(line)
    }
  }
  const cleanPrior = priorLines.join('\n')
  if (freshLines.length === 0) {
    return cleanPrior ? clampWatchAnchorBytes(cleanPrior, maxBytes) : ''
  }
  if (!cleanPrior) {
    return selectNewestSuffixLines(freshLines, maxBytes)
  }
  const combined = `${cleanPrior}\n${freshLines.join('\n')}`
  if (Buffer.byteLength(combined, 'utf8') <= maxBytes) return combined

  const minHeadReserve = maxBytes === watchAnchorMaxBytes
    ? 670
    : Math.min(maxBytes, Math.ceil(maxBytes * 0.65) + 4)
  const priorBytes = Buffer.byteLength(cleanPrior, 'utf8')
  const headReserve = Math.min(priorBytes, minHeadReserve)
  let boundedHead = clampWatchAnchorBytes(cleanPrior, headReserve).trimEnd()
  const headBytes = Buffer.byteLength(boundedHead, 'utf8')
  if (headBytes >= maxBytes - 1) return clampWatchAnchorBytes(cleanPrior, maxBytes)

  const tailBudget = maxBytes - headBytes - 1
  const boundedFresh = selectNewestSuffixLines(freshLines, tailBudget)
  if (!boundedFresh) return clampWatchAnchorBytes(cleanPrior, maxBytes)

  const remainingForHead = maxBytes - 1 - Buffer.byteLength(boundedFresh, 'utf8')
  if (remainingForHead > headBytes) {
    boundedHead = clampWatchAnchorBytes(cleanPrior, remainingForHead).trimEnd()
  }
  return boundedHead ? `${boundedHead}\n${boundedFresh}` : boundedFresh
}

/** Builds a CAS token for guarded zero-extra-call watch anchor replacement when all preview/nomination guards pass. */
export function buildAnchorRewriteCas(params: {
  eligible: boolean
  directMergeWatchId?: string
  targetWatch?: {
    id: string
    anchor: string
    identity: WatchQueryIdentity
    grantGeneration: number
    privacy: CapturedPrivacySnapshot
  }
  redactedPreviewAnchor?: string
  maxBytes?: number
}): WatchAnchorRewriteCas | undefined {
  const maxBytes = params.maxBytes ?? watchAnchorMaxBytes
  const target = params.targetWatch
  if (!params.eligible || !params.directMergeWatchId || !target) return undefined
  if (target.id !== params.directMergeWatchId) return undefined
  if (Buffer.byteLength(target.anchor, 'utf8') > maxBytes) return undefined
  if (params.redactedPreviewAnchor !== target.anchor) return undefined
  return {
    targetWatchId: target.id,
    expectedPriorAnchor: target.anchor,
    expectedIdentity: target.identity,
    expectedGrantGeneration: target.grantGeneration,
    capturedPrivacy: target.privacy,
    directModelNomination: true,
  }
}

export type ResolveMergedWatchAnchorParams = {
  existingWatchId: string
  currentAnchor: string
  incomingAnchor: string
  currentIdentity: WatchQueryIdentity
  currentGrantGeneration: number
  currentPrivacy: CapturedPrivacySnapshot
  existingApproved: boolean
  candidateUntrusted: boolean
  targetWatchIdentity?: WatchQueryIdentity
  expectedGrantGeneration?: number
  capturedPrivacy?: CapturedPrivacySnapshot
  anchorRewrite?: WatchAnchorRewriteCas
  replacedWatchIds?: Set<string>
  maxBytes?: number
}

/**
 * Resolves how an incoming watch anchor merges into an existing watch:
 * 1. `stale_abort` if privacy, grant generation, or query identity drifted (works with OR without `anchorRewrite`).
 * 2. `preserve` if an untrusted (`pending_approval` or tainted) candidate targets an approved watch.
 * 3. `replace` if all CAS/nomination/size/once-per-tx guards pass.
 * 4. `append` otherwise via `appendWatchAnchorBounded`.
 */
export function resolveMergedWatchAnchor(params: ResolveMergedWatchAnchorParams): WatchAnchorMergeResult {
  const maxBytes = params.maxBytes ?? watchAnchorMaxBytes
  const cas = params.anchorRewrite

  if (params.capturedPrivacy && !privacySnapshotMatches(params.capturedPrivacy, params.currentPrivacy)) {
    return { mode: 'stale_abort', anchor: params.currentAnchor }
  }
  if (params.expectedGrantGeneration !== undefined && params.expectedGrantGeneration !== params.currentGrantGeneration) {
    return { mode: 'stale_abort', anchor: params.currentAnchor }
  }
  if (params.targetWatchIdentity && !watchQueryIdentityMatches(params.targetWatchIdentity, params.currentIdentity)) {
    return { mode: 'stale_abort', anchor: params.currentAnchor }
  }
  if (cas) {
    if (!privacySnapshotMatches(cas.capturedPrivacy, params.currentPrivacy)) {
      return { mode: 'stale_abort', anchor: params.currentAnchor }
    }
    if (cas.expectedGrantGeneration !== params.currentGrantGeneration) {
      return { mode: 'stale_abort', anchor: params.currentAnchor }
    }
    if (!watchQueryIdentityMatches(cas.expectedIdentity, params.currentIdentity)) {
      return { mode: 'stale_abort', anchor: params.currentAnchor }
    }
  }

  if (params.existingApproved && params.candidateUntrusted) {
    return { mode: 'preserve', anchor: params.currentAnchor }
  }

  const cleanIncoming = params.incomingAnchor.trim()
  if (
    cas
    && cas.directModelNomination === true
    && cas.targetWatchId === params.existingWatchId
    && Buffer.byteLength(params.currentAnchor, 'utf8') <= maxBytes
    && params.currentAnchor === cas.expectedPriorAnchor
    && !params.replacedWatchIds?.has(params.existingWatchId)
    && cleanIncoming.length > 0
  ) {
    params.replacedWatchIds?.add(params.existingWatchId)
    return { mode: 'replace', anchor: clampWatchAnchorBytes(cleanIncoming, maxBytes).trim() }
  }

  return { mode: 'append', anchor: appendWatchAnchorBounded(params.currentAnchor, cleanIncoming, maxBytes) }
}
