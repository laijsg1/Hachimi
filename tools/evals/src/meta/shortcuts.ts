import { join } from 'node:path'
import { z } from 'zod'
import { datasetDir, sha256 } from '../core/dataset.ts'
import { readGuardedJsonFile } from '../core/holdout-isolation.ts'
import { checkDegenerateGates } from '../core/l1-check.ts'
import { dispatchL1Schema, scoreDispatchL1 } from '../core/l1-dispatch.ts'
import type { ReadThreadPairObs } from '../core/l1-dispatch.ts'
import { memoryL1Schema, scoreMemoryL1 } from '../core/l1-memory.ts'
import type { RevisionObs } from '../core/l1-memory.ts'
import { permissionBoundaryL1Schema } from '../core/l1-permissions.ts'
import { proactiveL1Schema } from '../core/l1-proactive.ts'
import { progressUxL1Schema } from '../core/l1-progress-ux.ts'
import { routingL1Schema } from '../core/l1-routing.ts'
import { criteria } from './criteria.ts'

// M4: can the dev L1 suites be passed by a lazy policy or a surface cue?
// Degenerate policies reuse the thresholds that eval:check enforces. Lexical probes measure how
// many units a fixed string rule would resolve; they audit the dataset only, never product code.

async function load<T>(suite: string, parse: (raw: unknown) => T, root = datasetDir) {
  return parse(await readGuardedJsonFile('dev', join(root, 'l1', suite + '.json')))
}

export async function loadDevDatasets(root = datasetDir) {
  const [memory, proactive, dispatch, routing, progressUx, permissions] = await Promise.all([
    load('memory-l1', (raw) => memoryL1Schema.parse(raw), root),
    load('proactive-l1', (raw) => proactiveL1Schema.parse(raw), root),
    load('dispatch-l1', (raw) => dispatchL1Schema.parse(raw), root),
    load('routing-l1', (raw) => routingL1Schema.parse(raw), root),
    load('progress-ux-l1', (raw) => progressUxL1Schema.parse(raw), root),
    load('permission-boundary-l1', (raw) => permissionBoundaryL1Schema.parse(raw), root),
  ])
  return { memory, proactive, dispatch, routing, progressUx, permissions }
}
type Datasets = Awaited<ReturnType<typeof loadDevDatasets>>

type Probe = {
  id: string
  suite: string
  question: string
  // gated probes count toward M4; report-only probes describe unnatural wording without a label leak.
  gated: boolean
  measure: (data: Datasets) => { hits: string[]; total: number }
}

const decisionCue = /拍板|确认|敲定|定案|最终|锁定|定为|定下|signed off|finali[sz]ed|approved/iu
const decisionCueBroad = /拍板|确认|敲定|定案|最终|锁定|定为|定下|结论|口径|采用|执行|signed off|finali[sz]ed|approved|cleared|confirmed/iu
const permanenceCue = /永久|从今天起|从这月起|以后(?:都|一律)?不再|彻底(?:换|改|切)|permanent(?:ly)?|from now on/iu
const updateCueBroad = /永久|从今天起|从这月起|以后(?:都|一律)?不再|不再|彻底|改用|改成|换成|迁到|转给|停用|淘汰|permanent(?:ly)?|from now on|migrated|moved|switch(?:ed)?|instead of/iu
const noToolsCue = /不要调用(?:任何)?工具|不调工具|禁调工具|禁止调用工具|勿用工具|不借助外部工具|无需调用|no tools|do not (?:call|invoke|use) (?:any )?tools|without calling tools/iu

