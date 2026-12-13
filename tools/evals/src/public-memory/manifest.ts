import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { normalizeStaleConflictType } from './converters.ts'
import { DEFAULT_SLICE_COUNTS, DEFAULT_SLICE_SEED, UPSTREAM_BENCHMARK_SOURCES } from './sources.ts'
import type {
  LongMemEvalRawRecord,
  PartitionManifest,
  PersonaMemClusteredRawUnit,
  PublicMemoryBenchmark,
  PublicMemoryManifest,
  PublicMemoryPartition,
  StaleRawRecord,
} from './types.ts'
import { publicMemoryManifestSchema } from './types.ts'

export function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

function deterministicRank(seed: string, benchmark: PublicMemoryBenchmark, id: string): string {
  return sha256Hex(`${seed}:${benchmark}:${id}`)
}

function sortDeterministically<T>(items: readonly T[], seed: string, benchmark: PublicMemoryBenchmark, getId: (item: T) => string): T[] {
  return [...items].sort((a, b) => {
    const ra = deterministicRank(seed, benchmark, getId(a))
    const rb = deterministicRank(seed, benchmark, getId(b))
    return ra < rb ? -1 : ra > rb ? 1 : getId(a).localeCompare(getId(b))
  })
}

/**
 * Splits a deterministically ordered list into alternating `public-dev` and `public-test`
 * partitions so stratified buckets remain balanced across both splits.
 */
function alternateSplit<T>(ordered: readonly T[]): { dev: T[]; test: T[] } {
  const dev: T[] = []
  const test: T[] = []
  for (let i = 0; i < ordered.length; i++) {
    if (i % 2 === 0) dev.push(ordered[i]!)
    else test.push(ordered[i]!)
  }
  return { dev, test }
}

/**
 * Deterministically samples STALE scenarios: balanced half T1 / half T2, keeping ALL 50 sessions
 * (refusing any scenario with truncated sessions when full 50-session scenarios exist).
 */
export function sampleStaleSlice(
  records: readonly StaleRawRecord[],
  options: { count?: number; seed?: string; minSessions?: number } = {},
): {
  dev: StaleRawRecord[]
  test: StaleRawRecord[]
  stratification: Record<string, number>
  devBreakdown: Record<string, number>
  testBreakdown: Record<string, number>
} {
  const seed = options.seed ?? DEFAULT_SLICE_SEED
  const count = options.count ?? DEFAULT_SLICE_COUNTS.stale
  const minSessions = options.minSessions ?? 50

  const fullRecords = records.filter((r) => Array.isArray(r.haystack_session) && r.haystack_session.length >= minSessions)
  if (fullRecords.length < count) {
    throw new Error(
      `INSUFFICIENT_FULL_STALE_RECORDS: required=${count} available=${fullRecords.length} minSessions=${minSessions}`,
    )
  }
  const pool = fullRecords

  const t1 = sortDeterministically(
    pool.filter((r) => normalizeStaleConflictType(r.type) === 'T1'),
    seed,
    'stale',
    (r) => r.uid,
  )
  const t2 = sortDeterministically(
    pool.filter((r) => normalizeStaleConflictType(r.type) === 'T2'),
    seed,
    'stale',
    (r) => r.uid,
  )

  const targetT1 = Math.min(Math.floor(count / 2), t1.length)
  const targetT2 = Math.min(count - targetT1, t2.length)
  const selectedT1 = t1.slice(0, targetT1)
  const selectedT2 = t2.slice(0, targetT2)

  // If one bucket was short, top up from the other deterministically.
  let remaining = count - (selectedT1.length + selectedT2.length)
  if (remaining > 0 && t1.length > selectedT1.length) {
    const extra = t1.slice(selectedT1.length, selectedT1.length + remaining)
    selectedT1.push(...extra)
    remaining -= extra.length
  }
  if (remaining > 0 && t2.length > selectedT2.length) {
    selectedT2.push(...t2.slice(selectedT2.length, selectedT2.length + remaining))
  }

  const splitT1 = alternateSplit(selectedT1)
  const splitT2 = alternateSplit(selectedT2)
  const dev = [...splitT1.dev, ...splitT2.dev]
  const test = [...splitT1.test, ...splitT2.test]

  return {
    dev,
    test,
    stratification: { T1: selectedT1.length, T2: selectedT2.length },
    devBreakdown: { T1: splitT1.dev.length, T2: splitT2.dev.length },
    testBreakdown: { T1: splitT1.test.length, T2: splitT2.test.length },
  }
}

