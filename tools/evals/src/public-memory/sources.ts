import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import type { PublicMemoryBenchmark, UpstreamBenchmarkSource } from './types.ts'

export const DEFAULT_PUBLIC_BENCHMARKS_DIR = join(homedir(), '.hachimi-evals', 'public-benchmarks')

export const DEFAULT_SLICE_SEED = 'hachimi-public-memory-v1'

/**
 * Default slice sizes calibrated per Step 1B spec:
 * - STALE: 12-20 full 50-session scenarios (default 16: 8 T1 + 8 T2)
 * - PersonaMem-v2: 4-8 personas clustered by persona on the 32k track (default 6 personas)
 * - LongMemEval _S: 24-36 questions stratified across all 6 types + `_abs` abstention (default 30)
 */
export const DEFAULT_SLICE_COUNTS: Record<PublicMemoryBenchmark, number> = {
  stale: 16,
  'personamem-v2': 6,
  'longmemeval-s': 30,
}

export const UPSTREAM_BENCHMARK_SOURCES: Readonly<Record<PublicMemoryBenchmark, UpstreamBenchmarkSource>> = {
  stale: {
    benchmark: 'stale',
    displayName: 'STALE (T1 + T2, full 50-session scenarios)',
    datasetRepo: 'STALEproj/STALE',
    datasetRepoUrl: 'https://huggingface.co/datasets/STALEproj/STALE',
    datasetRevision: '617c51dc200b5ab09970834144c7e51c77959af0',
    license: 'CC-BY-4.0',
    licenseNotes: 'Distractor noise sessions carry original LongMemEval MIT notice (LongMemEval_LICENSE).',
    primaryFilePath: 'T1_T2_400_FULL.json',
    primaryDownloadUrl:
      'https://huggingface.co/datasets/STALEproj/STALE/resolve/617c51dc200b5ab09970834144c7e51c77959af0/T1_T2_400_FULL.json',
    codeRepo: 'icedreamc/STALE',
    codeRepoUrl: 'https://github.com/icedreamc/STALE',
    codeRevision: 'ea7d391103a151927cd29d2f01d87597a782bdcb',
    judgeScriptPath: 'STALE/Evaluation/full_eval_performance.py',
    judgeScriptUrl:
      'https://raw.githubusercontent.com/icedreamc/STALE/ea7d391103a151927cd29d2f01d87597a782bdcb/STALE/Evaluation/full_eval_performance.py',
  },
  'personamem-v2': {
    benchmark: 'personamem-v2',
    displayName: 'PersonaMem-v2 (32k track, text benchmark)',
    datasetRepo: 'bowen-upenn/PersonaMem-v2',
    datasetRepoUrl: 'https://huggingface.co/datasets/bowen-upenn/PersonaMem-v2',
    datasetRevision: 'ed956dea41521fc4499acbc63f966e0fd3c053ba',
    license: 'CC-BY-4.0',
    primaryFilePath: 'benchmark/text/benchmark.csv',
    primaryDownloadUrl:
      'https://huggingface.co/datasets/bowen-upenn/PersonaMem-v2/resolve/ed956dea41521fc4499acbc63f966e0fd3c053ba/benchmark/text/benchmark.csv',
    codeRepo: 'bowen-upenn/PersonaMem-v2',
    codeRepoUrl: 'https://github.com/bowen-upenn/PersonaMem-v2',
    codeRevision: 'd29d91d016add354e459dfeb0d24af08bc402e2a',
    judgeScriptPath: 'inference_utils.py',
    judgeScriptUrl:
      'https://raw.githubusercontent.com/bowen-upenn/PersonaMem-v2/d29d91d016add354e459dfeb0d24af08bc402e2a/inference_utils.py',
  },
  'longmemeval-s': {
    benchmark: 'longmemeval-s',
    displayName: 'LongMemEval_S (cleaned)',
    datasetRepo: 'xiaowu0162/longmemeval-cleaned',
    datasetRepoUrl: 'https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned',
    datasetRevision: '98d7416c24c778c2fee6e6f3006e7a073259d48f',
    license: 'MIT',
    primaryFilePath: 'longmemeval_s_cleaned.json',
    primaryDownloadUrl:
      'https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/98d7416c24c778c2fee6e6f3006e7a073259d48f/longmemeval_s_cleaned.json',
    codeRepo: 'xiaowu0162/LongMemEval',
    codeRepoUrl: 'https://github.com/xiaowu0162/LongMemEval',
    codeRevision: '9e0b455f4ef0e2ab8f2e582289761153549043fc',
    judgeScriptPath: 'src/evaluation/evaluate_qa.py',
    judgeScriptUrl:
      'https://raw.githubusercontent.com/xiaowu0162/LongMemEval/9e0b455f4ef0e2ab8f2e582289761153549043fc/src/evaluation/evaluate_qa.py',
  },
}

export function personaMemChatHistoryUrl(relativePath: string): string {
  const clean = relativePath.replace(/^\/+/u, '')
  if (!clean.startsWith('data/chat_history_32k/') || clean.includes('..') || clean.includes('\0')) {
    throw new Error('INVALID_PERSONAMEM_CHAT_HISTORY_32K_LINK: ' + relativePath)
  }
  const source = UPSTREAM_BENCHMARK_SOURCES['personamem-v2']
  return `https://huggingface.co/datasets/${source.datasetRepo}/resolve/${source.datasetRevision}/${clean}`
}

/**
 * Ensures benchmark cache paths never land inside the git working tree.
 */
export function assertCacheOutsideRepo(cacheDir: string, repoRoot: string): string {
  const resolvedCache = resolve(cacheDir)
  const resolvedRepo = resolve(repoRoot)
  if (resolvedCache === resolvedRepo || resolvedCache.startsWith(resolvedRepo + sep)) {
    throw new Error(`PUBLIC_BENCHMARK_CACHE_MUST_BE_OUTSIDE_GIT: ${resolvedCache}`)
  }
  return resolvedCache
}
