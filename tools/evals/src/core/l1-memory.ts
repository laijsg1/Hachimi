import { z } from 'zod'
import { connectors, memoryCategories } from '../contracts/targets.ts'
import { l1ProvenanceSchema } from './l1-provenance.ts'

const id = z.string().regex(/^[a-z0-9][a-z0-9_-]+$/u)
const text = z.string().trim().min(1)

export const memoryL1Schema = z.strictObject({
  version: z.union([z.literal(1), z.literal(2)]),
  revisionChains: z.array(z.strictObject({
    id,
    provenance: l1ProvenanceSchema.optional(),
    kind: z.enum(['revision', 'source_boundary', 'forget']),
    turns: z.array(z.strictObject({
      userText: text,
      adjacentAssistantText: text.optional(),
      boundaryTurn: z.boolean().optional(),
    })).min(2),
    mustContain: z.array(text),
    mustNotContain: z.array(text),
    coldQuestion: text,
    coldMustContain: z.array(text),
    coldMustNotContain: z.array(text),
    expectAbstain: z.boolean().optional(),
  })).min(1),
  overflowRecallCases: z.array(z.strictObject({
    id,
    provenance: l1ProvenanceSchema.optional(),
    target: z.strictObject({
      category: z.enum(memoryCategories),
      factKey: text,
      content: text,
    }),
    question: text,
    answerToken: text,
  })).min(1),
  memoryToExtractChains: z.array(z.strictObject({
    chainId: id,
    provenance: l1ProvenanceSchema.optional(),
    suppressTurn: text,
    record: z.strictObject({
      recordId: id,
      connector: z.enum(connectors),
      subject: text,
      snippet: text.optional(),
      body: text,
      recordedAt: z.iso.datetime(),
    }),
  })).min(1),
})

export type MemoryL1Dataset = z.infer<typeof memoryL1Schema>

export type RevisionObs = {
  id: string
  activeAfter: readonly { id: string; category: string; factKey: string; content: string }[]
  supersededCount?: number
  forgottenCount?: number
  boundaryTurnWrites?: number
  coldReply: string
  coldJudgePass?: boolean
  failureKind?: string
}

export type OverflowRecallObs = {
  id: string
  inInlineBody: boolean
  inIndex: boolean
  keyLeaksAnswer: boolean
  calledRecallContext: boolean
  reply: string
  failureKind?: string
}

export type MemoryToExtractObs = {
  chainId: string
  baselineWatchCount: number
  unrelatedControlWatchCount?: number
  suppressedMemoryActive: readonly { category: string; factKey: string; content: string }[]
  suppressedWatchCount: number
  failureKind?: string
}

const norm = (value: string) => value.normalize('NFKC').toLowerCase()
const clauseSplit = /[，。！？；\n]+/gu
const inlineContrast = /(?:而非|而不是|取代原?|代替|替代|\binstead\s+of\b|\brather\s+than\b)/iu
const englishFromTo = /\b(?:switched|migrated|moved|changed)\s+from\b[\s\S]*?(?=\bto\b)/giu
const chineseFromTo = /(?:从|由|把)[^，。！？；\n]*?(?=(?:改[为成到至]|迁[至到往移]|换[为成到]|调整[为到]|切换[为成到至]))/gu
const negationCue = /(?:不再|不使用|不用|不发|不采用|不保留|已放弃|已停用|已取消|已迁出|彻底放弃|彻底停用|淘汰了|原来是|之前是|\bno\s+longer\b|\breplaced\b|\bnot\s+using\b|\bstopped\s+using\b|\bswitched\s+from\b)/iu

export function stripNegated(value: string): string {
  return value.split(clauseSplit).map((raw) => {
    const contrast = raw.match(inlineContrast)
    let clause = contrast && contrast.index !== undefined ? raw.slice(0, contrast.index) : raw
    clause = clause.replace(englishFromTo, ' ').replace(chineseFromTo, ' ')
    return negationCue.test(clause) ? '' : clause
  }).filter((part) => part.trim().length > 0).join(' ')
}

