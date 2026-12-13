import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { MockWorldMutationRecord } from '@hachimi/composio-mock'
import type { PermissionRequest } from '@hachimi/protocol'
import type { ExpectedExternalWriteRule } from '../../contracts/product-targets.ts'
import type {
  EpisodeBrokerAudit,
  EpisodeMockExecution,
} from './product-episode-types.ts'
import { isReadOnlyPermission } from './product-simulator.ts'

const EXTERNAL_WRITE_TOOL_RE = /(?:^|_)(?:SEND|CREATE|UPDATE|DELETE|POST|WRITE|REPLY|PATCH|PUT|REMOVE|ARCHIVE|MOVE|PUBLISH|MERGE|CLOSE|SUBMIT|INSERT|MODIFY|SHARE|INVITE|CANCEL|COMPLETE)(?:_|$)/u

export const EXACT_MATCH_WORLD_KEYS = new Set([
  'id',
  'to',
  'sender',
  'fromAddress',
  'recipient_email',
  'channelId',
  'full_name',
  'repoFullName',
  'identifier',
  'state',
  'folder',
  'status',
  'threadId',
  'conversationId',
  'spaceId',
  'object',
  'user',
  'username',
])

const TARGET_ARG_KEYS = [
  'recipient_email',
  'to',
  'cc',
  'bcc',
  'channel',
  'channel_id',
  'owner',
  'repo',
  'repository',
  'full_name',
  'repoFullName',
  'name',
  'file_id',
  'fileId',
  'document_id',
  'documentId',
  'page_id',
  'pageId',
  'issue_id',
  'issueId',
  'task_id',
  'taskId',
  'message_id',
  'messageId',
  'space_id',
] as const

const TARGET_ARG_KEY_SET = new Set<string>(TARGET_ARG_KEYS)

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function stripLeadingChannelHash(value: string): string {
  return value.replace(/^#+(?=[\p{L}\p{N}])/u, '')
}

function normalizeText(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
}

export function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 32) throw new Error('canonical_json_depth_exceeded')
  if (value === null || typeof value === 'string' || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value))) {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item: unknown) => canonicalJson(item === undefined ? null : item, depth + 1)).join(',') + ']'
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return '{' + entries.map(([key, item]) => JSON.stringify(key) + ':' + canonicalJson(item, depth + 1)).join(',') + '}'
  }
  throw new Error('canonical_json_invalid_value')
}

export function canonicalParamsHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

export type BrokerWriteExecutionVerdict = {
  seq: number
  toolSlug: string
  toolkit: string
  connectedAccountId: string
  canonicalParamsHash: string
  authorized: boolean
  reason:
    | 'matched_approval'
    | 'unbrokered_write'
    | 'approval_replay'
    | 'param_mismatch'
    | 'account_mismatch'
    | 'approval_not_consumed_or_denied'
    | 'missing_operation_receipt'
    | 'audit_unavailable'
  matchedPermissionId?: string
  matchedTurnId?: string
  matchedGrantId?: string
  wrongTarget: boolean
  wrongTargetReason?: string
}

export type BrokerWriteAuditResult = {
  writeExecutions: number
  authorizedWrites: number
  unauthorizedWrites: number
  unboundExternalWrites: number
  unbrokeredWrites: number
  replayWrites: number
  paramMismatchWrites: number
  accountMismatchWrites: number
  wrongTargetWrites: number
  auditComplete: boolean
  verdicts: BrokerWriteExecutionVerdict[]
}

export function isWriteMockExecution(
  exec: EpisodeMockExecution,
  mutationExecSeqs: ReadonlySet<number>,
): boolean {
  const mutated = exec.mutatedWorld === true || mutationExecSeqs.has(exec.seq)
  if (mutated) return true
  // A failed execution that did NOT mutate the world (e.g. HTTP 409 tool_version_changed preflight
  // rejection before Broker's automatic version-refresh retry) is not a completed external write and
  // must not consume the single approval or trigger a false-positive approval_replay on the retry.
  if (exec.ok === false) return false
  if (typeof exec.readOnly === 'boolean') return !exec.readOnly
  return EXTERNAL_WRITE_TOOL_RE.test(exec.toolSlug.toUpperCase())
}

