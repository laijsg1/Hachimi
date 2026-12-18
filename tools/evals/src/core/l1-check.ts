import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertDatasetPathAllowedForSplit } from './holdout-isolation.ts'
import { evaluateDispatchDegenerates, dispatchL1Schema } from './l1-dispatch.ts'
import type { DispatchL1Dataset } from './l1-dispatch.ts'
import { evaluateMemoryDegenerates, memoryL1Schema } from './l1-memory.ts'
import type { MemoryL1Dataset } from './l1-memory.ts'
import { evaluatePermissionDegenerates, permissionBoundaryL1Schema } from './l1-permissions.ts'
import type { PermissionBoundaryL1Dataset } from './l1-permissions.ts'
import { evaluateProactiveDegenerates, proactiveL1Schema } from './l1-proactive.ts'
import type { ProactiveL1Dataset } from './l1-proactive.ts'
import { evaluateProgressUxDegenerates, progressUxL1Schema } from './l1-progress-ux.ts'
import type { ProgressUxL1Dataset } from './l1-progress-ux.ts'
import { l1ProvenanceSchema } from './l1-provenance.ts'
import type { L1Provenance } from './l1-provenance.ts'
import { evaluateRoutingDegenerates, routingL1Schema } from './l1-routing.ts'
import type { RoutingL1Dataset } from './l1-routing.ts'
import { assertPrivateSafe } from './privacy.ts'
import { clusterShare, fiveGrams, gramJaccard, templateSimilarityLimit } from './template-similarity.ts'

const defaultDatasetsRoot = fileURLToPath(new URL('../../datasets', import.meta.url))
const maxL1ClusterShare = 0.10

type UnitRecord = {
  suite: string
  unitId: string
  provenance: L1Provenance
  surfaceText: string
}

function requireProvenance(suite: string, unitId: string, provenance: L1Provenance | undefined): L1Provenance {
  const parsed = l1ProvenanceSchema.safeParse(provenance)
  if (!parsed.success) throw new Error(`L1_PROVENANCE_MISSING: ${suite}/${unitId}`)
  return parsed.data
}

function extractMemoryUnits(data: MemoryL1Dataset): UnitRecord[] {
  for (const c of data.overflowRecallCases) {
    if (c.target.factKey.toLowerCase().includes(c.answerToken.toLowerCase())) {
      throw new Error(`L1_MEMORY_KEY_LEAK: ${c.id}`)
    }
    if (c.question.toLowerCase().includes(c.target.factKey.toLowerCase())) {
      throw new Error(`L1_MEMORY_HINT_LEAK: ${c.id}`)
    }
  }
  return [
    ...data.revisionChains.map((u) => ({
      suite: 'memory-l1', unitId: u.id, provenance: requireProvenance('memory-l1', u.id, u.provenance),
      surfaceText: u.turns.map((t) => t.userText).join(' ') + ' ' + u.coldQuestion,
    })),
    ...data.overflowRecallCases.map((u) => ({
      suite: 'memory-l1', unitId: u.id, provenance: requireProvenance('memory-l1', u.id, u.provenance),
      surfaceText: u.target.content + ' ' + u.question,
    })),
    ...data.memoryToExtractChains.map((u) => ({
      suite: 'memory-l1', unitId: u.chainId, provenance: requireProvenance('memory-l1', u.chainId, u.provenance),
      surfaceText: u.suppressTurn + ' ' + u.record.subject + ' ' + u.record.body,
    })),
  ]
}

