import { lstat, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Split } from '../contracts/types.ts'

export type IsolationOptions = {
  env?: NodeJS.ProcessEnv
  evalDir?: string
}

export type ModelMenuCapability = {
  modelId: string
  thoughtLevels: string[]
  multimodal: boolean
  desktop: boolean
}

export type ModelMenuFixture = {
  revision: string
  providerVersion: string
  models: string[]
  capabilities: ModelMenuCapability[]
}

const defaultModelMenuPath = fileURLToPath(new URL('../../datasets/fixtures/model-menu.json', import.meta.url))
const cachedJsonByPath = new Map<string, Promise<unknown>>()

export function isBlindDevAgentEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HACHIMI_BLIND_DEV_AGENT === '1'
}

export async function canonicalizePath(rawPath: string): Promise<string> {
  if (!rawPath) throw new Error('DATASET_PATH_INVALID: empty path')
  const resolved = resolve(rawPath)
  let ancestor = resolved
  for (;;) {
    try {
      await lstat(ancestor)
      break
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        throw error
      }
      const parent = dirname(ancestor)
      if (parent === ancestor) throw error
      ancestor = parent
    }
  }
  const canonicalAncestor = await realpath(ancestor)
  return resolve(canonicalAncestor, relative(ancestor, resolved))
}

function foldCase(value: string): string {
  return process.platform === 'darwin' ? value.toLowerCase() : value
}

function pathSegments(targetPath: string): string[] {
  return targetPath.split(/[/\\]+/u).filter(Boolean).map(foldCase)
}

function isWithinDirectory(candidatePath: string, directoryPath: string): boolean {
  const rel = relative(foldCase(resolve(directoryPath)), foldCase(resolve(candidatePath)))
  return rel === '' || (!isAbsolute(rel) && !rel.startsWith('..' + sep) && rel !== '..')
}

function classifyProtectedPath(
  targetPath: string,
  evalDir: string,
): 'raw-staging' | 'holdout' | null {
  const segments = pathSegments(targetPath)
  if (segments.includes('raw-staging') || isWithinDirectory(targetPath, join(evalDir, 'raw-staging'))) {
    return 'raw-staging'
  }
  if (segments.includes('inner-holdout') || isWithinDirectory(targetPath, join(evalDir, 'inner-holdout'))) {
    return 'holdout'
  }
  if (segments.includes('holdout')) {
    return 'holdout'
  }
  for (let i = 0; i < segments.length - 1; i++) {
    if (segments[i] === 'datasets' && segments[i + 1] === 'holdout') {
      return 'holdout'
    }
  }
  return null
}

function enforceClassification(
  classification: 'raw-staging' | 'holdout' | null,
  split: Split,
  blind: boolean,
  targetPath: string,
): void {
  if (classification === 'raw-staging') {
    throw new Error(`RAW_STAGING_DATASET_FORBIDDEN: ${targetPath}`)
  }
  if (classification === 'holdout') {
    if (blind) {
      throw new Error(`HOLDOUT_ISOLATION_VIOLATION: blind dev agent cannot access ${targetPath}`)
    }
    if (split !== 'holdout') {
      throw new Error(`HOLDOUT_PATH_FORBIDDEN_FOR_NON_HOLDOUT_SPLIT (${split}): ${targetPath}`)
    }
  }
}

export async function assertDatasetPathAllowedForSplit(
  split: Split,
  rawPath: string,
  options: IsolationOptions = {},
): Promise<string> {
  const env = options.env ?? process.env
  const blind = isBlindDevAgentEnv(env)

  // Step 1 (zero FS calls): reject holdout split immediately in blind dev agent mode.
  if (blind && split === 'holdout') {
    throw new Error(`HOLDOUT_ISOLATION_VIOLATION: blind dev agent cannot run holdout split (${rawPath})`)
  }

  const evalDir = resolve(options.evalDir ?? env.HACHIMI_EVAL_DIR ?? join(homedir(), '.hachimi-evals'))

  // Step 2a: validate rawPath segments before touching the filesystem.
  enforceClassification(classifyProtectedPath(rawPath, evalDir), split, blind, rawPath)

  // Step 2b: canonicalize with strict ENOENT-only ancestor walk, then re-validate canonical path.
  const canonical = await canonicalizePath(rawPath)
  enforceClassification(classifyProtectedPath(canonical, evalDir), split, blind, canonical)

  return canonical
}

export async function readGuardedJsonFile<T = unknown>(
  split: Split,
  filePath: string,
  options: IsolationOptions = {},
): Promise<T> {
  const canonical = await assertDatasetPathAllowedForSplit(split, filePath, options)
  const raw = await readFile(canonical, 'utf8')
  return JSON.parse(raw) as T
}

export async function loadModelMenuFixture(
  options: IsolationOptions & { path?: string } = {},
): Promise<ModelMenuFixture> {
  const targetPath = options.path ?? defaultModelMenuPath
  const canonical = await assertDatasetPathAllowedForSplit('dev', targetPath, options)
  let pending = cachedJsonByPath.get(canonical)
  if (!pending) {
    pending = readFile(canonical, 'utf8').then((raw) => JSON.parse(raw) as unknown)
    cachedJsonByPath.set(canonical, pending)
  }
  try {
    return (await pending) as ModelMenuFixture
  } catch (error) {
    cachedJsonByPath.delete(canonical)
    throw error
  }
}
