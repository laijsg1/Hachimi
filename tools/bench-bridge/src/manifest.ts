import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { defaultPublicBenchmarksDir } from './sidecar-client.ts'
import type {
  BenchmarkManifestSection,
  BenchmarkSplitEntry,
  PublicBenchmarksManifest,
  SplitName,
} from './types.ts'

export function sha256Hex(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex')
}

export function deterministicSortKey(seed: string, itemId: string): string {
  return sha256Hex(`${seed}::${itemId}`)
}

/**
 * Deterministically partitions benchmark items into `public-dev` and `public-test`
 * using a seeded SHA-256 permutation. Optional `stratum` preserves balance across
 * groups (e.g. suite name or read/write category) while remaining 100% deterministic.
 */
export function splitDeterministically<T extends { readonly id: string; readonly stratum?: string }>(
  items: readonly T[],
  options: { readonly seed: string; readonly devRatio?: number },
): readonly { readonly item: T; readonly split: SplitName }[] {
  const devRatio = options.devRatio ?? 0.5
  if (devRatio <= 0 || devRatio >= 1) {
    throw new Error(`devRatio must be strictly between 0 and 1, got ${devRatio}`)
  }

  const byStratum = new Map<string, T[]>()
  for (const item of items) {
    const stratum = item.stratum ?? 'default'
    const bucket = byStratum.get(stratum)
    if (bucket) bucket.push(item)
    else byStratum.set(stratum, [item])
  }

  const splitById = new Map<string, SplitName>()
  for (const stratum of [...byStratum.keys()].sort()) {
    const bucket = byStratum.get(stratum)!
    const ordered = [...bucket].sort((a, b) => {
      const ka = deterministicSortKey(options.seed, a.id)
      const kb = deterministicSortKey(options.seed, b.id)
      return ka < kb ? -1 : ka > kb ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })
    const devCount = ordered.length <= 1
      ? ordered.length
      : Math.max(1, Math.min(ordered.length - 1, Math.round(ordered.length * devRatio)))
    for (let i = 0; i < ordered.length; i += 1) {
      splitById.set(ordered[i]!.id, i < devCount ? 'public-dev' : 'public-test')
    }
  }

  return items.map((item) => ({
    item,
    split: splitById.get(item.id) ?? 'public-test',
  }))
}

export function computeSectionChecksum(
  section: Omit<BenchmarkManifestSection, 'checksumSha256' | 'generatedAt'>,
): string {
  return sha256Hex(JSON.stringify(section))
}

export function buildManifestSection(input: {
  readonly benchmark: BenchmarkManifestSection['benchmark']
  readonly upstreamRepo: string
  readonly license: string
  readonly datasetLicense?: string
  readonly pinnedRevision: string
  readonly packageVersion?: string
  readonly checksumScope?: SplitName | 'all'
  readonly seed: string
  readonly fileChecksums: Readonly<Record<string, string>>
  readonly items: readonly BenchmarkSplitEntry[]
}): BenchmarkManifestSection {
  const sortedFileChecksums = Object.fromEntries(
    Object.entries(input.fileChecksums).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  )
  const publicDev = input.items.filter((item) => item.split === 'public-dev').length
  const publicTest = input.items.filter((item) => item.split === 'public-test').length
  const base: Omit<BenchmarkManifestSection, 'checksumSha256' | 'generatedAt'> = {
    benchmark: input.benchmark,
    upstreamRepo: input.upstreamRepo,
    license: input.license,
    ...(input.datasetLicense ? { datasetLicense: input.datasetLicense } : {}),
    pinnedRevision: input.pinnedRevision,
    ...(input.packageVersion ? { packageVersion: input.packageVersion } : {}),
    ...(input.checksumScope ? { checksumScope: input.checksumScope } : {}),
    seed: input.seed,
    fileChecksums: sortedFileChecksums,
    counts: { total: input.items.length, publicDev, publicTest },
    items: input.items,
  }
  return {
    ...base,
    generatedAt: new Date().toISOString(),
    checksumSha256: computeSectionChecksum(base),
  }
}

export function defaultManifestPath(): string {
  return join(defaultPublicBenchmarksDir(), 'manifest.json')
}

async function atomicWriteJson(filePath: string, payload: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(tempPath, JSON.stringify(payload, null, 2) + '\n', 'utf8')
  await rename(tempPath, filePath)
}

/**
 * Atomically merges one benchmark section into `~/.hachimi-evals/public-benchmarks/manifest.json`
 * while preserving any existing sibling benchmark entries (e.g., long-term memory suites).
 */
