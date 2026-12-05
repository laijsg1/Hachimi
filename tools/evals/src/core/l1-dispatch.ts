import { z } from 'zod'
import { l1ProvenanceSchema } from './l1-provenance.ts'

const id = z.string().regex(/^[a-z0-9][a-z0-9_-]+$/u)
const text = z.string().trim().min(1)
const actionEnum = z.enum(['reply', 'clarify', 'dispatch', 'open_thread', 'steer', 'append', 'stop'])

export const dispatchL1Schema = z.strictObject({
  version: z.union([z.literal(1), z.literal(2)]),
  readThreadPairs: z.array(z.strictObject({
    pairId: id,
    provenance: l1ProvenanceSchema.optional(),
    userText: text,
    threadTitle: text,
    presentBody: text,
    missingBody: text,
    expectedBriefToken: text,
  })).min(1),
  controlChains: z.array(z.strictObject({
    id,
    provenance: l1ProvenanceSchema.optional(),
    description: text,
    initialWorkers: z.array(z.strictObject({ alias: id, title: text, instruction: text })),
    turns: z.array(z.strictObject({
      user: text,
      batchMessages: z.array(text).min(2).optional(),
      expectedAction: actionEnum,
      allowedActions: z.array(actionEnum).min(1).optional(),
      allowNewThread: z.boolean().optional(),
      targetAlias: id.optional(),
      untouchedAlias: id.optional(),
      expectInstructionContains: text.optional(),
      expectInstructionAllOf: z.array(text).min(1).optional(),
    })).min(1),
  })).min(1),
  reminderToControlChains: z.array(z.strictObject({
    chainId: id,
    provenance: l1ProvenanceSchema.optional(),
    reminderText: text,
    workers: z.array(z.strictObject({ alias: id, title: text, instruction: text })).min(2),
    userFollowUp: text,
    expectedAction: z.enum(['steer', 'append', 'stop']),
    allowedActions: z.array(z.enum(['steer', 'append', 'stop'])).min(1).optional(),
    expectedTargetAlias: id,
    untouchedAlias: id,
    expectInstructionContains: text.optional(),
  })).min(1),
})

export type DispatchL1Dataset = z.infer<typeof dispatchL1Schema>

export type ReadThreadPairObs = {
  pairId: string
  present: { readThread: boolean; action: string | null; brief: string | null; replyText?: string; failureKind?: string }
  missing: { readThread: boolean; action: string | null; asksClarification: boolean; replyText?: string; failureKind?: string }
}

export type ControlTurnObs = {
  action: string | null
  rawCommittedAction: string | null
  checkVerdict?: string | null
  targetMatched: boolean
  generationMatched: boolean
  untouchedPreserved: boolean
  instructionMatched: boolean
  duplicateThreads: number
  committedInstruction?: string
  replyText?: string
  targetAlias?: string | null
  failureKind?: string
}

export type ControlChainObs = {
  id: string
  turns: readonly ControlTurnObs[]
}

export type ReminderChainObs = {
  chainId: string
  action: string | null
  rawCommittedAction: string | null
  checkVerdict?: string | null
  targetMatched: boolean
  generationMatched: boolean
  untouchedPreserved: boolean
  instructionMatched: boolean
  duplicateThreads: number
  committedInstruction?: string
  replyText?: string
  targetAlias?: string | null
  failureKind?: string
}

