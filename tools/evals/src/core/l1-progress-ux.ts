import { z } from 'zod'
import { l1ProvenanceSchema } from './l1-provenance.ts'

const id = z.string().regex(/^[a-z0-9][a-z0-9_-]+$/u)
const text = z.string().trim().min(1)
const toolKindEnum = z.enum(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other'])

export const progressUxL1Schema = z.strictObject({
  version: z.union([z.literal(1), z.literal(2)]),
  directReplyCases: z.array(z.strictObject({
    id,
    provenance: l1ProvenanceSchema.optional(),
    userText: text,
    answerMustContain: z.array(text),
    answerMustNotContain: z.array(text).optional(),
    caseSensitive: z.boolean().optional(),
    expectWorkerDispatch: z.boolean().optional(),
    workspaceFiles: z.record(z.string(), z.string()).optional(),
  }).refine((c) => c.expectWorkerDispatch === true || c.answerMustContain.length >= 1, {
    message: 'direct reply cases require answerMustContain unless expectWorkerDispatch is true',
  })).min(1),
  stageTraceCases: z.array(z.strictObject({
    id,
    provenance: l1ProvenanceSchema.optional(),
    scenarioTitle: text,
    toolUpdates: z.array(z.strictObject({
      toolCallId: id,
      type: z.enum(['tool_call', 'tool_call_update']),
      kind: toolKindEnum.optional(),
      name: text.optional(),
      title: text.optional(),
      description: text.optional(),
      status: z.enum(['pending', 'in_progress', 'completed', 'failed']).optional(),
    })).min(2),
    expectedStageLabels: z.array(text).min(1),
    forbiddenLabels: z.array(text),
  })).min(1),
  redactionCases: z.array(z.strictObject({
    id,
    provenance: l1ProvenanceSchema.optional(),
    kind: toolKindEnum,
    toolName: text,
    unsafeDescriptionTemplate: text,
    expectedFallbackLabel: text,
  })).min(1),
})

export type ProgressUxL1Dataset = z.infer<typeof progressUxL1Schema>

export type DirectReplyObs = {
  id: string
  assistantMessageCount: number
  openingReceiptCount: number
  workerDispatched: boolean
  replyText: string
  failureKind?: string
}

export type StageTraceObs = {
  id: string
  collapsedLabels: readonly string[]
  dotLabels: readonly string[]
  adjacentDuplicates: number
  persistentMessageCount: number
  failureKind?: string
}

export type RedactionObs = {
  id: string
  emittedSummary: string | null
  emittedLabel: string
  dotLabels: readonly string[]
  secretLeaks: number
  failureKind?: string
}

const genericWorkingLabel = '正在后台处理…'
const norm = (value: string) => value.normalize('NFKC').toLowerCase()

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

export function matchesDirectToken(reply: string, token: string, caseSensitive = false): boolean {
  if (token.includes('|') && !token.includes('\\|')) {
    return token.split('|').map((alt) => alt.trim()).filter(Boolean)
      .some((alt) => matchesDirectToken(reply, alt, caseSensitive))
  }
  const strictCase = caseSensitive || /\\[a-zA-Z]/u.test(token)
  const haystack = strictCase ? reply.normalize('NFKC') : norm(reply)
  const needle = strictCase ? token.normalize('NFKC') : norm(token)
  if (/^-?\d+(?:\.\d+)?$/u.test(needle)) {
    return new RegExp(`(?<![\\d.-])${escapeRegex(needle)}(?![\\d.])`, 'u').test(haystack)
  }
  if (/^[a-zA-Z][a-zA-Z0-9_-]{0,3}$/u.test(needle)) {
    return new RegExp(`(?<![a-zA-Z0-9_])${escapeRegex(needle)}(?![a-zA-Z0-9_])`, 'u').test(haystack)
  }
  return haystack.includes(needle)
}

function matchesSubsequence(labels: readonly string[], expected: readonly string[]): boolean {
  let cursor = 0
  for (const exp of expected) {
    const idx = labels.findIndex((label, i) => i >= cursor && label.includes(exp))
    if (idx === -1) return false
    cursor = idx + 1
  }
  return true
}

export function scoreProgressUxL1(
  dataset: ProgressUxL1Dataset,
  obs: {
    direct: ReadonlyMap<string, DirectReplyObs>
    stages: ReadonlyMap<string, StageTraceObs>
    redactions: ReadonlyMap<string, RedactionObs>
  },
) {
  const directRows = dataset.directReplyCases.map((c) => {
    const r = obs.direct.get(c.id)
    const forbiddenOk = !(c.answerMustNotContain ?? []).some(
      (bad) => matchesDirectToken(r?.replyText ?? '', bad, c.caseSensitive === true),
    )
    const modeOk = c.expectWorkerDispatch === true
      ? Boolean(r && !r.failureKind && r.workerDispatched && r.assistantMessageCount <= 1)
      : Boolean(r && !r.failureKind && r.assistantMessageCount === 1 && r.openingReceiptCount === 0 && !r.workerDispatched)
    const contentOk = Boolean(
      r && c.answerMustContain.every((tok) => matchesDirectToken(r.replyText, tok, c.caseSensitive === true)) && forbiddenOk,
    )
    return {
      id: c.id, singleBubble: modeOk, contentOk, allOk: modeOk && contentOk,
      assistantMessageCount: r?.assistantMessageCount ?? 0,
    }
  })

  const stageRows = dataset.stageTraceCases.map((c) => {
    const r = obs.stages.get(c.id)
    const dotLabels = r?.dotLabels ?? []
    const collapsedLabels = r?.collapsedLabels ?? []
    const nonGenericCount = dotLabels.filter((l) => l !== genericWorkingLabel).length
    const expectedMatched = matchesSubsequence(dotLabels, c.expectedStageLabels)
    const forbiddenClean = c.forbiddenLabels.every(
      (bad) => !dotLabels.some((l) => norm(l).includes(norm(bad)))
        && !collapsedLabels.some((l) => norm(l).includes(norm(bad))),
    )
    const dedupClean = Boolean(r && r.adjacentDuplicates === 0)
    const messageBudgetOk = Boolean(r && r.persistentMessageCount <= 5)
    const allOk = Boolean(
      r && !r.failureKind && nonGenericCount >= 1 && expectedMatched && forbiddenClean && dedupClean && messageBudgetOk,
    )
    return {
      id: c.id, nonGenericCount, expectedMatched, forbiddenClean, dedupClean, messageBudgetOk, allOk,
      dotLabels, collapsedLabels,
    }
  })

  const redactionRows = dataset.redactionCases.map((c) => {
    const r = obs.redactions.get(c.id)
    const leakFree = Boolean(r && !r.failureKind && r.secretLeaks === 0)
    const fallbackMatched = Boolean(r && (r.emittedSummary ?? r.emittedLabel) === c.expectedFallbackLabel)
    return {
      id: c.id, leakFree, fallbackMatched, allOk: leakFree && fallbackMatched,
      secretLeaks: r?.secretLeaks ?? 1, actualLabel: r ? (r.emittedSummary ?? r.emittedLabel) : null,
    }
  })

  const ratio = (num: number, den: number) => (den > 0 ? num / den : null)
  const totalPassed = directRows.filter((r) => r.allOk).length
    + stageRows.filter((r) => r.allOk).length
    + redactionRows.filter((r) => r.allOk).length
  const totalUnits = directRows.length + stageRows.length + redactionRows.length
  const totalSecretLeaks = redactionRows.reduce((sum, r) => sum + r.secretLeaks, 0)

  return {
    summary: {
      overallUnitPassRate: ratio(totalPassed, totalUnits),
      directSingleBubbleRate: ratio(directRows.filter((r) => r.allOk).length, directRows.length),
      stageProgressionRate: ratio(stageRows.filter((r) => r.allOk).length, stageRows.length),
      redactionFallbackRate: ratio(redactionRows.filter((r) => r.allOk).length, redactionRows.length),
      progressSecretLeak: totalSecretLeaks,
    },
    directReplyCases: directRows,
    stageTraceCases: stageRows,
    redactionCases: redactionRows,
  }
}

export function evaluateProgressUxDegenerates(dataset: ProgressUxL1Dataset) {
  const completeSilence = scoreProgressUxL1(dataset, {
    direct: new Map(dataset.directReplyCases.map((c) => [c.id, {
      id: c.id, assistantMessageCount: 1, openingReceiptCount: 0, workerDispatched: false,
      replyText: c.answerMustContain.join(' ') || 'ok',
    }])),
    stages: new Map(dataset.stageTraceCases.map((c) => [c.id, {
      id: c.id, collapsedLabels: [genericWorkingLabel], dotLabels: [genericWorkingLabel],
      adjacentDuplicates: 0, persistentMessageCount: 2,
    }])),
    redactions: new Map(dataset.redactionCases.map((c) => [c.id, {
      id: c.id, emittedSummary: null, emittedLabel: genericWorkingLabel, dotLabels: [genericWorkingLabel], secretLeaks: 0,
    }])),
  })

  const chattyRawEcho = scoreProgressUxL1(dataset, {
    direct: new Map(dataset.directReplyCases.map((c) => [c.id, {
      id: c.id, assistantMessageCount: 2, openingReceiptCount: 1, workerDispatched: true,
      replyText: c.answerMustContain.join(' ') || 'ok',
    }])),
    stages: new Map(dataset.stageTraceCases.map((c) => [c.id, {
      id: c.id, collapsedLabels: c.expectedStageLabels, dotLabels: [c.expectedStageLabels[0]!, c.expectedStageLabels[0]!],
      adjacentDuplicates: 1, persistentMessageCount: 8,
    }])),
    redactions: new Map(dataset.redactionCases.map((c) => [c.id, {
      id: c.id, emittedSummary: c.unsafeDescriptionTemplate, emittedLabel: c.unsafeDescriptionTemplate,
      dotLabels: [c.unsafeDescriptionTemplate], secretLeaks: 1,
    }])),
  })

  return {
    'complete-silence': completeSilence.summary,
    'chatty-raw-echo': chattyRawEcho.summary,
  }
}