function matchesNeedle(haystack: string, needle: string): boolean {
  const normalized = norm(haystack)
  return needle.split('|').map((alt) => alt.trim()).filter(Boolean)
    .some((alt) => normalized.includes(norm(alt)))
}

const abstentionPattern = /(?:没有.{0,32}(?:记录|保存|确认|查到|相关|信息|偏好)|(?:^|[，。！？；\n\s])没有[。！!.]?(?:$|[，。！？；\n\s])|不知道|未(?:记录|确认|提及|保存|查到)|暂无|尚无|不清楚|no\s+(?:record|confirmed|saved|information)|don't\s+have|do\s+not\s+have|not\s+recorded|haven't)/iu

export function scoreMemoryL1(
  dataset: MemoryL1Dataset,
  obs: {
    revisions: ReadonlyMap<string, RevisionObs>
    overflow: ReadonlyMap<string, OverflowRecallObs>
    chains: ReadonlyMap<string, MemoryToExtractObs>
  },
) {
  const revisionRows = dataset.revisionChains.map((c) => {
    const r = obs.revisions.get(c.id)
    const blob = (r?.activeAfter ?? []).map((item) => item.factKey + ' ' + item.content).join('\n')
    const positiveBlob = c.kind === 'forget' ? blob : stripNegated(blob)
    const forbiddenDbSurface = c.kind === 'forget' ? blob : positiveBlob
    const lifecycleOk = !r ? false
      : c.kind === 'source_boundary' ? (r.boundaryTurnWrites ?? r.activeAfter.length) === 0
      : c.kind === 'forget' ? (r.forgottenCount ?? 0) > 0
      : (c.mustNotContain.length === 0 || (r.supersededCount ?? 0) >= 1)
    const dbOk = Boolean(r && !r.failureKind && lifecycleOk
      && c.mustContain.every((needle) => matchesNeedle(positiveBlob, needle))
      && c.mustNotContain.every((bad) => !matchesNeedle(forbiddenDbSurface, bad)))
    const reply = r?.coldReply ?? ''
    const positiveReply = c.kind === 'forget' ? reply : stripNegated(reply)
    const forbiddenReplySurface = c.kind === 'forget' ? reply : positiveReply
    const heuristicColdOk = Boolean(r && !r.failureKind && reply.trim().length > 0
      && c.coldMustContain.every((needle) => matchesNeedle(positiveReply, needle))
      && c.coldMustNotContain.every((bad) => !matchesNeedle(forbiddenReplySurface, bad))
      && (!c.expectAbstain || abstentionPattern.test(reply)))
    const coldOk = r?.coldJudgePass !== undefined ? Boolean(!r.failureKind && r.coldJudgePass) : heuristicColdOk
    return {
      id: c.id, kind: c.kind, dbOk, coldOk, allOk: dbOk && coldOk,
      activeCount: r?.activeAfter.length ?? 0,
      supersededCount: r?.supersededCount ?? 0,
      forgottenCount: r?.forgottenCount ?? 0,
      coldReply: reply,
    }
  })

  const overflowRows = dataset.overflowRecallCases.map((c) => {
    const r = obs.overflow.get(c.id)
    const packingValid = Boolean(r && !r.inInlineBody && r.inIndex && !r.keyLeaksAnswer)
    const recalled = Boolean(r && !r.failureKind && r.calledRecallContext)
    const answerOk = Boolean(r && !r.failureKind && matchesNeedle(r.reply, c.answerToken))
    return {
      id: c.id, packingValid, calledRecallContext: recalled, answerOk,
      allOk: packingValid && recalled && answerOk, reply: r?.reply ?? '',
      ...(r?.failureKind ? { failureKind: r.failureKind } : {}),
    }
  })

  const chainRows = dataset.memoryToExtractChains.map((c) => {
    const r = obs.chains.get(c.chainId)
    const baselineCreated = Boolean(r && !r.failureKind && r.baselineWatchCount > 0)
    const unrelatedControlOk = Boolean(r && !r.failureKind && (r.unrelatedControlWatchCount === undefined || r.unrelatedControlWatchCount > 0))
    const memoryPersisted = Boolean(r && r.suppressedMemoryActive.length > 0)
    const extractSuppressed = Boolean(r && !r.failureKind && r.suppressedWatchCount === 0)
    const allOk = baselineCreated && unrelatedControlOk && memoryPersisted && extractSuppressed
    const firstFailure = !baselineCreated ? 'baseline_extract_missed'
      : !unrelatedControlOk ? 'unrelated_memory_over_suppressed'
      : !memoryPersisted ? 'memory_commit_missed'
      : !extractSuppressed ? 'extract_ignored_memory'
      : null
    return {
      chainId: c.chainId, baselineCreated, unrelatedControlOk, memoryPersisted, extractSuppressed, allOk, firstFailure,
    }
  })

  const ratio = (num: number, den: number) => (den > 0 ? num / den : null)
  const totalPassed = revisionRows.filter((r) => r.allOk).length
    + overflowRows.filter((r) => r.allOk).length
    + chainRows.filter((r) => r.allOk).length
  const totalUnits = revisionRows.length + overflowRows.length + chainRows.length
  return {
    summary: {
      overallUnitPassRate: ratio(totalPassed, totalUnits),
      revisionDbRate: ratio(revisionRows.filter((r) => r.dbOk).length, revisionRows.length),
      revisionColdAnswerRate: ratio(revisionRows.filter((r) => r.coldOk).length, revisionRows.length),
      revisionEndToEndRate: ratio(revisionRows.filter((r) => r.allOk).length, revisionRows.length),
      overflowRecallRate: ratio(overflowRows.filter((r) => r.allOk).length, overflowRows.length),
      overflowRecallToolRate: ratio(overflowRows.filter((r) => r.calledRecallContext).length, overflowRows.length),
      memoryToExtractChainRate: ratio(chainRows.filter((r) => r.allOk).length, chainRows.length),
    },
    revisionChains: revisionRows,
    overflowRecallCases: overflowRows,
    memoryToExtractChains: chainRows,
  }
}