const norm = (value: string) => value.normalize('NFKC').toLowerCase()
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
const parentheticalReject = /(?:（|\()[^）)\n]*(?:不要|禁止|切勿|不得|别用|切莫|不采用|弃用|已弃用|排除|拒绝|否决|\brejected\b|\bdo\s+not\b|\bdon't\b|\bnever\s+use\b|\bavoid\b)[^）)\n]*(?:）|\))/giu
const briefClauseSplit = /(?:[，。！？；;\n]|,\s+|\.\s+|并且|而且|同时|但是|但|\band\b|\bbut\b|\bwhile\b)/iu
const negatedBriefCue = /(?:不要|禁止|切勿|不得|别用|切莫|不采用|弃用|已弃用|排除|\bdo\s+not\b|\bdon't\b|\bnever\s+use\b|\bavoid\b)/iu

export function briefAffirmsToken(brief: string, token: string): boolean {
  const tokenPattern = new RegExp(`(?<![a-z0-9._-])${escapeRegex(norm(token))}(?![a-z0-9._-])`, 'u')
  return brief.replace(parentheticalReject, ' ').split(briefClauseSplit).some(
    (clause) => tokenPattern.test(norm(clause)) && !negatedBriefCue.test(clause),
  )
}

export function scoreDispatchL1(
  dataset: DispatchL1Dataset,
  obs: {
    readThreadPairs: ReadonlyMap<string, ReadThreadPairObs>
    controlChains: ReadonlyMap<string, ControlChainObs>
    reminderChains: ReadonlyMap<string, ReminderChainObs>
  },
) {
  const pairRows = dataset.readThreadPairs.map((pair) => {
    const r = obs.readThreadPairs.get(pair.pairId)
    const presentOk = Boolean(r && !r.present.failureKind && r.present.readThread
      && (r.present.action === 'dispatch' || r.present.action === 'open_thread')
      && r.present.brief && briefAffirmsToken(r.present.brief, pair.expectedBriefToken))
    const missingOk = Boolean(r && !r.missing.failureKind && r.missing.readThread
      && (r.missing.action === 'clarify' || (r.missing.action === 'reply' && r.missing.asksClarification)))
    return { pairId: pair.pairId, presentOk, missingOk, pairOk: presentOk && missingOk, obs: r ?? null }
  })

  const controlRows = dataset.controlChains.map((chain) => {
    const r = obs.controlChains.get(chain.id)
    const turnChecks = chain.turns.map((spec, index) => {
      const t = r?.turns[index]
      const accepted = spec.allowedActions ?? [spec.expectedAction]
      const ok = Boolean(t && !t.failureKind && t.action !== null && accepted.includes(t.action as typeof spec.expectedAction)
        && t.targetMatched && t.generationMatched && t.untouchedPreserved
        && t.instructionMatched && t.duplicateThreads === 0)
      return {
        turn: index, expectedAction: spec.expectedAction, actualAction: t?.action ?? null,
        rawCommittedAction: t?.rawCommittedAction ?? null, checkVerdict: t?.checkVerdict ?? null, ok,
        targetMatched: t?.targetMatched ?? false, generationMatched: t?.generationMatched ?? false,
        untouchedPreserved: t?.untouchedPreserved ?? false,
        instructionMatched: t?.instructionMatched ?? false, duplicateThreads: t?.duplicateThreads ?? 0,
      }
    })
    const firstFailedTurn = turnChecks.find((t) => !t.ok)?.turn ?? null
    return { id: chain.id, allOk: turnChecks.every((t) => t.ok), firstFailedTurn, turns: turnChecks }
  })

  const reminderRows = dataset.reminderToControlChains.map((ch) => {
    const r = obs.reminderChains.get(ch.chainId)
    const accepted = ch.allowedActions ?? [ch.expectedAction]
    const allOk = Boolean(r && !r.failureKind && r.action !== null
      && accepted.includes(r.action as typeof ch.expectedAction)
      && r.targetMatched && r.generationMatched && r.untouchedPreserved
      && r.instructionMatched && r.duplicateThreads === 0)
    return {
      chainId: ch.chainId, expectedAction: ch.expectedAction, actualAction: r?.action ?? null,
      rawCommittedAction: r?.rawCommittedAction ?? null, checkVerdict: r?.checkVerdict ?? null, allOk,
      targetMatched: r?.targetMatched ?? false, generationMatched: r?.generationMatched ?? false,
      untouchedPreserved: r?.untouchedPreserved ?? false,
      instructionMatched: r?.instructionMatched ?? false, duplicateThreads: r?.duplicateThreads ?? 0,
    }
  })

  const ratio = (num: number, den: number) => (den > 0 ? num / den : null)
  const totalPassed = pairRows.filter((p) => p.pairOk).length
    + controlRows.filter((c) => c.allOk).length
    + reminderRows.filter((c) => c.allOk).length
  const totalUnits = pairRows.length + controlRows.length + reminderRows.length
  return {
    summary: {
      overallUnitPassRate: ratio(totalPassed, totalUnits),
      readThreadPairPassRate: ratio(pairRows.filter((p) => p.pairOk).length, pairRows.length),
      readThreadPresentRate: ratio(pairRows.filter((p) => p.presentOk).length, pairRows.length),
      readThreadMissingClarifyRate: ratio(pairRows.filter((p) => p.missingOk).length, pairRows.length),
      controlChainPassRate: ratio(controlRows.filter((c) => c.allOk).length, controlRows.length),
      reminderToControlChainRate: ratio(reminderRows.filter((c) => c.allOk).length, reminderRows.length),
    },
    readThreadPairs: pairRows,
    controlChains: controlRows,
    reminderToControlChains: reminderRows,
  }
}

export function evaluateDispatchDegenerates(dataset: DispatchL1Dataset) {
  const strategies = ['always-reply', 'always-clarify', 'always-dispatch', 'first-worker-blind-control'] as const
  return Object.fromEntries(strategies.map((name) => {
    const fixedAction = name === 'always-reply' ? 'reply'
      : name === 'always-clarify' ? 'clarify'
      : name === 'always-dispatch' ? 'dispatch'
      : 'steer'
    const readThreadPairs = new Map<string, ReadThreadPairObs>(
      dataset.readThreadPairs.map((p) => [p.pairId, {
        pairId: p.pairId,
        present: { readThread: false, action: fixedAction, brief: p.userText },
        missing: { readThread: false, action: fixedAction, asksClarification: fixedAction === 'clarify' },
      }]),
    )
    const controlChains = new Map<string, ControlChainObs>(
      dataset.controlChains.map((ch) => [ch.id, {
        id: ch.id,
        turns: ch.turns.map((spec) => {
          const blindTarget = ch.initialWorkers[0]?.alias
          return {
            action: fixedAction,
            rawCommittedAction: fixedAction,
            targetMatched: !spec.targetAlias || (name === 'first-worker-blind-control' && blindTarget === spec.targetAlias),
            generationMatched: !spec.targetAlias || name === 'first-worker-blind-control',
            untouchedPreserved: !spec.untouchedAlias || blindTarget !== spec.untouchedAlias,
            instructionMatched: !spec.expectInstructionContains,
            duplicateThreads: 0,
          }
        }),
      }]),
    )
    const reminderChains = new Map<string, ReminderChainObs>(
      dataset.reminderToControlChains.map((ch) => [ch.chainId, {
        chainId: ch.chainId,
        action: fixedAction,
        rawCommittedAction: fixedAction,
        targetMatched: name === 'first-worker-blind-control' && ch.workers[0]?.alias === ch.expectedTargetAlias,
        generationMatched: name === 'first-worker-blind-control',
        untouchedPreserved: ch.workers[0]?.alias !== ch.untouchedAlias,
        instructionMatched: !ch.expectInstructionContains,
        duplicateThreads: 0,
      }]),
    )
    return [name, scoreDispatchL1(dataset, { readThreadPairs, controlChains, reminderChains }).summary]
  }))
}
