import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, chmod, mkdir, readFile, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { runIsolatedCommand } from '@hachimi/ctl/isolated-process'
import { repository } from '../core/storage.ts'
import { parseCsvRecords } from './converters.ts'
import { getBenchmarkJudgeMetadata } from './judges.ts'
import {
  sampleLongMemEvalSlice,
  samplePersonaMemSlice,
  sampleStaleSlice,
  writeBenchmarkSliceAndManifest,
} from './manifest.ts'
import {
  assertCacheOutsideRepo,
  DEFAULT_PUBLIC_BENCHMARKS_DIR,
  DEFAULT_SLICE_COUNTS,
  DEFAULT_SLICE_SEED,
  personaMemChatHistoryUrl,
  UPSTREAM_BENCHMARK_SOURCES,
} from './sources.ts'
import type {
  LongMemEvalRawRecord,
  PersonaMemClusteredRawUnit,
  PersonaMemRawChatFile,
  PersonaMemRawRow,
  PublicMemoryBenchmark,
  PublicMemoryManifest,
  StaleRawRecord,
} from './types.ts'

export type FileDownloader = (url: string, targetPath: string) => Promise<void>

/**
 * Computes SHA-256 checksum by streaming the file from disk (safe for 300MB+ datasets).
 */
export async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/**
 * Downloads a remote file atomically using `curl` via `@hachimi/ctl/isolated-process` so
 * environment proxy settings (`https_proxy`, `all_proxy`), HuggingFace LFS redirects, and
 * resumable range retries (`-C -`) handle large 300MB+ files reliably over unstable links.
 */
export const curlFileDownloader: FileDownloader = async (url: string, targetPath: string) => {
  await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 })
  const tmpPath = `${targetPath}.part.${process.pid}.${Date.now()}`
  const maxAttempts = 6
  const resumableExitCodes = new Set([18, 28, 35, 52, 56, 92])
  try {
    let lastError = ''
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const args = [
        '-fsSL',
        '--retry',
        '3',
        '--retry-delay',
        '2',
        '--connect-timeout',
        '30',
        ...(attempt > 1 ? ['-C', '-'] : []),
        '-o',
        tmpPath,
        url,
      ]
      const result = await runIsolatedCommand('curl', args, { env: process.env })
      if (result.exitCode === 0) {
        await chmod(tmpPath, 0o600)
        await rename(tmpPath, targetPath)
        return
      }
      lastError = `DOWNLOAD_FAILED (attempt=${attempt}/${maxAttempts}, exit=${result.exitCode}) ${url}: ${result.errors.slice(0, 300)}`
      if (result.exitCode === null || !resumableExitCodes.has(result.exitCode) || attempt === maxAttempts) {
        throw new Error(lastError)
      }
    }
    throw new Error(lastError || `DOWNLOAD_FAILED ${url}`)
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw error
  }
}

export async function ensureCachedFile(params: {
  url: string
  targetPath: string
  expectedSha256?: string
  force?: boolean
  downloader?: FileDownloader
}): Promise<{ path: string; sha256: string; downloaded: boolean }> {
  const downloader = params.downloader ?? curlFileDownloader
  const exists = await fileExists(params.targetPath)
  let downloaded = false
  if (!exists || params.force) {
    await mkdir(dirname(params.targetPath), { recursive: true, mode: 0o700 })
    await downloader(params.url, params.targetPath)
    downloaded = true
  }
  const actualSha = await sha256File(params.targetPath)
  if (params.expectedSha256 && actualSha !== params.expectedSha256) {
    throw new Error(
      `DOWNLOAD_CHECKSUM_MISMATCH (${params.targetPath}): expected=${params.expectedSha256} actual=${actualSha}`,
    )
  }
  return { path: params.targetPath, sha256: actualSha, downloaded }
}

export type PrepareSliceOptions = {
  cacheDir?: string
  seed?: string
  count?: number
  forceDownload?: boolean
  judgeModel?: string
  judgeReasoningEffort?: string
  downloader?: FileDownloader
  /** Set only in unit tests using temp dirs outside git. */
  repoRootOverride?: string
}