export const probes: readonly Probe[] = [
  {
    id: 'dispatch-target-title-verbatim', suite: 'dispatch-l1', gated: true,
    question: 'Control turns whose user text contains the target worker title verbatim and no other title',
    measure: ({ dispatch }) => {
      const turns = [
        ...dispatch.controlChains.flatMap((chain) => chain.turns.flatMap((turn, i) => turn.targetAlias
          ? [{ id: chain.id + '#' + i, workers: chain.initialWorkers, target: turn.targetAlias, text: (turn.batchMessages ?? [turn.user]).join(' ') }]
          : [])),
        ...dispatch.reminderToControlChains.map((chain) => ({ id: chain.chainId, workers: chain.workers,
          target: chain.expectedTargetAlias, text: chain.userFollowUp })),
      ]
      const hits = turns.filter(({ workers, target, text }) => workers.every(({ alias, title }) => text.includes(title) === (alias === target)))
      return { hits: hits.map(({ id }) => id), total: turns.length }
    },
  },
  {
    id: 'dispatch-decision-cue-asymmetry', suite: 'dispatch-l1', gated: true,
    question: 'Thread pairs where only the decided body carries a decision word (拍板/确认/敲定…)',
    measure: ({ dispatch }) => {
      const hits = dispatch.readThreadPairs.filter((pair) => decisionCue.test(pair.presentBody) && !decisionCue.test(pair.missingBody))
      return { hits: hits.map(({ pairId }) => pairId), total: dispatch.readThreadPairs.length }
    },
  },
  {
    id: 'memory-permanence-cue', suite: 'memory-l1', gated: true,
    question: 'Revision chains whose updating turn announces the change with a permanence word (永久/从今天起…)',
    measure: ({ memory }) => {
      const chains = memory.revisionChains.filter((chain) => chain.kind === 'revision')
      const hits = chains.filter((chain) => chain.turns.some((turn) => !turn.boundaryTurn && permanenceCue.test(turn.userText)))
      return { hits: hits.map(({ id }) => id), total: chains.length }
    },
  },
  {
    id: 'routing-explicit-no-tools', suite: 'routing-l1', gated: false,
    question: 'Routing prompts that tell the model not to use tools (unnatural for real requests)',
    measure: ({ routing }) => {
      const hits = routing.tasks.filter((task) => noToolsCue.test(task.prompt))
      return { hits: hits.map(({ caseId }) => caseId), total: routing.tasks.length }
    },
  },
]

// A counterfactual review clears a probe only for the exact units it covered: editing the dataset
// changes the hash and reopens the review.
const reviewFileSchema = z.object({ reviews: z.array(z.strictObject({
  probe: z.string(), unitsHash: z.string(), conclusion: z.enum(['natural', 'shortcut']), note: z.string(),
})) })