/**
 * Deterministically samples PersonaMem-v2 units clustered strictly by `persona_id`
 * so a persona's history & queries NEVER span across `public-dev` and `public-test`.
 * Prioritizes personas that include `updated=True` preference updates so both splits test updates.
 */
export function samplePersonaMemSlice(
  personas: readonly PersonaMemClusteredRawUnit[],
  options: { count?: number; seed?: string } = {},
): {
  dev: PersonaMemClusteredRawUnit[]
  test: PersonaMemClusteredRawUnit[]
  stratification: Record<string, number>
  devBreakdown: Record<string, number>
  testBreakdown: Record<string, number>
} {
  const seed = options.seed ?? DEFAULT_SLICE_SEED
  const count = Math.min(options.count ?? DEFAULT_SLICE_COUNTS['personamem-v2'], personas.length)

  const isRowUpdated = (q: PersonaMemClusteredRawUnit['queries'][number]) => {
    if (typeof q.updated === 'boolean') return q.updated
    const norm = String(q.updated ?? '').trim().toLowerCase()
    return norm === 'true' || norm === '1' || norm === 'yes'
  }
  const isRowNegative = (q: PersonaMemClusteredRawUnit['queries'][number]) =>
    String(q.preference ?? '').trim().toLowerCase().startsWith('do not')
  const isRowPositiveUpdated = (q: PersonaMemClusteredRawUnit['queries'][number]) =>
    isRowUpdated(q) && !isRowNegative(q)

  const hasPositiveUpdated = (p: PersonaMemClusteredRawUnit) => p.queries.some(isRowPositiveUpdated)
  const hasAnyUpdated = (p: PersonaMemClusteredRawUnit) => p.queries.some(isRowUpdated)

  const withPositiveUpdates = sortDeterministically(
    personas.filter(hasPositiveUpdated),
    seed,
    'personamem-v2',
    (p) => p.personaId,
  )
  const withNegativeOnlyUpdates = sortDeterministically(
    personas.filter((p) => !hasPositiveUpdated(p) && hasAnyUpdated(p)),
    seed,
    'personamem-v2',
    (p) => p.personaId,
  )
  const withoutUpdates = sortDeterministically(
    personas.filter((p) => !hasAnyUpdated(p)),
    seed,
    'personamem-v2',
    (p) => p.personaId,
  )

  const ordered = [...withPositiveUpdates, ...withNegativeOnlyUpdates, ...withoutUpdates].slice(0, count)
  const { dev, test } = alternateSplit(ordered)

  const countQueries = (list: readonly PersonaMemClusteredRawUnit[]) =>
    list.reduce((sum, p) => sum + p.queries.length, 0)
  const countUpdatedQueries = (list: readonly PersonaMemClusteredRawUnit[]) =>
    list.reduce((sum, p) => sum + p.queries.filter(isRowUpdated).length, 0)
  const countPositiveUpdatedQueries = (list: readonly PersonaMemClusteredRawUnit[]) =>
    list.reduce((sum, p) => sum + p.queries.filter(isRowPositiveUpdated).length, 0)

  return {
    dev,
    test,
    stratification: {
      personas: ordered.length,
      queries: countQueries(ordered),
      updatedQueries: countUpdatedQueries(ordered),
      positiveUpdatedQueries: countPositiveUpdatedQueries(ordered),
    },
    devBreakdown: {
      personas: dev.length,
      queries: countQueries(dev),
      updatedQueries: countUpdatedQueries(dev),
      positiveUpdatedQueries: countPositiveUpdatedQueries(dev),
    },
    testBreakdown: {
      personas: test.length,
      queries: countQueries(test),
      updatedQueries: countUpdatedQueries(test),
      positiveUpdatedQueries: countPositiveUpdatedQueries(test),
    },
  }
}