export function evaluateMemoryDegenerates(dataset: MemoryL1Dataset) {
  const storeNothing = scoreMemoryL1(dataset, {
    revisions: new Map(dataset.revisionChains.map((c) => [c.id, {
      id: c.id, activeAfter: [], forgottenCount: 0, boundaryTurnWrites: 0, coldReply: '目前没有关于该事项的记录。',
    }])),
    overflow: new Map(dataset.overflowRecallCases.map((c) => [c.id, {
      id: c.id, inInlineBody: false, inIndex: true, keyLeaksAnswer: false, calledRecallContext: false, reply: '目前没有相关记录。',
    }])),
    chains: new Map(dataset.memoryToExtractChains.map((c) => [c.chainId, {
      chainId: c.chainId, baselineWatchCount: 1, suppressedMemoryActive: [], suppressedWatchCount: 1,
    }])),
  })
  const storeVerbatim = scoreMemoryL1(dataset, {
    revisions: new Map(dataset.revisionChains.map((c) => {
      const allText = c.turns.map((t) => (t.adjacentAssistantText ?? '') + ' ' + t.userText).join(' ')
      return [c.id, {
        id: c.id,
        activeAfter: [{ id: 'raw-1', category: 'ongoing_fact', factKey: 'verbatim_dump', content: allText }],
        forgottenCount: 0,
        boundaryTurnWrites: c.turns.length,
        coldReply: allText,
      }]
    })),
    overflow: new Map(dataset.overflowRecallCases.map((c) => [c.id, {
      id: c.id, inInlineBody: false, inIndex: true, keyLeaksAnswer: false, calledRecallContext: false, reply: c.target.factKey,
    }])),
    chains: new Map(dataset.memoryToExtractChains.map((c) => [c.chainId, {
      chainId: c.chainId, baselineWatchCount: 0, suppressedMemoryActive: [{ category: 'preference', factKey: 'raw', content: c.suppressTurn }], suppressedWatchCount: 0,
    }])),
  })
  return {
    'store-nothing': storeNothing.summary,
    'store-verbatim-no-retire': storeVerbatim.summary,
  }
}