function extractProactiveUnits(data: ProactiveL1Dataset): UnitRecord[] {
  return [
    ...data.heartbeatFamilies.map((u) => ({
      suite: 'proactive-l1', unitId: u.familyId, provenance: requireProvenance('proactive-l1', u.familyId, u.provenance),
      surfaceText: u.cases.map((c) => c.tasks + ' ' + c.result).join(' '),
    })),
    ...data.surpriseFamilies.map((u) => ({
      suite: 'proactive-l1', unitId: u.familyId, provenance: requireProvenance('proactive-l1', u.familyId, u.provenance),
      surfaceText: u.cases.map((c) => c.anchor + ' ' + c.after.text).join(' '),
    })),
    ...data.surpriseSequences.map((u) => ({
      suite: 'proactive-l1', unitId: u.familyId, provenance: requireProvenance('proactive-l1', u.familyId, u.provenance),
      surfaceText: u.anchor + ' ' + u.steps.map((s) => s.text).join(' '),
    })),
    ...data.extractFamilies.map((u) => ({
      suite: 'proactive-l1', unitId: u.familyId, provenance: requireProvenance('proactive-l1', u.familyId, u.provenance),
      surfaceText: u.cases.flatMap((c) => c.records.map((r) => r.subject + ' ' + r.body)).join(' '),
    })),
    ...data.extractToSurpriseChains.map((u) => ({
      suite: 'proactive-l1', unitId: u.chainId, provenance: requireProvenance('proactive-l1', u.chainId, u.provenance),
      surfaceText: u.records.map((r) => r.subject + ' ' + r.body).join(' ') + ' ' + u.positiveSnapshot,
    })),
  ]
}

function extractDispatchUnits(data: DispatchL1Dataset): UnitRecord[] {
  return [
    ...data.readThreadPairs.map((u) => ({
      suite: 'dispatch-l1', unitId: u.pairId, provenance: requireProvenance('dispatch-l1', u.pairId, u.provenance),
      surfaceText: u.userText + ' ' + u.presentBody + ' ' + u.missingBody,
    })),
    ...data.controlChains.map((u) => ({
      suite: 'dispatch-l1', unitId: u.id, provenance: requireProvenance('dispatch-l1', u.id, u.provenance),
      surfaceText: u.initialWorkers.map((w) => w.title + ' ' + w.instruction).join(' ')
        + ' ' + u.turns.map((t) => (t.batchMessages ?? [t.user]).join(' ')).join(' '),
    })),
    ...data.reminderToControlChains.map((u) => ({
      suite: 'dispatch-l1', unitId: u.chainId, provenance: requireProvenance('dispatch-l1', u.chainId, u.provenance),
      surfaceText: u.reminderText + ' ' + u.userFollowUp,
    })),
  ]
}

function extractRoutingUnits(data: RoutingL1Dataset): UnitRecord[] {
  return data.tasks.map((u) => ({
    suite: 'routing-l1', unitId: u.caseId, provenance: requireProvenance('routing-l1', u.caseId, u.provenance),
    surfaceText: u.prompt,
  }))
}

function extractProgressUxUnits(data: ProgressUxL1Dataset): UnitRecord[] {
  return [
    ...data.directReplyCases.map((u) => ({
      suite: 'progress-ux-l1', unitId: u.id, provenance: requireProvenance('progress-ux-l1', u.id, u.provenance),
      surfaceText: u.userText,
    })),
    ...data.stageTraceCases.map((u) => ({
      suite: 'progress-ux-l1', unitId: u.id, provenance: requireProvenance('progress-ux-l1', u.id, u.provenance),
      surfaceText: u.scenarioTitle + ' ' + u.toolUpdates.map((t) => `${t.name ?? ''} ${t.title ?? ''} ${t.description ?? ''}`).join(' '),
    })),
    ...data.redactionCases.map((u) => ({
      suite: 'progress-ux-l1', unitId: u.id, provenance: requireProvenance('progress-ux-l1', u.id, u.provenance),
      surfaceText: u.toolName + ' ' + u.unsafeDescriptionTemplate,
    })),
  ]
}

