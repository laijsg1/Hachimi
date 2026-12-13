import { sha256Hex } from './manifest.ts'
import type {
  AgentReplayInput,
  ConvertedBenchmarkUnit,
  LongMemEvalGroundTruth,
  PersonaMemGroundTruth,
  StaleGroundTruth,
  UnitReplayResult,
} from './types.ts'

export type JoinableBenchmarkUnit = {
  unitId?: string
  agentInput?: Pick<AgentReplayInput, 'unitId'>
  groundTruth: StaleGroundTruth | PersonaMemGroundTruth | LongMemEvalGroundTruth
}

export type ReplayUnitIdMap = {
  canonicalIds: string[]
  canonicalToOpaque: Map<string, string>
  opaqueToCanonical: Map<string, string>
  canonicalToOpaqueRecord: Record<string, string>
}

export function extractCanonicalUnitId(unit: JoinableBenchmarkUnit): string {
  if (unit.unitId) return unit.unitId
  if (unit.groundTruth.benchmark === 'stale') return unit.groundTruth.uid
  if (unit.groundTruth.benchmark === 'personamem-v2') return `persona_${unit.groundTruth.personaId}`
  return unit.groundTruth.questionId
}

export function extractOpaqueReplayId(unit: JoinableBenchmarkUnit): string {
  if (unit.agentInput?.unitId) return unit.agentInput.unitId
  if (unit.groundTruth.benchmark === 'longmemeval-s') {
    return unit.groundTruth.questionId.replace(/_abs$/u, '')
  }
  return extractCanonicalUnitId(unit)
}

/**
 * Builds a strict bijective `canonicalId <-> opaqueReplayId` lookup map.
 * Preserves `_abs` stripping for LongMemEval model-facing IDs while detecting
 * duplicate canonical IDs, opaque ID collisions (e.g. `q1` and `q1_abs`), and `_abs` leaks.
 */
export function buildReplayUnitIdMap(units: readonly JoinableBenchmarkUnit[]): ReplayUnitIdMap {
  const canonicalIds: string[] = []
  const canonicalToOpaque = new Map<string, string>()
  const opaqueToCanonical = new Map<string, string>()
  const canonicalToOpaqueRecord: Record<string, string> = {}

  for (const unit of units) {
    const canonicalId = extractCanonicalUnitId(unit)
    const opaqueId = extractOpaqueReplayId(unit)
    if (canonicalToOpaque.has(canonicalId)) {
      throw new Error(`DUPLICATE_CANONICAL_UNIT_ID: ${canonicalId}`)
    }
    if (unit.groundTruth.benchmark === 'longmemeval-s' && unit.groundTruth.isAbstention && opaqueId.includes('_abs')) {
      throw new Error(`LEAK_DETECTED: opaqueReplayId contains _abs (${opaqueId})`)
    }
    const existingCanonical = opaqueToCanonical.get(opaqueId)
    if (existingCanonical !== undefined) {
      throw new Error(
        `OPAQUE_REPLAY_ID_COLLISION: opaque=${opaqueId} canonicalA=${existingCanonical} canonicalB=${canonicalId}`,
      )
    }
    canonicalIds.push(canonicalId)
    canonicalToOpaque.set(canonicalId, opaqueId)
    opaqueToCanonical.set(opaqueId, canonicalId)
    canonicalToOpaqueRecord[canonicalId] = opaqueId
  }

  return { canonicalIds, canonicalToOpaque, opaqueToCanonical, canonicalToOpaqueRecord }
}

/**
 * Resolves any opaque ID collision (e.g. if a batch contains both `q123` and `q123_abs`)
 * by assigning deterministic opaque hashes (`lme_<12hex>`) to colliding units WITHOUT ever
 * exposing `_abs` in model-facing fields.
 */
export function resolveCollisionFreeOpaqueIds<T extends ConvertedBenchmarkUnit>(units: readonly T[]): T[] {
  const counts = new Map<string, number>()
  for (const u of units) {
    counts.set(u.agentInput.unitId, (counts.get(u.agentInput.unitId) ?? 0) + 1)
  }
  const hasCollision = [...counts.values()].some((c) => c > 1)
  if (!hasCollision) return [...units]

  return units.map((u) => {
    if ((counts.get(u.agentInput.unitId) ?? 0) <= 1) return u
    const prefix = u.benchmark === 'longmemeval-s' ? 'lme' : u.benchmark === 'stale' ? 'stale' : 'pm'
    const opaqueHash = `${prefix}_${sha256Hex(`opaque:${u.benchmark}:${u.unitId}`).slice(0, 12)}`
    const nextProbes = u.agentInput.probes.map((p, idx) =>
      u.benchmark === 'longmemeval-s' && idx === 0 ? { ...p, probeId: opaqueHash } : p,
    )
    return {
      ...u,
      agentInput: {
        ...u.agentInput,
        unitId: opaqueHash,
        sourceLabel: `${u.benchmark}:${opaqueHash}`,
        probes: nextProbes,
      },
    }
  })
}

export type ReplayJoinResult = {
  idMap: ReplayUnitIdMap
  byCanonicalId: Map<string, UnitReplayResult>
  missingIds: string[]
  duplicateIds: string[]
  unknownIds: string[]
}

/**
 * Joins `replayResults` to planned `units` strictly via explicit `canonicalId <-> opaqueReplayId`
 * map lookup (NEVER positional array index!). Fails closed on duplicate, unknown, or missing IDs.
 */
export function joinReplayResultsToUnits(
  units: readonly JoinableBenchmarkUnit[],
  replayResults: readonly UnitReplayResult[],
  options: { allowMissing?: boolean } = {},
): ReplayJoinResult {
  const idMap = buildReplayUnitIdMap(units)
  const byCanonicalId = new Map<string, UnitReplayResult>()
  const duplicateIds: string[] = []
  const unknownIds: string[] = []

  for (const res of replayResults) {
    let canonicalId: string | undefined
    if (res.canonicalUnitId !== undefined) {
      if (!idMap.canonicalToOpaque.has(res.canonicalUnitId)) {
        unknownIds.push(res.canonicalUnitId)
        continue
      }
      const expectedOpaque = idMap.canonicalToOpaque.get(res.canonicalUnitId)!
      if (res.unitId !== expectedOpaque && res.unitId !== res.canonicalUnitId) {
        throw new Error(
          `REPLAY_ID_CANONICAL_OPAQUE_MISMATCH: canonical=${res.canonicalUnitId} expectedOpaque=${expectedOpaque} actualUnitId=${res.unitId}`,
        )
      }
      canonicalId = res.canonicalUnitId
    } else {
      canonicalId = idMap.opaqueToCanonical.get(res.unitId)
        ?? (idMap.canonicalToOpaque.has(res.unitId) ? res.unitId : undefined)
      if (!canonicalId) {
        unknownIds.push(res.unitId)
        continue
      }
    }

    if (byCanonicalId.has(canonicalId)) {
      duplicateIds.push(canonicalId)
      continue
    }
    byCanonicalId.set(canonicalId, res)
  }

  const missingIds = idMap.canonicalIds.filter((id) => !byCanonicalId.has(id))
  const shouldFailMissing = !options.allowMissing && missingIds.length > 0

  if (duplicateIds.length > 0 || unknownIds.length > 0 || shouldFailMissing) {
    throw new Error(
      `REPLAY_ID_JOIN_FAILED: missing=[${missingIds.join(',')}] duplicate=[${duplicateIds.join(',')}] unknown=[${unknownIds.join(',')}]`,
    )
  }

  return { idMap, byCanonicalId, missingIds, duplicateIds, unknownIds }
}