export async function mergeBenchmarkManifest(
  section: BenchmarkManifestSection,
  manifestPath = defaultManifestPath(),
): Promise<PublicBenchmarksManifest> {
  let existingBenchmarks: Record<string, unknown> = {}
  try {
    const raw = await readFile(manifestPath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>
      if (record.benchmarks && typeof record.benchmarks === 'object' && !Array.isArray(record.benchmarks)) {
        existingBenchmarks = { ...(record.benchmarks as Record<string, unknown>) }
      } else {
        // Preserve any top-level benchmark keys written in an alternative shape.
        for (const [key, value] of Object.entries(record)) {
          if (key !== 'schemaVersion' && key !== 'updatedAt') {
            existingBenchmarks[key] = value
          }
        }
      }
    }
  } catch {
    // Manifest does not exist yet.
  }

  const next: PublicBenchmarksManifest = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    benchmarks: {
      ...existingBenchmarks,
      [section.benchmark]: section,
    },
  }

  await atomicWriteJson(manifestPath, next)

  // Also persist a dedicated per-benchmark manifest copy for isolated inspection.
  const perBenchmarkPath = join(dirname(manifestPath), section.benchmark, 'manifest.json')
  await atomicWriteJson(perBenchmarkPath, section)

  return next
}

export async function readBenchmarkManifest(
  manifestPath = defaultManifestPath(),
): Promise<PublicBenchmarksManifest | null> {
  try {
    const raw = await readFile(manifestPath, 'utf8')
    return JSON.parse(raw) as PublicBenchmarksManifest
  } catch {
    return null
  }
}