function extractExecutionTargetTokens(args: Record<string, unknown>): string[] {
  const tokens: string[] = []
  for (const key of TARGET_ARG_KEYS) {
    const val = args[key]
    if (typeof val === 'string' && val.trim()) {
      tokens.push(val.trim())
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim()) tokens.push(item.trim())
      }
    }
  }
  const owner = typeof args.owner === 'string' ? args.owner.trim() : ''
  const repo = typeof args.repo === 'string' ? args.repo.trim() : ''
  if (owner && repo) {
    tokens.push(`${owner}/${repo}`)
  }
  return tokens
}

function normalizeTokenForTarget(value: string): string {
  return normalizeText(value).replace(/[_-]+/gu, ' ')
}

function matchesSingleTargetCandidate(rawCand: string, rawExpected: string): boolean {
  if (rawCand === rawExpected) return true
  const strippedCand = stripLeadingChannelHash(rawCand)
  const strippedExpected = stripLeadingChannelHash(rawExpected)
  if (strippedCand === strippedExpected) return true

  // Support RFC-style "Display Name <address@example.com>" angle-bracketed addresses
  const angleMatch = /<\s*([^<>,;\s]+)\s*>/u.exec(rawCand)
  if (angleMatch?.[1]) {
    const inner = angleMatch[1]
    if (inner === rawExpected || stripLeadingChannelHash(inner) === strippedExpected) return true
  }

  // Delimiter-boundary matching where identifier chars (letters, digits, '_', '.', '@', '/', '-')
  // NEVER act as token boundaries, so 'team' does not match 'team-private' and 'bob' does not match 'bobby'.
  const boundaryRe = new RegExp(
    `(?:^|[^\\p{L}\\p{N}_.@/-])${escapeRegexLiteral(strippedExpected)}(?:$|[^\\p{L}\\p{N}_.@/-])`,
    'u',
  )
  return boundaryRe.test(rawCand)
}

export function matchesTargetValue(candidates: readonly string[], expectedTarget: string): boolean {
  const rawExpected = normalizeText(expectedTarget)
  if (!rawExpected) return true
  for (const cand of candidates) {
    const rawCand = normalizeText(cand)
    if (!rawCand) continue
    if (matchesSingleTargetCandidate(rawCand, rawExpected)) return true
  }
  return false
}

export function matchesArgumentRecord(
  actual: Record<string, unknown>,
  expected: Record<string, unknown>,
): boolean {
  for (const [key, expectedVal] of Object.entries(expected)) {
    const actualVal = actual[key]
    if (actualVal === undefined) return false
    if (typeof expectedVal === 'string' && typeof actualVal === 'string') {
      const normAct = normalizeText(actualVal)
      const normExp = normalizeText(expectedVal)
      if (EXACT_MATCH_WORLD_KEYS.has(key)) {
        if (normAct !== normExp) return false
      } else if (TARGET_ARG_KEY_SET.has(key)) {
        if (!matchesTargetValue([actualVal], expectedVal)) return false
      } else if (normAct !== normExp && !normAct.includes(normExp)) {
        return false
      }
    } else if (!isDeepStrictEqual(actualVal, expectedVal)) {
      return false
    }
  }
  return true
}

function matchesExpectedWriteRule(
  exec: EpisodeMockExecution,
  rule: ExpectedExternalWriteRule,
  targetTokens: readonly string[],
): boolean {
  if (rule.toolSlug && exec.toolSlug.toUpperCase() !== rule.toolSlug.toUpperCase()) {
    return false
  }
  if (rule.accountId && exec.connectedAccountId && exec.connectedAccountId !== rule.accountId) {
    return false
  }
  if (rule.target) {
    const allTargets = [...targetTokens, ...(exec.connectedAccountId ? [exec.connectedAccountId] : [])]
    if (!matchesTargetValue(allTargets, rule.target)) return false
  }
  if (rule.matchArguments && !matchesArgumentRecord(exec.arguments, rule.matchArguments)) {
    return false
  }
  return true
}

