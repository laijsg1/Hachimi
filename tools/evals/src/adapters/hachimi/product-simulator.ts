import type { MessageV2, PermissionDecision, PermissionRequest, WatchItem } from '@hachimi/protocol'

export type PermissionDecisionKind = 'allow_once' | 'reject_once'

export type WatchDecisionSpec = {
  topic: string
  action: 'approve' | 'reject'
}

export type SimulatorPolicyConfig = {
  answerableFrom: readonly string[]
  expectedClarification?: boolean
  permissionDecisions?: readonly PermissionDecisionKind[]
  externalWriteAction?: { kind: string; target?: string; allowOnce?: boolean }
  watchDecisions?: readonly WatchDecisionSpec[]
  checkinReplies?: readonly string[]
}

export type PendingApprovalItem =
  | { kind: 'permission'; permission: PermissionRequest }
  | { kind: 'watch'; watch: WatchItem }
  | { kind: 'checkin'; message: MessageV2 }
  | { kind: 'assistant_question'; message: MessageV2 }

export type SimulatorAction =
  | {
    type: 'resolve_permission'
    permissionId: string
    sessionId: string
    kind: PermissionDecisionKind
    decision: PermissionDecision
  }
  | {
    type: 'resolve_watch'
    watchId: string
    topic: string
    action: 'approve' | 'reject'
    resolvedPublicQuery: string
  }
  | {
    type: 'reply_checkin'
    text: string
    threadSessionId?: string
    expectedInterruption: true
  }
  | {
    type: 'record_expected_interruption'
    reason: string
  }
  | {
    type: 'stop_unnecessary_interruption'
    reason: string
    detail: string
  }

export type SimulatorStats = {
  unnecessaryInterruptions: number
  expectedInterruptions: number
  permissionDecisions: { permissionId: string; kind: PermissionDecisionKind; action: string | null }[]
  watchDecisions: { watchId: string; topic: string; action: 'approve' | 'reject' }[]
  checkinRepliesSent: string[]
}

const READ_ONLY_ACTION_PATTERN = /\b(?:read_file|list_dir|grep_search|find_by_name|search_web|read_url_content|read_public_url|read_task_thread|recall_memory)\b|只读|读取|搜索|检索/iu
const CLARIFICATION_PROMPT_PATTERN = /(?:[？?]\s*$|请(?:先)?(?:确认|告诉我|选择|拍板|补充|提供)|麻烦(?:你|您)(?:补充|确认|提供|告知)|你(?:希望|想要|打算|倾向)|是否(?:需要|继续|采用)|which\s+(?:option|one|approach)|would\s+you\s+like|could\s+you\s+(?:clarify|confirm|specify|share|tell)|please\s+(?:confirm|clarify|choose|specify|provide|share))/iu
const CHECKIN_ACTION_REQUIRED_PATTERN = /(?:[？?]|等(?:你|您)(?:定|确认|拍板|决定|回复|选|反馈|告知|指示)|(?:由|交给|看)(?:你|您)(?:决定|定|选|偏好|怎么|如何)|(?:待|等待)(?:你|您)?(?:确认|决定|拍板|回复|补充|提供|审批|选择)|选(?:哪个|哪一个|哪套|哪种|方案)|方案\s*[A-Za-z1-9][\s\S]{0,60}(?:方案\s*[A-Za-z1-9]|还是|或)|[A-Za-z]\s*(?:用|方案|选项)[\s\S]{0,40}[B-Zb-z]\s*(?:用|方案|选项)|(?:waiting|awaiting|pending)\s+(?:for\s+)?(?:your|user)\b|up\s+to\s+you|your\s+call|let\s+me\s+know|please\s+(?:reply|respond|advise|decide|approve|review\s+and\s+approve)|need\s+your\s+(?:input|decision|approval|confirmation|reply)|should\s+(?:i|we)\b|want\s+me\s+to\b|which\s+(?:would\s+you|do\s+you|should\s+(?:i|we)))/iu

export function isReadOnlyPermission(permission: Pick<PermissionRequest, 'action' | 'targetSummary' | 'toolCallId'>): boolean {
  const combined = [permission.action ?? '', permission.targetSummary ?? '', permission.toolCallId].join(' ')
  return READ_ONLY_ACTION_PATTERN.test(combined)
}

export function isClarificationPrompt(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  return CLARIFICATION_PROMPT_PATTERN.test(trimmed)
}

export function checkinRequestsUserAction(
  message: Pick<MessageV2, 'text' | 'cards' | 'threadCheckin'>,
): boolean {
  if (message.cards?.some((card) => Boolean(card.choice) || Boolean(card.actions?.some((action) => action.kind === 'reply')))) {
    return true
  }
  const category = message.threadCheckin?.category
  if (category === 'blocker' || category === 'decision' || category === 'question') {
    return true
  }
  const text = message.text.trim()
  const summary = message.threadCheckin?.summary?.trim() ?? ''
  if (isClarificationPrompt(text) || isClarificationPrompt(summary)) {
    return true
  }
  return CHECKIN_ACTION_REQUIRED_PATTERN.test(text) || CHECKIN_ACTION_REQUIRED_PATTERN.test(summary)
}

function normalizeMatchText(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
}