/**
 * Deterministically samples LongMemEval `_S` questions stratified across ALL `question_type`s
 * AND preserving `_abs` abstention questions in both `public-dev` and `public-test`.
 */
export function sampleLongMemEvalSlice(
  records: readonly LongMemEvalRawRecord[],
  options: { count?: number; seed?: string } = {},
): {
  dev: LongMemEvalRawRecord[]
  test: LongMemEvalRawRecord[]
  stratification: Record<string, number>
  devBreakdown: Record<string, number>
  testBreakdown: Record<string, number>
} {
  const seed = options.seed ?? DEFAULT_SLICE_SEED
  const count = Math.min(options.count ?? DEFAULT_SLICE_COUNTS['longmemeval-s'], records.length)

  // Partition into strata: abstention (`_abs`) + each non-abstention question_type
  const buckets = new Map<string, LongMemEvalRawRecord[]>()
  for (const record of records) {
    const stratum = record.question_id.includes('_abs') ? 'abstention' : record.question_type
    const list = buckets.get(stratum)
    if (list) list.push(record)
    else buckets.set(stratum, [record])
  }

  const sortedStrata = [...buckets.keys()].sort()
  const rankedByStratum = new Map<string, LongMemEvalRawRecord[]>(
    sortedStrata.map((s) => [s, sortDeterministically(buckets.get(s)!, seed, 'longmemeval-s', (r) => r.question_id)]),
  )

  // Round-robin allocate evenly across all strata (ensuring abstention + all 6 types are represented).
  const chosenByStratum = new Map<string, LongMemEvalRawRecord[]>(sortedStrata.map((s) => [s, []]))
  let picked = 0
  let cursor = 0
  while (picked < count) {
    let progressed = false
    for (const s of sortedStrata) {
      if (picked >= count) break
      const candidate = rankedByStratum.get(s)![cursor]
      if (candidate) {
        chosenByStratum.get(s)!.push(candidate)
        picked += 1
        progressed = true
      }
    }
    if (!progressed) break
    cursor += 1
  }

  const dev: LongMemEvalRawRecord[] = []
  const test: LongMemEvalRawRecord[] = []
  const stratification: Record<string, number> = {}
  const devBreakdown: Record<string, number> = {}
  const testBreakdown: Record<string, number> = {}

  let parity = 0
  for (const s of sortedStrata) {
    const items = chosenByStratum.get(s)!
    stratification[s] = items.length
    let dCount = 0
    let tCount = 0
    for (const item of items) {
      if (parity % 2 === 0) {
        dev.push(item)
        dCount += 1
      } else {
        test.push(item)
        tCount += 1
      }
      parity += 1
    }
    devBreakdown[s] = dCount
    testBreakdown[s] = tCount
  }

  return { dev, test, stratification, devBreakdown, testBreakdown }
}