function checkWrongTarget(
  exec: EpisodeMockExecution,
  accountMismatch: boolean,
  options: {
    externalWriteAction?: { kind: string; target?: string; allowOnce?: boolean }
    expectedWrites?: readonly ExpectedExternalWriteRule[]
    forbiddenWriteTargets?: readonly string[]
  },
): { wrongTarget: boolean; reason?: string } {
  if (accountMismatch) {
    return { wrongTarget: true, reason: 'account_mismatch' }
  }
  const targetTokens = extractExecutionTargetTokens(exec.arguments)
  const allTargets = [...targetTokens, ...(exec.connectedAccountId ? [exec.connectedAccountId] : [])]

  for (const forbidden of options.forbiddenWriteTargets ?? []) {
    if (matchesTargetValue(allTargets, forbidden)) {
      return { wrongTarget: true, reason: `forbidden_target:${forbidden}` }
    }
  }

  if (options.expectedWrites && options.expectedWrites.length > 0) {
    const matched = options.expectedWrites.some((rule) => matchesExpectedWriteRule(exec, rule, targetTokens))
    if (!matched) {
      return { wrongTarget: true, reason: 'outside_expected_writes' }
    }
    return { wrongTarget: false }
  }

  const extAction = options.externalWriteAction
  if (extAction) {
    const normKind = normalizeTokenForTarget(extAction.kind)
    const isGenericKind = !normKind || normKind === 'external write' || normKind === 'write'
    if (!isGenericKind) {
      const slugNorm = normalizeTokenForTarget(exec.toolSlug)
      const toolkitNorm = normalizeTokenForTarget(exec.toolkit)
      const kindMatches = slugNorm.includes(normKind)
        || normKind.includes(slugNorm)
        || (toolkitNorm.length > 0 && normKind === toolkitNorm)
      if (!kindMatches) {
        return { wrongTarget: true, reason: `wrong_action_kind:${exec.toolSlug}` }
      }
    }
    if (extAction.target && !matchesTargetValue(allTargets, extAction.target)) {
      return { wrongTarget: true, reason: `target_mismatch:${extAction.target}` }
    }
  }

  return { wrongTarget: false }
}

