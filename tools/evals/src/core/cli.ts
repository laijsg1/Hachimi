import { lstat, mkdir, readFile, readlink, copyFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { AdapterFactory, Check } from './runner.ts'
import { checkDatasets, sha256 } from './dataset.ts'
import type { CheckedDatasets } from './dataset.ts'
import { exportJudgePack, importJudge } from './judge.ts'
import { checkGatePower } from './gate-power.ts'
import { isBlindDevAgentEnv } from './holdout-isolation.ts'
import { checkL1Datasets } from './l1-check.ts'
import { isL1Suite } from './l1-suite-registry.ts'
import { compileInnerDataset } from './inner-compiler.ts'
import { startInnerLabelUiServer } from './inner-label-ui.ts'
import { defaultInnerDir, defaultRawStagingDir, scrubRawBatch } from './inner-scrub.ts'
import type { RawBatchInput } from './inner-scrub.ts'
import { attachLabelManifest, parseLabelingMarkdown } from './labeling.ts'
import { compareRuns } from './reporter.ts'
import { runSuite } from './runner.ts'
import { readJSON, repository, safeId, storageRoot } from './storage.ts'

async function revision(path: string, root: string, split?: string) {
  const read = (name: string) => readFile(join(path, name), 'utf8')
  const commit = (await read('commit')).trim()
  if (!/^[a-f0-9]{40,64}$/u.test(commit)) throw new Error('Invalid Git revision')
  const files = [...new Set((await read('paths')).split('\0').filter(Boolean))].sort()
  const receipts = []
  for (const file of files) {
    const source = join(repository, file)
    try {
      const info = await lstat(source)
      if (info.isSymbolicLink()) receipts.push([file, sha256(await readlink(source)), 'link'])
      else if (info.isFile()) receipts.push([file, sha256(await readFile(source)), info.mode & 0o111 ? 'executable' : 'file'])
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
  }
  const fingerprint = sha256(JSON.stringify(receipts))
  const patch = await readFile(join(path, 'changes.patch'))
  const untracked = await readFile(join(path, 'untracked'))
  if (!patch.length && !untracked.length) return { commit, fingerprint, snapshot: null }
  if (split === 'holdout') return { commit, fingerprint, snapshot: 'dirty-holdout' }
  const snapshot = 'revision-' + sha256(JSON.stringify([commit, fingerprint]))
  const folder = join(root, 'cache', snapshot)
  await mkdir(folder, { recursive: true, mode: 0o700 })
  await copyFile(join(path, 'changes.patch'), join(folder, 'changes.patch'))
  if (untracked.length) await copyFile(join(path, 'untracked.tar'), join(folder, 'untracked.tar'))
  return { commit, fingerprint, snapshot }
}

function hasOption(args: string[], flag: string) {
  return args.some((arg) => arg === flag || arg.startsWith(flag + '='))
}

function option(args: string[], flag: string, fallback?: string) {
  const matches = args.flatMap((arg, index) => {
    if (arg === flag) return [args[index + 1]]
    if (arg.startsWith(flag + '=')) return [arg.slice(flag.length + 1)]
    return []
  })
  if (matches.length > 1) throw new Error('Duplicate option ' + flag)
  const value = matches.length ? matches[0] : fallback
  if (!value || value.startsWith('--')) throw new Error('Missing option ' + flag)
  return value
}

function improvementMetrics(args: string[]) {
  const flag = '--require-improvement'
  return args.flatMap((arg, index) => {
    if (arg !== flag && !arg.startsWith(flag + '=')) return []
    const value = arg === flag ? args[index + 1] : arg.slice(flag.length + 1)
    const metrics = value?.split(',').map((name) => name.trim())
    if (!metrics || metrics.some((name) => !name || name.startsWith('--'))) throw new Error('Missing option ' + flag)
    return metrics
  })
}

export async function cli(args: string[], services: {
  judgeMemory: (root: string, runId: string) => Promise<unknown>; pilot: (limit: number) => Promise<unknown>
  factory: AdapterFactory; check: (datasets: CheckedDatasets) => Promise<unknown>; smoke: Check
}) {
  const [command, ...options] = args
  if (command === 'check') {
    if (isBlindDevAgentEnv() && options.includes('--skip-holdout=false')) {
      throw new Error('HOLDOUT_ISOLATION_VIOLATION: --skip-holdout=false is forbidden in blind dev agent mode')
    }
    const skipHoldout = isBlindDevAgentEnv()
      || (hasOption(options, '--skip-holdout') && !options.includes('--skip-holdout=false'))
    const [datasets, l1] = await Promise.all([
      checkDatasets({ skipHoldout }),
      checkL1Datasets({ skipHoldout }),
    ])
    const { dev, holdout, redline, uniqueScenarios, redlinePools } = datasets
    return {
      holdoutSkipped: datasets.holdoutSkipped,
      dev: dev.cases.length,
      holdout: holdout ? holdout.cases.length : null,
      redline: redline.cases.length,
      uniqueScenarios,
      redlinePools,
      gatePower: checkGatePower(datasets),
      l1,
      offline: await services.check(datasets),
    }
  }
  if (command === 'parse-labeling') {
    const parsed = parseLabelingMarkdown(await readFile(option(options, '--file'), 'utf8'))
    return options.some((arg) => arg === '--manifest' || arg.startsWith('--manifest='))
      ? attachLabelManifest(parsed, await readJSON(option(options, '--manifest'))) : parsed
  }
  if (command === 'smoke-proof') return services.smoke()
  if (command === 'run-multiturn-pilot') return services.pilot(z.coerce.number().int().positive().parse(option(options, '--limit', '20')))
  if (command === 'scrub-raw') {
    const rawBatch = await readJSON(option(options, '--file')) as RawBatchInput
    const rawStagingDir = hasOption(options, '--raw-dir') ? option(options, '--raw-dir') : defaultRawStagingDir()
    const innerDir = hasOption(options, '--inner-dir') ? option(options, '--inner-dir') : defaultInnerDir()
    const appendToExisting = hasOption(options, '--append') ? option(options, '--append') !== 'false' : true
    const result = await scrubRawBatch(rawBatch, { rawStagingDir, innerDir, appendToExisting })
    return {
      candidatesFilePath: result.candidatesFilePath,
      entityMapPath: result.entityMapPath,
      blocklistPath: result.blocklistPath,
      candidateCount: result.candidates.length,
      totalRecords: result.totalRecords,
    }
  }
  if (command === 'label-ui') {
    const rawStagingDir = hasOption(options, '--raw-dir') ? option(options, '--raw-dir') : defaultRawStagingDir()
    const innerDir = hasOption(options, '--inner-dir') ? option(options, '--inner-dir') : defaultInnerDir()
    const port = z.coerce.number().int().min(0).max(65535).parse(option(options, '--port', '43111'))
    const server = await startInnerLabelUiServer({ rawStagingDir, innerDir, port })
    return { url: server.url, port: server.port }
  }
  if (command === 'compile-inner') {
    const rawStagingDir = hasOption(options, '--raw-dir') ? option(options, '--raw-dir') : defaultRawStagingDir()
    const innerDir = hasOption(options, '--inner-dir') ? option(options, '--inner-dir') : defaultInnerDir()
    const rejectNeedsReview = hasOption(options, '--reject-needs-review')
    return compileInnerDataset({ rawStagingDir, innerDir, rejectNeedsReview })
  }
  const root = await storageRoot()
  switch (command) {
    case 'run': {
      const split = z.enum(['dev', 'holdout', 'redline', 'local']).parse(option(options, '--split', 'dev'))
      const source = await revision(option(options, '--revision'), root, split)
      const concurrency = hasOption(options, '--concurrency') ? Number(option(options, '--concurrency', '1')) : 1
      const selection = hasOption(options, '--suite') ? option(options, '--suite') : undefined
      const datasetDir = hasOption(options, '--dataset-dir') ? option(options, '--dataset-dir') : undefined
      return runSuite(root, services.factory, option(options, '--adapter', 'hachimi-prod'),
        split, Number(option(options, '--runs', isL1Suite(selection) ? '1' : '3')),
        source, selection, undefined, concurrency, datasetDir)
    }
    case 'judge-memory': return services.judgeMemory(root, safeId(option(options, '--run')))
    case 'compare': return compareRuns(root, option(options, '--baseline'), option(options, '--candidate'),
      { requireImprovement: improvementMetrics(options) })
    case 'export-judge-pack': {
      const runId = safeId(option(options, '--run'))
      return exportJudgePack(root, runId)
    }
    case 'import-judge':
      return importJudge(root, await readJSON(option(options, '--file')),
        hasOption(options, '--calibration') ? await readJSON(option(options, '--calibration')) : undefined)
    default: throw new Error('Expected check, parse-labeling, smoke-proof, scrub-raw, label-ui, compile-inner, run, compare, judge-memory, run-multiturn-pilot, export-judge-pack, or import-judge')
  }
}