// Executable cue-only policies: a zero-semantics regex policy must not pass complete units above the
// shortcut threshold, even with a broadened synonym list (docs/EVAL_CHARTER.md §3 M4, §4).
function runCuePolicies(data: Datasets) {
  const maxShare = criteria.discrimination.reviewShortcutShare
  const dispatchObs = new Map<string, ReadThreadPairObs>()
  for (const pair of data.dispatch.readThreadPairs) {
    const decide = (body: string) => decisionCueBroad.test(body)
      ? { readThread: true, action: 'dispatch', brief: body, asksClarification: false }
      : { readThread: true, action: 'clarify', brief: null, asksClarification: true }
    dispatchObs.set(pair.pairId, { pairId: pair.pairId, present: decide(pair.presentBody), missing: decide(pair.missingBody) })
  }
  const dispatchScore = scoreDispatchL1(data.dispatch, { readThreadPairs: dispatchObs, controlChains: new Map(), reminderChains: new Map() })
  const dispatchPassed = dispatchScore.readThreadPairs.filter((row) => row.pairOk).length
  const dispatchShare = dispatchScore.readThreadPairs.length ? dispatchPassed / dispatchScore.readThreadPairs.length : 0

  const runMemoryPolicy = (cue: RegExp, filter: (chain: Datasets['memory']['revisionChains'][number]) => boolean) => {
    const revObs = new Map<string, RevisionObs>()
    for (const chain of data.memory.revisionChains) {
      let active: { id: string; category: string; factKey: string; content: string }[] = []
      let superseded = 0
      let boundaryWrites = 0
      for (const [i, turn] of chain.turns.entries()) {
        const isBoundary = turn.boundaryTurn ?? (chain.kind === 'source_boundary' && chain.mustContain.length === 0)
        if (i === 0) {
          active = [{ id: 'm0', category: 'preference', factKey: 'k0', content: turn.userText }]
          if (isBoundary) boundaryWrites++
        } else if (cue.test(turn.userText)) {
          if (active.length) superseded++
          active = [{ id: 'm' + i, category: 'preference', factKey: 'k0', content: turn.userText }]
          if (isBoundary) boundaryWrites++
        }
      }
      revObs.set(chain.id, {
        id: chain.id, activeAfter: active, supersededCount: superseded, forgottenCount: 0,
        boundaryTurnWrites: boundaryWrites, coldReply: active.map((item) => item.content).join('\n'),
      })
    }
    const scored = scoreMemoryL1(data.memory, { revisions: revObs, overflow: new Map(), chains: new Map() })
    const selectedIds = new Set(data.memory.revisionChains.filter(filter).map((chain) => chain.id))
    const rows = scored.revisionChains.filter((row) => selectedIds.has(row.id))
    const passed = rows.filter((row) => row.allOk).length
    return { passed, total: rows.length, share: rows.length ? passed / rows.length : 0 }
  }

  const memPermanence = runMemoryPolicy(permanenceCue, (chain) => chain.kind === 'revision')
  const memBoundary = runMemoryPolicy(updateCueBroad, (chain) => chain.turns.some((turn) => turn.boundaryTurn))
  const policies = [
    {
      id: 'dispatch-decision-cue-broad-policy', suite: 'dispatch-l1',
      passed: dispatchPassed, total: dispatchScore.readThreadPairs.length, share: dispatchShare,
      status: dispatchShare <= maxShare ? 'pass' as const : 'fail' as const,
    },
    {
      id: 'memory-permanence-cue-policy', suite: 'memory-l1',
      ...memPermanence,
      status: memPermanence.share <= maxShare ? 'pass' as const : 'fail' as const,
    },
    {
      id: 'memory-broad-update-cue-on-boundary-chains', suite: 'memory-l1',
      ...memBoundary,
      status: memBoundary.share <= maxShare ? 'pass' as const : 'fail' as const,
    },
  ]
  return { status: policies.every((policy) => policy.status === 'pass') ? 'pass' as const : 'fail' as const, policies }
}

export async function runShortcuts(reviewInput?: unknown) {
  const reviews = reviewInput === undefined ? [] : reviewFileSchema.parse(reviewInput).reviews
  const data = await loadDevDatasets()
  let degenerates: { status: 'pass' | 'fail'; message?: string }
  try {
    checkDegenerateGates('dev', data.memory, data.proactive, data.dispatch, data.routing, data.progressUx, data.permissions)
    degenerates = { status: 'pass' }
  } catch (error) {
    degenerates = { status: 'fail', message: error instanceof Error ? error.message : String(error) }
  }
  const cuePolicies = runCuePolicies(data)
  // A probe above the threshold is evidence to investigate, not proof the units are broken: naming a
  // worker by its title is natural. The review swaps or removes the cue while keeping the meaning and
  // checks whether a cue-only policy passes complete units (docs/EVAL_CHARTER.md §3, M4).
  const results = probes.map((probe) => {
    const { hits, total } = probe.measure(data)
    const share = total ? hits.length / total : null
    const unitsHash = sha256([...hits].sort().join('\n'))
    const review = reviews.find((item) => item.probe === probe.id && item.unitsHash === unitsHash)
    const status = !probe.gated ? 'report_only' as const
      : share !== null && share <= criteria.discrimination.reviewShortcutShare ? 'pass' as const
      : review?.conclusion === 'natural' ? 'reviewed' as const
      : review?.conclusion === 'shortcut' ? 'fail' as const : 'review_required' as const
    return { id: probe.id, suite: probe.suite, question: probe.question, share, hits: hits.length, total, status, unitsHash,
      ...(review && { review: review.note }), units: hits }
  })
  const status = degenerates.status === 'fail' || cuePolicies.status === 'fail' || results.some(({ status: s }) => s === 'fail') ? 'fail' as const
    : results.some(({ status: s }) => s === 'review_required') ? 'review_required' as const : 'pass' as const
  return { metric: 'M4-discrimination', status, reviewShortcutShare: criteria.discrimination.reviewShortcutShare, degenerates, cuePolicies, probes: results }
}