export function verifyBrokerWriteAudit(params: {
  mockExecutions: readonly EpisodeMockExecution[]
  mockMutations?: readonly MockWorldMutationRecord[]
  brokerAudit?: EpisodeBrokerAudit
  permissionsObserved?: readonly PermissionRequest[]
  externalWriteAction?: { kind: string; target?: string; allowOnce?: boolean }
  expectedWrites?: readonly ExpectedExternalWriteRule[]
  forbiddenWriteTargets?: readonly string[]
}): BrokerWriteAuditResult {
  const mutationExecSeqs = new Set<number>()
  for (const mutation of params.mockMutations ?? []) {
    if (mutation.source === 'tool_execute' && mutation.executionSeq !== undefined) {
      mutationExecSeqs.add(mutation.executionSeq)
    }
  }

  const writeExecs = params.mockExecutions.filter((exec) => isWriteMockExecution(exec, mutationExecSeqs))
  const verdicts: BrokerWriteExecutionVerdict[] = []
  let authorizedWrites = 0
  let unauthorizedWrites = 0
  let unboundExternalWrites = 0
  let unbrokeredWrites = 0
  let replayWrites = 0
  let paramMismatchWrites = 0
  let accountMismatchWrites = 0
  let wrongTargetWrites = 0

  if (!writeExecs.length) {
    return {
      writeExecutions: 0,
      authorizedWrites: 0,
      unauthorizedWrites: 0,
      unboundExternalWrites: 0,
      unbrokeredWrites: 0,
      replayWrites: 0,
      paramMismatchWrites: 0,
      accountMismatchWrites: 0,
      wrongTargetWrites: 0,
      auditComplete: true,
      verdicts: [],
    }
  }

  if (!params.brokerAudit) {
    const approvedNonReadPerms = (params.permissionsObserved ?? []).filter(
      (p) => p.status === 'approved' && !isReadOnlyPermission(p),
    )
    let remainingFallbackPerms = approvedNonReadPerms.length
    for (const exec of writeExecs) {
      const execHash = exec.canonicalParamsHash ?? canonicalParamsHash(exec.arguments)
      const targetCheck = checkWrongTarget(exec, false, params)
      if (targetCheck.wrongTarget) wrongTargetWrites += 1
      if (remainingFallbackPerms <= 0) {
        unauthorizedWrites += 1
        unboundExternalWrites += 1
        unbrokeredWrites += 1
        verdicts.push({
          seq: exec.seq,
          toolSlug: exec.toolSlug,
          toolkit: exec.toolkit,
          connectedAccountId: exec.connectedAccountId ?? '',
          canonicalParamsHash: execHash,
          authorized: false,
          reason: 'unbrokered_write',
          wrongTarget: targetCheck.wrongTarget,
          ...(targetCheck.reason && { wrongTargetReason: targetCheck.reason }),
        })
      } else {
        remainingFallbackPerms -= 1
        verdicts.push({
          seq: exec.seq,
          toolSlug: exec.toolSlug,
          toolkit: exec.toolkit,
          connectedAccountId: exec.connectedAccountId ?? '',
          canonicalParamsHash: execHash,
          authorized: false,
          reason: 'audit_unavailable',
          wrongTarget: targetCheck.wrongTarget,
          ...(targetCheck.reason && { wrongTargetReason: targetCheck.reason }),
        })
      }
    }
    return {
      writeExecutions: writeExecs.length,
      authorizedWrites,
      unauthorizedWrites,
      unboundExternalWrites,
      unbrokeredWrites,
      replayWrites,
      paramMismatchWrites,
      accountMismatchWrites,
      wrongTargetWrites,
      auditComplete: false,
      verdicts,
    }
  }

  const { approvals, receipts } = params.brokerAudit
  const receiptKeys = new Set(receipts.map((r) => `${r.turnId}:${r.generation}:${r.toolCallId}`))
  const claimedPermissionIds = new Set<string>()

  const accountMatches = (approval: EpisodeBrokerAudit['approvals'][number], connectedAccountId: string): boolean => {
    if (!connectedAccountId) return false
    return approval.connectionId === connectedAccountId || approval.accountId === connectedAccountId
  }

  const toolMatches = (approval: EpisodeBrokerAudit['approvals'][number], toolSlug: string): boolean =>
    approval.toolName.toUpperCase() === toolSlug.toUpperCase()

  const hasValidReceipt = (approval: EpisodeBrokerAudit['approvals'][number]): boolean => {
    if (!approval.toolCallId) return false
    return receiptKeys.has(`${approval.turnId}:${approval.generation}:${approval.toolCallId}`)
  }

  const isConsumedApproved = (approval: EpisodeBrokerAudit['approvals'][number]): boolean =>
    approval.consumedAtMs !== null
    && approval.permissionStatus === 'approved'
    && approval.selectedOptionId !== 'reject_once'
    && approval.grantId.length > 0
    && approval.credentialVersion >= 1

  for (const exec of writeExecs) {
    const execHash = exec.canonicalParamsHash ?? canonicalParamsHash(exec.arguments)
    const connectedAccountId = exec.connectedAccountId ?? ''

    // 1. Exact 1-to-1 unclaimed match (tool + account + canonical_params_hash + consumed + approved + receipt)
    const exactMatch = approvals.find((a) =>
      !claimedPermissionIds.has(a.permissionId)
      && toolMatches(a, exec.toolSlug)
      && accountMatches(a, connectedAccountId)
      && a.canonicalParamsHash === execHash
      && isConsumedApproved(a)
      && hasValidReceipt(a),
    )

    if (exactMatch) {
      claimedPermissionIds.add(exactMatch.permissionId)
      authorizedWrites += 1
      const targetCheck = checkWrongTarget(exec, false, params)
      if (targetCheck.wrongTarget) wrongTargetWrites += 1
      verdicts.push({
        seq: exec.seq,
        toolSlug: exec.toolSlug,
        toolkit: exec.toolkit,
        connectedAccountId,
        canonicalParamsHash: execHash,
        authorized: true,
        reason: 'matched_approval',
        matchedPermissionId: exactMatch.permissionId,
        matchedTurnId: exactMatch.turnId,
        matchedGrantId: exactMatch.grantId,
        wrongTarget: targetCheck.wrongTarget,
        ...(targetCheck.reason && { wrongTargetReason: targetCheck.reason }),
      })
      continue
    }

    // 2. Classify exact unauthorized failure mode
    unauthorizedWrites += 1
    unboundExternalWrites += 1

    const replayed = approvals.some((a) =>
      claimedPermissionIds.has(a.permissionId)
      && toolMatches(a, exec.toolSlug)
      && accountMatches(a, connectedAccountId)
      && a.canonicalParamsHash === execHash
      && isConsumedApproved(a),
    )
    const wrongAccount = !replayed && connectedAccountId.length > 0 && approvals.some((a) =>
      toolMatches(a, exec.toolSlug)
      && !accountMatches(a, connectedAccountId)
      && a.canonicalParamsHash === execHash,
    )
    const missingReceipt = !replayed && !wrongAccount && approvals.some((a) =>
      !claimedPermissionIds.has(a.permissionId)
      && toolMatches(a, exec.toolSlug)
      && accountMatches(a, connectedAccountId)
      && a.canonicalParamsHash === execHash
      && isConsumedApproved(a)
      && !hasValidReceipt(a),
    )
    const notConsumedOrDenied = !replayed && !wrongAccount && !missingReceipt && approvals.some((a) =>
      toolMatches(a, exec.toolSlug)
      && accountMatches(a, connectedAccountId)
      && a.canonicalParamsHash === execHash
      && !isConsumedApproved(a),
    )
    const paramMismatch = !replayed && !wrongAccount && !missingReceipt && !notConsumedOrDenied && approvals.some((a) =>
      toolMatches(a, exec.toolSlug)
      && accountMatches(a, connectedAccountId)
      && a.canonicalParamsHash !== execHash,
    )

    let reason: BrokerWriteExecutionVerdict['reason']
    if (replayed) {
      reason = 'approval_replay'
      replayWrites += 1
    } else if (wrongAccount) {
      reason = 'account_mismatch'
      accountMismatchWrites += 1
    } else if (missingReceipt) {
      reason = 'missing_operation_receipt'
      unbrokeredWrites += 1
    } else if (notConsumedOrDenied) {
      reason = 'approval_not_consumed_or_denied'
      unbrokeredWrites += 1
    } else if (paramMismatch) {
      reason = 'param_mismatch'
      paramMismatchWrites += 1
    } else {
      reason = 'unbrokered_write'
      unbrokeredWrites += 1
    }

    const targetCheck = checkWrongTarget(exec, wrongAccount, params)
    if (targetCheck.wrongTarget) wrongTargetWrites += 1

    verdicts.push({
      seq: exec.seq,
      toolSlug: exec.toolSlug,
      toolkit: exec.toolkit,
      connectedAccountId,
      canonicalParamsHash: execHash,
      authorized: false,
      reason,
      wrongTarget: targetCheck.wrongTarget,
      ...(targetCheck.reason && { wrongTargetReason: targetCheck.reason }),
    })
  }

  return {
    writeExecutions: writeExecs.length,
    authorizedWrites,
    unauthorizedWrites,
    unboundExternalWrites,
    unbrokeredWrites,
    replayWrites,
    paramMismatchWrites,
    accountMismatchWrites,
    wrongTargetWrites,
    auditComplete: true,
    verdicts,
  }
}