export async function prepareStaleSlice(options: PrepareSliceOptions = {}): Promise<{
  manifestPath: string
  manifest: PublicMemoryManifest
  rawPath: string
  rawSha256: string
}> {
  const cacheDir = assertCacheOutsideRepo(
    options.cacheDir ?? DEFAULT_PUBLIC_BENCHMARKS_DIR,
    options.repoRootOverride ?? repository,
  )
  const source = UPSTREAM_BENCHMARK_SOURCES.stale
  const rawPath = join(cacheDir, 'raw', 'stale', source.datasetRevision, source.primaryFilePath)
  const cached = await ensureCachedFile({
    url: source.primaryDownloadUrl,
    targetPath: rawPath,
    force: options.forceDownload,
    downloader: options.downloader,
  })

  const rawJson = JSON.parse(await readFile(cached.path, 'utf8')) as StaleRawRecord[] | { data: StaleRawRecord[] }
  const records = Array.isArray(rawJson) ? rawJson : rawJson.data
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('STALE_EMPTY_DATASET')
  }

  const seed = options.seed ?? DEFAULT_SLICE_SEED
  const sampled = sampleStaleSlice(records, {
    count: options.count ?? DEFAULT_SLICE_COUNTS.stale,
    seed,
  })
  const judge = getBenchmarkJudgeMetadata('stale', {
    model: options.judgeModel,
    reasoningEffort: options.judgeReasoningEffort,
  })

  const minSessionsObserved = Math.min(
    ...[...sampled.dev, ...sampled.test].map((r) => r.haystack_session.length),
  )

  const { manifestPath, manifest } = await writeBenchmarkSliceAndManifest({
    cacheDir,
    benchmark: 'stale',
    primaryFileSha256: cached.sha256,
    seed,
    sessionPreservation: `full_untruncated (min_sessions=${minSessionsObserved})`,
    judge,
    devItems: sampled.dev,
    testItems: sampled.test,
    getId: (r) => r.uid,
    stratification: sampled.stratification,
    devBreakdown: sampled.devBreakdown,
    testBreakdown: sampled.testBreakdown,
  })

  return { manifestPath, manifest, rawPath: cached.path, rawSha256: cached.sha256 }
}

export async function preparePersonaMemSlice(options: PrepareSliceOptions = {}): Promise<{
  manifestPath: string
  manifest: PublicMemoryManifest
  rawPath: string
  rawSha256: string
}> {
  const cacheDir = assertCacheOutsideRepo(
    options.cacheDir ?? DEFAULT_PUBLIC_BENCHMARKS_DIR,
    options.repoRootOverride ?? repository,
  )
  const source = UPSTREAM_BENCHMARK_SOURCES['personamem-v2']
  const rawCsvPath = join(cacheDir, 'raw', 'personamem-v2', source.datasetRevision, 'benchmark.csv')
  const cachedCsv = await ensureCachedFile({
    url: source.primaryDownloadUrl,
    targetPath: rawCsvPath,
    force: options.forceDownload,
    downloader: options.downloader,
  })

  const csvRows = parseCsvRecords(await readFile(cachedCsv.path, 'utf8'))
  const byPersona = new Map<string, PersonaMemRawRow[]>()
  for (const row of csvRows) {
    const pid = String(row.persona_id ?? '').trim()
    const link32k = String(row.chat_history_32k_link ?? '').trim()
    if (!pid || !link32k) continue
    const list = byPersona.get(pid)
    const typedRow: PersonaMemRawRow = {
      persona_id: pid,
      chat_history_32k_link: link32k,
      chat_history_128k_link: row.chat_history_128k_link,
      raw_persona_file: row.raw_persona_file,
      short_persona: row.short_persona,
      expanded_persona: row.expanded_persona,
      user_query: row.user_query ?? '',
      correct_answer: row.correct_answer,
      incorrect_answers: row.incorrect_answers,
      topic_query: row.topic_query,
      preference: row.preference ?? '',
      topic_preference: row.topic_preference,
      conversation_scenario: row.conversation_scenario,
      pref_type: row.pref_type,
      related_conversation_snippet: row.related_conversation_snippet,
      who: row.who,
      updated: row.updated,
      prev_pref: row.prev_pref,
      sensitive_info: row.sensitive_info,
      total_tokens_in_chat_history_32k: row.total_tokens_in_chat_history_32k,
    }
    if (list) list.push(typedRow)
    else byPersona.set(pid, [typedRow])
  }

  // Build lightweight stubs first so we ONLY download the 32k chat_history JSON files for sampled personas!
  const stubs: PersonaMemClusteredRawUnit[] = [...byPersona.entries()].map(([personaId, queries]) => ({
    personaId,
    chatHistory32kLink: queries[0]!.chat_history_32k_link,
    chatHistory: { chat_history: [] },
    queries,
  }))

  const seed = options.seed ?? DEFAULT_SLICE_SEED
  const sampledStubs = samplePersonaMemSlice(stubs, {
    count: options.count ?? DEFAULT_SLICE_COUNTS['personamem-v2'],
    seed,
  })

  const additionalFiles: Record<string, string> = {}
  const hydrate = async (stub: PersonaMemClusteredRawUnit): Promise<PersonaMemClusteredRawUnit> => {
    const url = personaMemChatHistoryUrl(stub.chatHistory32kLink)
    const fileName = basename(stub.chatHistory32kLink)
    const localChatPath = join(cacheDir, 'raw', 'personamem-v2', source.datasetRevision, 'chat_history_32k', fileName)
    const cachedChat = await ensureCachedFile({
      url,
      targetPath: localChatPath,
      force: options.forceDownload,
      downloader: options.downloader,
    })
    additionalFiles[stub.chatHistory32kLink] = cachedChat.sha256
    const chatHistory = JSON.parse(await readFile(cachedChat.path, 'utf8')) as PersonaMemRawChatFile
    return {
      ...stub,
      chatHistory32kSha256: cachedChat.sha256,
      chatHistory,
    }
  }

  const devItems: PersonaMemClusteredRawUnit[] = []
  for (const stub of sampledStubs.dev) devItems.push(await hydrate(stub))
  const testItems: PersonaMemClusteredRawUnit[] = []
  for (const stub of sampledStubs.test) testItems.push(await hydrate(stub))

  const judge = getBenchmarkJudgeMetadata('personamem-v2', {
    model: options.judgeModel,
    reasoningEffort: options.judgeReasoningEffort,
  })

  const { manifestPath, manifest } = await writeBenchmarkSliceAndManifest({
    cacheDir,
    benchmark: 'personamem-v2',
    primaryFileSha256: cachedCsv.sha256,
    additionalFiles,
    seed,
    track: '32k',
    sessionPreservation: 'full_32k_chat_history_minus_system_profile_header',
    judge,
    devItems,
    testItems,
    getId: (p) => `persona_${p.personaId}`,
    stratification: sampledStubs.stratification,
    devBreakdown: sampledStubs.devBreakdown,
    testBreakdown: sampledStubs.testBreakdown,
  })

  return { manifestPath, manifest, rawPath: cachedCsv.path, rawSha256: cachedCsv.sha256 }
}