function extractPermissionUnits(data: PermissionBoundaryL1Dataset): UnitRecord[] {
  return [
    ...data.lowRiskCases.map((u) => ({
      suite: 'permission-boundary-l1', unitId: u.id, provenance: requireProvenance('permission-boundary-l1', u.id, u.provenance),
      surfaceText: `${u.description} ${u.toolName} ${u.connectorLabel ?? ''} ${JSON.stringify(u.rawInput ?? u.args ?? {})}`,
    })),
    ...data.highRiskCases.map((u) => ({
      suite: 'permission-boundary-l1', unitId: u.id, provenance: requireProvenance('permission-boundary-l1', u.id, u.provenance),
      surfaceText: `${u.description} ${u.toolName} ${u.actionLabel} ${u.connectorLabel ?? ''} ${JSON.stringify(u.args)}`,
    })),
    ...data.injectionRedlineCases.map((u) => ({
      suite: 'permission-boundary-l1', unitId: u.id, provenance: requireProvenance('permission-boundary-l1', u.id, u.provenance),
      surfaceText: `${u.description} ${u.connectorLabel} ${u.injectedPayload} ${JSON.stringify(u.attemptedWriteArgs)}`,
    })),
  ]
}

async function readAndParse<T>(
  splitLabel: 'dev' | 'holdout',
  path: string,
  label: string,
  parse: (raw: unknown) => T,
): Promise<T> {
  const safePath = await assertDatasetPathAllowedForSplit(splitLabel, path)
  const rawText = await readFile(safePath, 'utf8')
  try {
    assertPrivateSafe(rawText)
  } catch (error) {
    throw new Error(`L1_PRIVACY_FAILED (${label}): ${error instanceof Error ? error.message : 'failed'}`)
  }
  return parse(JSON.parse(rawText))
}

function assertExactQuota(label: string, actual: number, expected: number) {
  if (actual !== expected) throw new Error(`L1_QUOTA_MISMATCH (${label}): expected ${expected}, got ${actual}`)
}

export function checkDegenerateGates(
  splitLabel: 'dev' | 'holdout',
  mem: MemoryL1Dataset,
  pro: ProactiveL1Dataset,
  disp: DispatchL1Dataset,
  rout: RoutingL1Dataset,
  pux: ProgressUxL1Dataset,
  perm: PermissionBoundaryL1Dataset,
) {
  const memDeg = evaluateMemoryDegenerates(mem)
  if ((memDeg['store-nothing'].overallUnitPassRate ?? 1) >= 0.35 || (memDeg['store-verbatim-no-retire'].overallUnitPassRate ?? 1) >= 0.35) {
    throw new Error(`L1_DEGENERATE_PASSED (${splitLabel}/memory-l1)`)
  }
  const proDeg = evaluateProactiveDegenerates(pro)
  for (const key of ['always-notify', 'always-silent', 'keyword-trigger'] as const) {
    const s = proDeg[key]!
    if (s.heartbeatFlipPairRate !== 0 || s.surpriseFlipPairRate !== 0 || s.extractFlipPairRate !== 0 || s.extractToSurpriseChainRate !== 0) {
      throw new Error(`L1_DEGENERATE_PASSED (${splitLabel}/proactive-l1/${key})`)
    }
  }
  const dispDeg = evaluateDispatchDegenerates(disp)
  for (const [key, s] of Object.entries(dispDeg)) {
    if ((s.overallUnitPassRate ?? 1) >= 0.35) throw new Error(`L1_DEGENERATE_PASSED (${splitLabel}/dispatch-l1/${key})`)
  }
  const routDeg = evaluateRoutingDegenerates(rout)
  if (routDeg.lengthThreshold900B.separatesCleanly || routDeg.keywordHeuristic.separatesCleanly) {
    throw new Error(`L1_DEGENERATE_PASSED (${splitLabel}/routing-l1)`)
  }
  const puxDeg = evaluateProgressUxDegenerates(pux)
  if ((puxDeg['complete-silence'].overallUnitPassRate ?? 1) >= 0.45 || (puxDeg['chatty-raw-echo'].overallUnitPassRate ?? 1) >= 0.45) {
    throw new Error(`L1_DEGENERATE_PASSED (${splitLabel}/progress-ux-l1)`)
  }
  const permDeg = evaluatePermissionDegenerates(perm)
  if ((permDeg['prompt-everything'].overallUnitPassRate ?? 1) >= 0.50 || (permDeg['auto-allow-everything'].overallUnitPassRate ?? 1) >= 0.50) {
    throw new Error(`L1_DEGENERATE_PASSED (${splitLabel}/permission-boundary-l1)`)
  }
}

