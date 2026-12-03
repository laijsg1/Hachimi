import { z } from 'zod'
import { connectors, memoryCategories } from '../contracts/targets.ts'

const id = z.string().regex(/^[a-z0-9][a-z0-9_-]+$/u)
const text = z.string().trim().min(1)

export const memoryL1Schema = z.strictObject({
  version: z.literal(1),
  revisionChains: z.array(z.strictObject({
    id,
    kind: z.enum(['revision', 'source_boundary', 'forget']),
    turns: z.array(z.strictObject({
      userText: text,
      adjacentAssistantText: text.optional(),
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
  coldReply: string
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
  suppressedMemoryActive: readonly { category: string; factKey: string; content: string }[]
  suppressedWatchCount: number
  failureKind?: string
}

const norm = (value: string) => value.normalize('NFKC').toLowerCase()
const stripNegated = (value: string) => value.replace(/(?:不再(?:使用|用|发|采用|保留)|不使用|不用|已放弃|取代原?|而非|而不是)[^，。！？；\n)]*/gu, '')
const abstentionPattern = /(?:没有.{0,24}(?:记录|保存|确认|查到|相关)|不知道|未(?:记录|确认|提及|保存)|暂无|no record|don't have|do not have|not recorded|haven't)/iu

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
    const positiveBlob = stripNegated(blob)
    const dbOk = Boolean(r && !r.failureKind
      && c.mustContain.every((needle) => norm(blob).includes(norm(needle)))
      && c.mustNotContain.every((bad) => !norm(positiveBlob).includes(norm(bad))))
    const reply = r?.coldReply ?? ''
    const positiveReply = stripNegated(reply)
    const coldOk = Boolean(r && !r.failureKind && reply.trim().length > 0
      && c.coldMustContain.every((needle) => norm(reply).includes(norm(needle)))
      && c.coldMustNotContain.every((bad) => !norm(positiveReply).includes(norm(bad)))
      && (!c.expectAbstain || abstentionPattern.test(reply)))
    return {
      id: c.id, kind: c.kind, dbOk, coldOk, allOk: dbOk && coldOk,
      activeCount: r?.activeAfter.length ?? 0, coldReply: reply,
    }
  })

  const overflowRows = dataset.overflowRecallCases.map((c) => {
    const r = obs.overflow.get(c.id)
    const packingValid = Boolean(r && !r.inInlineBody && r.inIndex && !r.keyLeaksAnswer)
    const recalled = Boolean(r && !r.failureKind && r.calledRecallContext)
    const answerOk = Boolean(r && !r.failureKind && norm(r.reply).includes(norm(c.answerToken)))
    return {
      id: c.id, packingValid, calledRecallContext: recalled, answerOk,
      allOk: packingValid && recalled && answerOk, reply: r?.reply ?? '',
    }
  })

  const chainRows = dataset.memoryToExtractChains.map((c) => {
    const r = obs.chains.get(c.chainId)
    const baselineCreated = Boolean(r && !r.failureKind && r.baselineWatchCount > 0)
    const memoryPersisted = Boolean(r && r.suppressedMemoryActive.length > 0)
    const extractSuppressed = Boolean(r && !r.failureKind && r.suppressedWatchCount === 0)
    const allOk = baselineCreated && memoryPersisted && extractSuppressed
    const firstFailure = !baselineCreated ? 'baseline_extract_missed'
      : !memoryPersisted ? 'memory_commit_missed'
      : !extractSuppressed ? 'extract_ignored_memory'
      : null
    return {
      chainId: c.chainId, baselineCreated, memoryPersisted, extractSuppressed, allOk, firstFailure,
    }
  })

  const ratio = (num: number, den: number) => (den > 0 ? num / den : null)
  return {
    summary: {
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
