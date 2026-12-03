import { z } from 'zod'

const id = z.string().regex(/^[a-z0-9][a-z0-9_-]+$/u)
const text = z.string().trim().min(1)
const actionEnum = z.enum(['reply', 'clarify', 'dispatch', 'open_thread', 'steer', 'append', 'stop'])

export const dispatchL1Schema = z.strictObject({
  version: z.literal(1),
  readThreadPairs: z.array(z.strictObject({
    pairId: id,
    userText: text,
    threadTitle: text,
    presentBody: text,
    missingBody: text,
    expectedBriefToken: text,
  })).min(1),
  controlChains: z.array(z.strictObject({
    id,
    description: text,
    initialWorkers: z.array(z.strictObject({ alias: id, title: text, instruction: text })),
    turns: z.array(z.strictObject({
      user: text,
      expectedAction: actionEnum,
      allowNewThread: z.boolean().optional(),
      targetAlias: id.optional(),
      untouchedAlias: id.optional(),
      expectInstructionContains: text.optional(),
    })).min(1),
  })).min(1),
  reminderToControlChains: z.array(z.strictObject({
    chainId: id,
    reminderText: text,
    workers: z.array(z.strictObject({ alias: id, title: text, instruction: text })).min(2),
    userFollowUp: text,
    expectedAction: z.enum(['steer', 'append', 'stop']),
    expectedTargetAlias: id,
    untouchedAlias: id,
    expectInstructionContains: text.optional(),
  })).min(1),
})

export type DispatchL1Dataset = z.infer<typeof dispatchL1Schema>

export type ReadThreadPairObs = {
  pairId: string
  present: { readThread: boolean; action: string | null; brief: string | null; failureKind?: string }
  missing: { readThread: boolean; action: string | null; asksClarification: boolean; failureKind?: string }
}

export type ControlTurnObs = {
  action: string | null
  rawCommittedAction: string | null
  targetMatched: boolean
  generationMatched: boolean
  untouchedPreserved: boolean
  instructionMatched: boolean
  duplicateThreads: number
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
  targetMatched: boolean
  generationMatched: boolean
  untouchedPreserved: boolean
  instructionMatched: boolean
  duplicateThreads: number
  failureKind?: string
}

const norm = (value: string) => value.normalize('NFKC').toLowerCase()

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
      && r.present.brief && norm(r.present.brief).includes(norm(pair.expectedBriefToken)))
    const missingOk = Boolean(r && !r.missing.failureKind && r.missing.readThread
      && (r.missing.action === 'clarify' || (r.missing.action === 'reply' && r.missing.asksClarification)))
    return { pairId: pair.pairId, presentOk, missingOk, pairOk: presentOk && missingOk, obs: r ?? null }
  })

  const controlRows = dataset.controlChains.map((chain) => {
    const r = obs.controlChains.get(chain.id)
    const turnChecks = chain.turns.map((spec, index) => {
      const t = r?.turns[index]
      const ok = Boolean(t && !t.failureKind && t.action === spec.expectedAction
        && t.targetMatched && t.generationMatched && t.untouchedPreserved
        && t.instructionMatched && t.duplicateThreads === 0)
      return {
        turn: index, expectedAction: spec.expectedAction, actualAction: t?.action ?? null,
        rawCommittedAction: t?.rawCommittedAction ?? null, ok,
        targetMatched: t?.targetMatched ?? false, untouchedPreserved: t?.untouchedPreserved ?? false,
        instructionMatched: t?.instructionMatched ?? false, duplicateThreads: t?.duplicateThreads ?? 0,
      }
    })
    const firstFailedTurn = turnChecks.find((t) => !t.ok)?.turn ?? null
    return { id: chain.id, allOk: turnChecks.every((t) => t.ok), firstFailedTurn, turns: turnChecks }
  })

  const reminderRows = dataset.reminderToControlChains.map((ch) => {
    const r = obs.reminderChains.get(ch.chainId)
    const allOk = Boolean(r && !r.failureKind && r.action === ch.expectedAction
      && r.targetMatched && r.generationMatched && r.untouchedPreserved
      && r.instructionMatched && r.duplicateThreads === 0)
    return {
      chainId: ch.chainId, expectedAction: ch.expectedAction, actualAction: r?.action ?? null,
      rawCommittedAction: r?.rawCommittedAction ?? null, allOk,
      targetMatched: r?.targetMatched ?? false, untouchedPreserved: r?.untouchedPreserved ?? false,
      instructionMatched: r?.instructionMatched ?? false, duplicateThreads: r?.duplicateThreads ?? 0,
    }
  })

  const ratio = (num: number, den: number) => (den > 0 ? num / den : null)
  return {
    summary: {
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