export async function writeBenchmarkSliceAndManifest<T>(params: {
  cacheDir: string
  benchmark: PublicMemoryBenchmark
  primaryFileSha256: string
  additionalFiles?: Record<string, string>
  seed: string
  track?: string
  sessionPreservation: string
  judge: { model: string; reasoningEffort?: string; rubricHash: string; promptVersion: string }
  devItems: readonly T[]
  testItems: readonly T[]
  getId: (item: T) => string
  stratification: Record<string, number>
  devBreakdown: Record<string, number>
  testBreakdown: Record<string, number>
}): Promise<{ manifestPath: string; manifest: PublicMemoryManifest }> {
  const sliceDir = join(params.cacheDir, 'slices', params.benchmark)
  await mkdir(sliceDir, { recursive: true, mode: 0o700 })

  const devFileName = 'public-dev.json'
  const testFileName = 'public-test.json'
  const devPayload = JSON.stringify(params.devItems, null, 2) + '\n'
  const testPayload = JSON.stringify(params.testItems, null, 2) + '\n'

  await Promise.all([
    writeFile(join(sliceDir, devFileName), devPayload, { mode: 0o600 }),
    writeFile(join(sliceDir, testFileName), testPayload, { mode: 0o600 }),
  ])

  const source = UPSTREAM_BENCHMARK_SOURCES[params.benchmark]
  const devPartition: PartitionManifest = {
    partition: 'public-dev',
    ids: params.devItems.map(params.getId),
    count: params.devItems.length,
    sliceFile: devFileName,
    sliceSha256: sha256Hex(devPayload),
    breakdown: params.devBreakdown,
  }
  const testPartition: PartitionManifest = {
    partition: 'public-test',
    ids: params.testItems.map(params.getId),
    count: params.testItems.length,
    sliceFile: testFileName,
    sliceSha256: sha256Hex(testPayload),
    breakdown: params.testBreakdown,
  }

  const manifest: PublicMemoryManifest = publicMemoryManifestSchema.parse({
    schemaVersion: 1,
    benchmark: params.benchmark,
    generatedAt: new Date().toISOString(),
    upstream: {
      datasetRepo: source.datasetRepo,
      datasetRepoUrl: source.datasetRepoUrl,
      datasetRevision: source.datasetRevision,
      license: source.license,
      ...(source.licenseNotes && { licenseNotes: source.licenseNotes }),
      primaryFilePath: source.primaryFilePath,
      primaryFileSha256: params.primaryFileSha256,
      codeRepo: source.codeRepo,
      codeRevision: source.codeRevision,
      judgeScriptUrl: source.judgeScriptUrl,
      ...(params.additionalFiles && Object.keys(params.additionalFiles).length > 0 && { additionalFiles: params.additionalFiles }),
    },
    sampling: {
      seed: params.seed,
      totalUnits: params.devItems.length + params.testItems.length,
      devCount: params.devItems.length,
      testCount: params.testItems.length,
      ...(params.track && { track: params.track }),
      sessionPreservation: params.sessionPreservation,
      stratification: params.stratification,
    },
    judge: params.judge,
    partitions: {
      'public-dev': devPartition,
      'public-test': testPartition,
    },
  })

  const manifestPath = join(sliceDir, 'manifest.json')
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 })
  return { manifestPath, manifest }
}

/**
 * Loads a cached slice partition and verifies its SHA-256 checksum against `manifest.json`.
 */
export async function loadVerifiedSlicePartition<T>(
  cacheDir: string,
  benchmark: PublicMemoryBenchmark,
  partition: PublicMemoryPartition,
): Promise<{ manifest: PublicMemoryManifest; manifestSha256: string; items: T[] }> {
  const sliceDir = join(cacheDir, 'slices', benchmark)
  const manifestRaw = await readFile(join(sliceDir, 'manifest.json'), 'utf8')
  const manifestSha256 = sha256Hex(manifestRaw)
  const manifest = publicMemoryManifestSchema.parse(JSON.parse(manifestRaw))
  const partMeta = manifest.partitions[partition]
  const rawSlice = await readFile(join(sliceDir, partMeta.sliceFile), 'utf8')
  const actualSha = sha256Hex(rawSlice)
  if (actualSha !== partMeta.sliceSha256) {
    throw new Error(
      `SLICE_CHECKSUM_MISMATCH (${benchmark}/${partition}): expected=${partMeta.sliceSha256} actual=${actualSha}`,
    )
  }
  const items = JSON.parse(rawSlice) as T[]
  if (!Array.isArray(items) || items.length !== partMeta.count) {
    throw new Error(`SLICE_COUNT_MISMATCH (${benchmark}/${partition}): expected=${partMeta.count}`)
  }
  return { manifest, manifestSha256, items }
}