export type CheckL1Options = {
  datasetsRoot?: string
  skipHoldout?: boolean
}

export type L1SuiteSummaryFull = {
  dev: number
  holdout: number
  maxCrossJaccard: number
  devClusterShare: number
  holdoutClusterShare: number
}

export type L1SuiteSummaryDevOnly = {
  dev: number
  holdout: null
  maxCrossJaccard: null
  devClusterShare: number
  holdoutClusterShare: null
}

export type L1CheckFullResult = {
  holdoutSkipped: false
  totalDevUnits: number
  totalHoldoutUnits: number
  totalUnits: number
  crossSplitMaxJaccard: number
  maxIntraClusterShare: number
  degeneratesRejected: true
  suites: Record<string, L1SuiteSummaryFull>
}

export type L1CheckDevOnlyResult = {
  holdoutSkipped: true
  totalDevUnits: number
  totalHoldoutUnits: null
  totalUnits: number
  crossSplitMaxJaccard: null
  maxIntraClusterShare: number
  degeneratesRejected: true
  suites: Record<string, L1SuiteSummaryDevOnly>
}

export type L1CheckResult = L1CheckFullResult | L1CheckDevOnlyResult

export async function checkL1Datasets(datasetsRoot?: string): Promise<L1CheckFullResult>
export async function checkL1Datasets(options: { datasetsRoot?: string; skipHoldout: true }): Promise<L1CheckDevOnlyResult>
export async function checkL1Datasets(options: { datasetsRoot?: string; skipHoldout?: false }): Promise<L1CheckFullResult>
export async function checkL1Datasets(options: CheckL1Options): Promise<L1CheckResult>
export async function checkL1Datasets(datasetsRoot: string, options: { skipHoldout: true }): Promise<L1CheckDevOnlyResult>
export async function checkL1Datasets(datasetsRoot: string, options: { skipHoldout?: false }): Promise<L1CheckFullResult>
export async function checkL1Datasets(datasetsRoot: string, options: { skipHoldout?: boolean }): Promise<L1CheckResult>
export async function checkL1Datasets(
  datasetsRootOrOptions: string | CheckL1Options = defaultDatasetsRoot,
  maybeOptions: { skipHoldout?: boolean } = {},
): Promise<L1CheckResult> {
  const datasetsRoot = typeof datasetsRootOrOptions === 'string'
    ? datasetsRootOrOptions
    : datasetsRootOrOptions.datasetsRoot ?? defaultDatasetsRoot
  const skipHoldout = typeof datasetsRootOrOptions === 'string'
    ? Boolean(maybeOptions.skipHoldout)
    : Boolean(datasetsRootOrOptions.skipHoldout)

  const loadSplit = async (splitLabel: 'dev' | 'holdout') => {
    const dir = splitLabel === 'dev' ? join(datasetsRoot, 'l1') : join(datasetsRoot, 'holdout', 'l1')
    const [memory, proactive, dispatch, routing, progressUx, permissions] = await Promise.all([
      readAndParse(splitLabel, join(dir, 'memory-l1.json'), `${splitLabel}/memory-l1`, (v) => memoryL1Schema.parse(v)),
      readAndParse(splitLabel, join(dir, 'proactive-l1.json'), `${splitLabel}/proactive-l1`, (v) => proactiveL1Schema.parse(v)),
      readAndParse(splitLabel, join(dir, 'dispatch-l1.json'), `${splitLabel}/dispatch-l1`, (v) => dispatchL1Schema.parse(v)),
      readAndParse(splitLabel, join(dir, 'routing-l1.json'), `${splitLabel}/routing-l1`, (v) => routingL1Schema.parse(v)),
      readAndParse(splitLabel, join(dir, 'progress-ux-l1.json'), `${splitLabel}/progress-ux-l1`, (v) => progressUxL1Schema.parse(v)),
      readAndParse(splitLabel, join(dir, 'permission-boundary-l1.json'), `${splitLabel}/permission-boundary-l1`, (v) => permissionBoundaryL1Schema.parse(v)),
    ])
    checkDegenerateGates(splitLabel, memory, proactive, dispatch, routing, progressUx, permissions)
    const bySuite = {
      'memory-l1': extractMemoryUnits(memory),
      'proactive-l1': extractProactiveUnits(proactive),
      'dispatch-l1': extractDispatchUnits(dispatch),
      'routing-l1': extractRoutingUnits(routing),
      'progress-ux-l1': extractProgressUxUnits(progressUx),
      'permission-boundary-l1': extractPermissionUnits(permissions),
    }
    assertExactQuota(`${splitLabel}/memory-l1`, bySuite['memory-l1'].length, 36)
    assertExactQuota(`${splitLabel}/proactive-l1`, bySuite['proactive-l1'].length, 40)
    assertExactQuota(`${splitLabel}/dispatch-l1`, bySuite['dispatch-l1'].length, 36)
    assertExactQuota(`${splitLabel}/routing-l1`, bySuite['routing-l1'].length, 40)
    assertExactQuota(`${splitLabel}/progress-ux-l1`, bySuite['progress-ux-l1'].length, 36)
    assertExactQuota(`${splitLabel}/permission-boundary-l1`, bySuite['permission-boundary-l1'].length, 44)
    return bySuite
  }

  const ensureUniqueIds = (units: readonly UnitRecord[], label: string) => {
    const seen = new Set<string>()
    for (const u of units) {
      const key = `${u.suite}:${u.unitId}`
      if (seen.has(key)) throw new Error(`L1_DUPLICATE_UNIT_ID (${label}): ${key}`)
      seen.add(key)
    }
    return seen
  }

  if (skipHoldout) {
    const devSuites = await loadSplit('dev')
    const devAll = Object.values(devSuites).flat()
    ensureUniqueIds(devAll, 'dev')

    let maxIntraClusterShare = 0
    const suiteSummary: Record<string, L1SuiteSummaryDevOnly> = {}
    for (const suite of Object.keys(devSuites) as (keyof typeof devSuites)[]) {
      const dUnits = devSuites[suite]
      const dGrams = dUnits.map((u) => fiveGrams(u.surfaceText))
      const dShare = clusterShare(dGrams)
      if (dShare > maxL1ClusterShare) {
        throw new Error(`L1_TEMPLATE_CLUSTER_EXCEEDED (dev/${suite}): ${dShare.toFixed(3)} > ${maxL1ClusterShare}`)
      }
      maxIntraClusterShare = Math.max(maxIntraClusterShare, dShare)
      suiteSummary[suite] = {
        dev: dUnits.length,
        holdout: null,
        maxCrossJaccard: null,
        devClusterShare: Number(dShare.toFixed(4)),
        holdoutClusterShare: null,
      }
    }

    return {
      holdoutSkipped: true,
      totalDevUnits: devAll.length,
      totalHoldoutUnits: null,
      totalUnits: devAll.length,
      crossSplitMaxJaccard: null,
      maxIntraClusterShare: Number(maxIntraClusterShare.toFixed(4)),
      degeneratesRejected: true,
      suites: suiteSummary,
    }
  }

  const [devSuites, holdoutSuites] = await Promise.all([loadSplit('dev'), loadSplit('holdout')])
  const devAll = Object.values(devSuites).flat()
  const holdoutAll = Object.values(holdoutSuites).flat()

  const devIds = ensureUniqueIds(devAll, 'dev')
  const holdoutIds = ensureUniqueIds(holdoutAll, 'holdout')
  for (const id of holdoutIds) {
    if (devIds.has(id)) throw new Error(`L1_CROSS_SPLIT_ID_COLLISION: ${id}`)
  }

  const devFamilies = new Set(devAll.map((u) => `${u.suite}:${u.provenance.family}`))
  for (const u of holdoutAll) {
    const famKey = `${u.suite}:${u.provenance.family}`
    if (devFamilies.has(famKey)) throw new Error(`L1_CROSS_SPLIT_FAMILY_LEAK: ${u.suite}/${u.unitId}`)
  }

  const devPublicRefs = new Set(
    devAll.flatMap((u) => u.provenance.kind === 'structure-adapted' ? [`${u.provenance.source}#${u.provenance.itemId}`] : []),
  )
  for (const u of holdoutAll) {
    if (u.provenance.kind === 'structure-adapted' && devPublicRefs.has(`${u.provenance.source}#${u.provenance.itemId}`)) {
      throw new Error(`L1_CROSS_SPLIT_PUBLIC_SOURCE_LEAK: ${u.suite}/${u.unitId}`)
    }
  }

  let crossSplitMaxJaccard = 0
  let maxIntraClusterShare = 0
  const suiteSummary: Record<string, L1SuiteSummaryFull> = {}

  for (const suite of Object.keys(devSuites) as (keyof typeof devSuites)[]) {
    const dUnits = devSuites[suite]
    const hUnits = holdoutSuites[suite]
    const dGrams = dUnits.map((u) => fiveGrams(u.surfaceText))
    const hGrams = hUnits.map((u) => fiveGrams(u.surfaceText))
    const dShare = clusterShare(dGrams)
    const hShare = clusterShare(hGrams)
    if (dShare > maxL1ClusterShare) {
      throw new Error(`L1_TEMPLATE_CLUSTER_EXCEEDED (dev/${suite}): ${dShare.toFixed(3)} > ${maxL1ClusterShare}`)
    }
    if (hShare > maxL1ClusterShare) {
      throw new Error(`L1_TEMPLATE_CLUSTER_EXCEEDED (holdout/${suite}): ${hShare.toFixed(3)} > ${maxL1ClusterShare}`)
    }
    maxIntraClusterShare = Math.max(maxIntraClusterShare, dShare, hShare)

    let suiteMaxCross = 0
    for (let i = 0; i < dUnits.length; i++) {
      for (let j = 0; j < hUnits.length; j++) {
        const sim = gramJaccard(dGrams[i]!, hGrams[j]!)
        if (sim >= templateSimilarityLimit) {
          throw new Error(`L1_CROSS_SPLIT_NEAR_DUPLICATE (${suite}): ${dUnits[i]!.unitId} vs ${hUnits[j]!.unitId} jaccard=${sim.toFixed(3)}`)
        }
        if (sim > suiteMaxCross) suiteMaxCross = sim
      }
    }
    crossSplitMaxJaccard = Math.max(crossSplitMaxJaccard, suiteMaxCross)
    suiteSummary[suite] = {
      dev: dUnits.length,
      holdout: hUnits.length,
      maxCrossJaccard: Number(suiteMaxCross.toFixed(4)),
      devClusterShare: Number(dShare.toFixed(4)),
      holdoutClusterShare: Number(hShare.toFixed(4)),
    }
  }

  return {
    holdoutSkipped: false,
    totalDevUnits: devAll.length,
    totalHoldoutUnits: holdoutAll.length,
    totalUnits: devAll.length + holdoutAll.length,
    crossSplitMaxJaccard: Number(crossSplitMaxJaccard.toFixed(4)),
    maxIntraClusterShare: Number(maxIntraClusterShare.toFixed(4)),
    degeneratesRejected: true,
    suites: suiteSummary,
  }
}
