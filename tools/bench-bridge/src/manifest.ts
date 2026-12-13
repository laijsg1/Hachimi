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