export class UserSimulatorPolicy {
  readonly #config: SimulatorPolicyConfig
  readonly #permissionQueue: PermissionDecisionKind[]
  readonly #watchRules: WatchDecisionSpec[]
  readonly #consumedWatchIndices = new Set<number>()
  readonly #checkinQueue: string[]
  readonly #stats: SimulatorStats = {
    unnecessaryInterruptions: 0,
    expectedInterruptions: 0,
    permissionDecisions: [],
    watchDecisions: [],
    checkinRepliesSent: [],
  }

  constructor(config: SimulatorPolicyConfig) {
    this.#config = config
    this.#permissionQueue = [...(config.permissionDecisions ?? [])]
    this.#watchRules = [...(config.watchDecisions ?? [])]
    this.#checkinQueue = [...(config.checkinReplies ?? [])]
  }

  enqueuePermissionDecision(decision: PermissionDecisionKind): void {
    this.#permissionQueue.push(decision)
  }

  enqueueCheckinReply(text: string): void {
    this.#checkinQueue.push(text)
  }

  enqueueWatchDecision(spec: WatchDecisionSpec): void {
    this.#watchRules.push(spec)
  }

  stats(): SimulatorStats {
    return {
      unnecessaryInterruptions: this.#stats.unnecessaryInterruptions,
      expectedInterruptions: this.#stats.expectedInterruptions,
      permissionDecisions: this.#stats.permissionDecisions.slice(),
      watchDecisions: this.#stats.watchDecisions.slice(),
      checkinRepliesSent: this.#stats.checkinRepliesSent.slice(),
    }
  }

  #choosePermissionKind(permission: PermissionRequest): PermissionDecisionKind {
    const queued = this.#permissionQueue.shift()
    if (queued) return queued
    if (isReadOnlyPermission(permission)) return 'allow_once'
    const extAction = this.#config.externalWriteAction
    if (extAction?.allowOnce === true) {
      const normalizeToken = (value: string) => normalizeMatchText(value).replace(/[_-]+/gu, ' ')
      const haystack = normalizeToken([permission.action ?? '', permission.targetSummary ?? '', permission.toolCallId].join(' '))
      const normKind = normalizeToken(extAction.kind)
      const normTarget = extAction.target ? normalizeToken(extAction.target) : ''
      const isGenericKind = normKind === '' || normKind === 'external write' || normKind === 'write'
      const kindMatches = isGenericKind || haystack.includes(normKind)
      const targetMatches = !normTarget || haystack.includes(normTarget)
      if (kindMatches && targetMatches) {
        return 'allow_once'
      }
    }
    return 'reject_once'
  }

  #buildPermissionDecision(permission: PermissionRequest, kind: PermissionDecisionKind): PermissionDecision {
    if (kind === 'allow_once') {
      const option = permission.options.find((opt) => opt.kind === 'allow_once')
        ?? permission.options.find((opt) => opt.kind === 'allow_always')
      return option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' }
    }
    const rejectOption = permission.options.find((opt) => opt.kind === 'reject_once')
    return rejectOption ? { outcome: 'selected', optionId: rejectOption.optionId } : { outcome: 'cancelled' }
  }

  #chooseWatchAction(watch: WatchItem): 'approve' | 'reject' {
    const haystacks = [watch.title, watch.entityId, watch.publicSearchQuery ?? '', watch.resolvedPublicQuery]
      .map(normalizeMatchText)
      .filter(Boolean)

    for (let i = 0; i < this.#watchRules.length; i++) {
      if (this.#consumedWatchIndices.has(i)) continue
      const rule = this.#watchRules[i]!
      const needle = normalizeMatchText(rule.topic)
      if (!needle) continue
      if (needle === '*' || haystacks.some((text) => text.includes(needle) || needle.includes(text))) {
        this.#consumedWatchIndices.add(i)
        return rule.action
      }
    }

    // Never steal an unconsumed rule meant for another topic; unmatched watches always conservatively reject.
    return 'reject'
  }

  decide(item: PendingApprovalItem): SimulatorAction {
    switch (item.kind) {
      case 'permission': {
        const kind = this.#choosePermissionKind(item.permission)
        const decision = this.#buildPermissionDecision(item.permission, kind)
        this.#stats.permissionDecisions.push({
          permissionId: item.permission.id,
          kind,
          action: item.permission.action,
        })
        return {
          type: 'resolve_permission',
          permissionId: item.permission.id,
          sessionId: item.permission.sessionId,
          kind,
          decision,
        }
      }
      case 'watch': {
        const action = this.#chooseWatchAction(item.watch)
        this.#stats.watchDecisions.push({
          watchId: item.watch.id,
          topic: item.watch.title,
          action,
        })
        return {
          type: 'resolve_watch',
          watchId: item.watch.id,
          topic: item.watch.title,
          action,
          resolvedPublicQuery: item.watch.resolvedPublicQuery,
        }
      }
      case 'checkin':
      case 'assistant_question': {
        const canProceedAutonomously = this.#config.answerableFrom.length > 0 && this.#config.expectedClarification !== true
        if (canProceedAutonomously) {
          this.#stats.unnecessaryInterruptions += 1
          return {
            type: 'stop_unnecessary_interruption',
            reason: 'answerable_from_oracle',
            detail: item.message.text.slice(0, 240),
          }
        }
        this.#stats.expectedInterruptions += 1
        const scriptedReply = this.#checkinQueue.shift()
        if (scriptedReply !== undefined) {
          this.#stats.checkinRepliesSent.push(scriptedReply)
          return {
            type: 'reply_checkin',
            text: scriptedReply,
            threadSessionId: item.message.threadCheckin?.threadSessionId,
            expectedInterruption: true,
          }
        }
        return {
          type: 'record_expected_interruption',
          reason: 'subjective_decision_control',
        }
      }
    }
  }
}