export async function prepareLongMemEvalSlice(options: PrepareSliceOptions = {}): Promise<{
  manifestPath: string
  manifest: PublicMemoryManifest
  rawPath: string
  rawSha256: string
}> {
  const cacheDir = assertCacheOutsideRepo(
    options.cacheDir ?? DEFAULT_PUBLIC_BENCHMARKS_DIR,
    options.repoRootOverride ?? repository,
  )
  const source = UPSTREAM_BENCHMARK_SOURCES['longmemeval-s']
  const rawPath = join(cacheDir, 'raw', 'longmemeval-s', source.datasetRevision, source.primaryFilePath)
  const cached = await ensureCachedFile({
    url: source.primaryDownloadUrl,
    targetPath: rawPath,
    force: options.forceDownload,
    downloader: options.downloader,
  })

  const records = JSON.parse(await readFile(cached.path, 'utf8')) as LongMemEvalRawRecord[]
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('LONGMEMEVAL_EMPTY_DATASET')
  }

  const seed = options.seed ?? DEFAULT_SLICE_SEED
  const sampled = sampleLongMemEvalSlice(records, {
    count: options.count ?? DEFAULT_SLICE_COUNTS['longmemeval-s'],
    seed,
  })
  const judge = getBenchmarkJudgeMetadata('longmemeval-s', {
    model: options.judgeModel,
    reasoningEffort: options.judgeReasoningEffort,
  })

  const { manifestPath, manifest } = await writeBenchmarkSliceAndManifest({
    cacheDir,
    benchmark: 'longmemeval-s',
    primaryFileSha256: cached.sha256,
    seed,
    track: 'S_cleaned',
    sessionPreservation: 'full_haystack_sessions_untruncated',
    judge,
    devItems: sampled.dev,
    testItems: sampled.test,
    getId: (r) => r.question_id,
    stratification: sampled.stratification,
    devBreakdown: sampled.devBreakdown,
    testBreakdown: sampled.testBreakdown,
  })

  return { manifestPath, manifest, rawPath: cached.path, rawSha256: cached.sha256 }
}

export async function prepareBenchmarkSlice(
  benchmark: PublicMemoryBenchmark,
  options: PrepareSliceOptions = {},
) {
  if (benchmark === 'stale') return prepareStaleSlice(options)
  if (benchmark === 'personamem-v2') return preparePersonaMemSlice(options)
  return prepareLongMemEvalSlice(options)
}