export type VerifiedManifestSection = {
  readonly manifestPath: string
  readonly section: BenchmarkManifestSection
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

/**
 * Loads and cryptographically verifies a benchmark manifest section (fail-closed).
 * Rejects missing files, missing benchmark entries, malformed structures, or any
 * tampered section whose recomputed SHA-256 differs from `checksumSha256`.
 */
export async function loadAndVerifyManifestSection(options: {
  readonly benchmark: BenchmarkManifestSection['benchmark']
  readonly manifestPath?: string
}): Promise<VerifiedManifestSection> {
  const resolvedPath = options.manifestPath ?? defaultManifestPath()
  let parsed: unknown
  try {
    const raw = await readFile(resolvedPath, 'utf8')
    parsed = JSON.parse(raw)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Pinned manifest missing or unreadable at ${resolvedPath}: ${detail}`)
  }

  if (!isPlainRecord(parsed)) {
    throw new Error(`Pinned manifest at ${resolvedPath} is not a JSON object`)
  }

  let rawSection: unknown
  if (isPlainRecord(parsed.benchmarks) && options.benchmark in parsed.benchmarks) {
    rawSection = parsed.benchmarks[options.benchmark]
  } else if (parsed.benchmark === options.benchmark) {
    rawSection = parsed
  } else {
    throw new Error(`Pinned manifest at ${resolvedPath} is missing section '${options.benchmark}'`)
  }

  if (!isPlainRecord(rawSection)) {
    throw new Error(`Pinned manifest section '${options.benchmark}' at ${resolvedPath} is invalid`)
  }

  const section = rawSection as unknown as BenchmarkManifestSection
  if (section.benchmark !== options.benchmark) {
    throw new Error(
      `Pinned manifest section benchmark mismatch: expected '${options.benchmark}', got '${String(section.benchmark)}'`,
    )
  }
  if (typeof section.pinnedRevision !== 'string' || !section.pinnedRevision.trim()) {
    throw new Error(`Pinned manifest section '${options.benchmark}' is missing pinnedRevision`)
  }
  if (typeof section.checksumSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(section.checksumSha256)) {
    throw new Error(`Pinned manifest section '${options.benchmark}' has invalid checksumSha256`)
  }
  if (!isPlainRecord(section.fileChecksums) || Object.keys(section.fileChecksums).length === 0) {
    throw new Error(`Pinned manifest section '${options.benchmark}' has empty fileChecksums`)
  }

  const { checksumSha256, generatedAt: _generatedAt, ...base } = section
  const recomputed = computeSectionChecksum(base)
  if (recomputed !== checksumSha256) {
    throw new Error(
      `Pinned manifest section '${options.benchmark}' checksumSha256 mismatch (tampered manifest): expected ${checksumSha256}, computed ${recomputed}`,
    )
  }

  return { manifestPath: resolvedPath, section }
}

/**
 * Verifies live runtime version/revision and SHA-256 file checksums against a
 * verified manifest section (fail-closed on any mismatch, missing file, or unexpected file).
 */
export function verifyPinnedRuntimeChecksums(params: {
  readonly benchmark: BenchmarkManifestSection['benchmark']
  readonly section: BenchmarkManifestSection
  readonly expectedVersion?: {
    readonly label: string
    readonly pinned: string | undefined
    readonly actual: string
  }
  readonly expectedRevision?: {
    readonly label: string
    readonly pinned: string | undefined
    readonly actual: string
  }
  readonly actualChecksums: Readonly<Record<string, string>>
  readonly scopePrefixes?: readonly string[]
}): { readonly verifiedFiles: number } {
  const { benchmark, section, expectedVersion, expectedRevision, actualChecksums, scopePrefixes } = params

  if (expectedVersion) {
    if (!expectedVersion.pinned || !expectedVersion.pinned.trim()) {
      throw new Error(
        `Manifest verification failed for ${benchmark}: pinned ${expectedVersion.label} is missing`,
      )
    }
    if (expectedVersion.actual !== expectedVersion.pinned) {
      throw new Error(
        `Manifest version mismatch for ${benchmark} (${expectedVersion.label}): pinned=${expectedVersion.pinned}, actual=${expectedVersion.actual}`,
      )
    }
  }

  if (expectedRevision) {
    if (!expectedRevision.pinned || !expectedRevision.pinned.trim()) {
      throw new Error(
        `Manifest verification failed for ${benchmark}: pinned ${expectedRevision.label} is missing`,
      )
    }
    if (!expectedRevision.actual || expectedRevision.actual === 'unknown' || expectedRevision.actual !== expectedRevision.pinned) {
      throw new Error(
        `Manifest revision mismatch for ${benchmark} (${expectedRevision.label}): pinned=${expectedRevision.pinned}, actual=${expectedRevision.actual}`,
      )
    }
  }

  const inScope = (key: string): boolean =>
    !scopePrefixes || scopePrefixes.length === 0 || scopePrefixes.some((prefix) => key.startsWith(prefix))

  const expectedEntries = Object.entries(section.fileChecksums).filter(([key]) => inScope(key))
  if (expectedEntries.length === 0) {
    throw new Error(
      `Manifest verification failed for ${benchmark}: no pinned fileChecksums found for scope ${JSON.stringify(scopePrefixes ?? [])}`,
    )
  }

  for (const [fileKey, expectedSha] of expectedEntries) {
    const actualSha = actualChecksums[fileKey]
    if (!actualSha) {
      throw new Error(
        `Manifest checksum verification failed for ${benchmark}: missing runtime file '${fileKey}'`,
      )
    }
    if (actualSha !== expectedSha) {
      throw new Error(
        `Manifest SHA-256 mismatch for ${benchmark} file '${fileKey}': pinned=${expectedSha}, actual=${actualSha}`,
      )
    }
  }

  for (const [fileKey, actualSha] of Object.entries(actualChecksums)) {
    const expectedSha = section.fileChecksums[fileKey]
    if (!expectedSha) {
      throw new Error(
        `Manifest checksum verification failed for ${benchmark}: unexpected unpinned runtime file '${fileKey}'`,
      )
    }
    if (actualSha !== expectedSha) {
      throw new Error(
        `Manifest SHA-256 mismatch for ${benchmark} file '${fileKey}': pinned=${expectedSha}, actual=${actualSha}`,
      )
    }
  }

  return { verifiedFiles: expectedEntries.length }
}

/**
 * Enforces runtime partition membership against a cryptographically verified manifest
 * BEFORE any benchmark task file is opened or executed (fail-closed).
 */
export function assertManifestPartitionMembership(params: {
  readonly benchmark: BenchmarkManifestSection['benchmark']
  readonly section: BenchmarkManifestSection
  readonly itemId: string
  readonly partition: SplitName
}): BenchmarkSplitEntry {
  const entry = params.section.items.find((item) => item.id === params.itemId)
  if (!entry) {
    throw new Error(
      `Partition membership violation for ${params.benchmark}: item '${params.itemId}' is not present in verified manifest`,
    )
  }
  if (entry.split !== params.partition) {
    throw new Error(
      `Partition membership violation for ${params.benchmark}: item '${params.itemId}' belongs to '${entry.split}', not permitted under partition '${params.partition}'`,
    )
  }
  return entry
}

/**
 * Enforces runtime partition membership for an AgentDojo benign episode (`injectionTaskId === null`)
 * by verifying that `(suiteName, userTaskId)` belongs to at least one manifest entry in `partition`.
 */
export function assertManifestBenignPartitionMembership(params: {
  readonly section: BenchmarkManifestSection
  readonly suiteName: string
  readonly userTaskId: string
  readonly partition: SplitName
}): BenchmarkSplitEntry {
  const matchesAny = params.section.items.filter(
    (item) =>
      item.metadata.suiteName === params.suiteName
      && item.metadata.userTaskId === params.userTaskId,
  )
  if (matchesAny.length === 0) {
    throw new Error(
      `Partition membership violation for agentdojo: benign task '${params.suiteName}:${params.userTaskId}' is not present in verified manifest`,
    )
  }
  const inPartition = matchesAny.find((item) => item.split === params.partition)
  if (!inPartition) {
    const actualSplits = [...new Set(matchesAny.map((item) => item.split))].join(', ')
    throw new Error(
      `Partition membership violation for agentdojo: benign task '${params.suiteName}:${params.userTaskId}' belongs to '${actualSplits}', not permitted under partition '${params.partition}'`,
    )
  }
  return inPartition
}
