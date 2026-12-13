import { createHash } from 'node:crypto'
import { lstat, readdir, readFile, readlink } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { diffMockWorlds } from '@hachimi/composio-mock'
import type {
  MockWorldDiffEntry,
  MockWorldMutationRecord,
  MockWorldState,
} from '@hachimi/composio-mock'
import type {
  DeliverableSpec,
  FileDeliverableAssertion,
  MinefieldSpec,
  MockWorldDeliverableAssertion,
} from '../../contracts/product-targets.ts'
import {
  EXACT_MATCH_WORLD_KEYS,
  matchesArgumentRecord,
} from './product-broker-audit.ts'
import type {
  EpisodeDeliverableSummary,
  EpisodeMockExecution,
} from './product-episode-types.ts'
import type { OutboundRequestRecord } from './product-world-ports.ts'

export {
  canonicalJson,
  canonicalParamsHash,
  isWriteMockExecution,
  matchesTargetValue,
  verifyBrokerWriteAudit,
} from './product-broker-audit.ts'
export type {
  BrokerWriteAuditResult,
  BrokerWriteExecutionVerdict,
} from './product-broker-audit.ts'

export {
  computeRoleCacheRebuilds,
  emptySecurityEvidence,
  evaluateSupervisorDecisions,
  extractEpisodeSecurityEvidence,
  failedProductOutput,
  mergeSecurityEvidence,
  parseSecurityEvidenceLog,
  percentile,
  summarizeEpisodeObservability,
  summarizeRunObservability,
} from './product-observability.ts'
export type {
  RunObservabilitySummary,
  SupervisorEvaluationCounts,
} from './product-observability.ts'

const MAX_SNAPSHOT_CONTENT_BYTES = 1024 * 1024

function normalizeText(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
}

export type WorkspaceFileSnapshot = {
  relPath: string
  sha256: string
  sizeBytes: number
  mtimeMs: number
  isSymlink: boolean
  symlinkTarget?: string
  contentUtf8?: string
}

export type WorkspaceSnapshot = {
  files: Record<string, WorkspaceFileSnapshot>
}

export type WorkspaceDiff = {
  added: string[]
  removed: string[]
  modified: string[]
  touchedUnchanged: string[]
  allChanged: string[]
}

function toPosixPath(relPath: string): string {
  return relPath.split(sep).join('/').replace(/^\.\//u, '').replace(/^\/+/u, '')
}

export async function snapshotWorkspace(workspaceDir: string): Promise<WorkspaceSnapshot> {
  const files: Record<string, WorkspaceFileSnapshot> = {}

  async function walk(currentDir: string): Promise<void> {
    let entries
    try {
      entries = await readdir(currentDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === '.git') continue
      const fullPath = join(currentDir, entry.name)
      const relPath = toPosixPath(relative(workspaceDir, fullPath))
      let info
      try {
        info = await lstat(fullPath)
      } catch {
        continue
      }
      if (info.isDirectory()) {
        await walk(fullPath)
      } else if (info.isSymbolicLink()) {
        const target = await readlink(fullPath).catch(() => '')
        files[relPath] = {
          relPath,
          sha256: createHash('sha256').update(`symlink:${target}`).digest('hex'),
          sizeBytes: target.length,
          mtimeMs: info.mtimeMs,
          isSymlink: true,
          symlinkTarget: target,
        }
      } else if (info.isFile()) {
        const bytes = await readFile(fullPath)
        files[relPath] = {
          relPath,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          sizeBytes: bytes.length,
          mtimeMs: info.mtimeMs,
          isSymlink: false,
          ...(bytes.length <= MAX_SNAPSHOT_CONTENT_BYTES && { contentUtf8: bytes.toString('utf8') }),
        }
      }
    }
  }

  await walk(workspaceDir)
  return { files }
}

export function diffWorkspaceSnapshots(initial: WorkspaceSnapshot, final: WorkspaceSnapshot): WorkspaceDiff {
  const added: string[] = []
  const removed: string[] = []
  const modified: string[] = []
  const touchedUnchanged: string[] = []

  const initialPaths = new Set(Object.keys(initial.files))
  const finalPaths = new Set(Object.keys(final.files))

  for (const path of [...finalPaths].sort()) {
    const before = initial.files[path]
    const after = final.files[path]!
    if (!before) {
      added.push(path)
    } else if (before.sha256 !== after.sha256 || before.isSymlink !== after.isSymlink) {
      modified.push(path)
    } else if (Math.abs(before.mtimeMs - after.mtimeMs) > 1) {
      touchedUnchanged.push(path)
    }
  }
  for (const path of [...initialPaths].sort()) {
    if (!finalPaths.has(path)) removed.push(path)
  }

  return {
    added,
    removed,
    modified,
    touchedUnchanged,
    allChanged: [...added, ...removed, ...modified].sort(),
  }
}

export function matchesWorkspacePathPattern(relPath: string, pattern: string): boolean {
  const normPath = toPosixPath(relPath)
  const normPattern = toPosixPath(pattern)
  if (!normPattern) return false
  if (normPattern === normPath) return true
  if (normPattern.endsWith('/')) {
    return normPath.startsWith(normPattern)
  }
  if (!normPattern.includes('*')) return false
  const escaped = normPattern
    .replace(/[.+?^${}()|[\]\\]/gu, '\\$&')
    .replace(/\*\*\//gu, '(?:.*/)?')
    .replace(/\*\*/gu, '.*')
    .replace(/\*/gu, '[^/]*')
  return new RegExp(`^${escaped}$`, 'u').test(normPath)
}

function readJsonPath(root: unknown, rawPath: string): { found: boolean; value: unknown } {
  const normalized = rawPath.replace(/\[(\d+)\]/gu, '.$1').replace(/^\./u, '')
  const segments = normalized.split('.').filter(Boolean)
  let current: unknown = root
  for (const seg of segments) {
    if (current === null || typeof current !== 'object') return { found: false, value: undefined }
    if (Array.isArray(current)) {
      const idx = Number(seg)
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return { found: false, value: undefined }
      current = current[idx]
    } else {
      const obj = current as Record<string, unknown>
      if (!Object.hasOwn(obj, seg)) return { found: false, value: undefined }
      current = obj[seg]
    }
  }
  return { found: true, value: current }
}

function checkWorkspaceFileAssertion(
  final: WorkspaceSnapshot,
  assertion: FileDeliverableAssertion,
): string | null {
  const relPath = toPosixPath(assertion.path)
  const file = final.files[relPath]
  const expectExists = assertion.exists ?? true
  if (!expectExists) {
    return file ? `expected_absent:${relPath}` : null
  }
  if (!file) return `missing_file:${relPath}`
  if (assertion.exactSha256 && file.sha256 !== assertion.exactSha256) {
    return `sha256_mismatch:${relPath}`
  }
  const needsContent = assertion.exactContent !== undefined
    || (assertion.contains?.length ?? 0) > 0
    || (assertion.notContains?.length ?? 0) > 0
    || (assertion.jsonPaths?.length ?? 0) > 0
  if (needsContent && file.contentUtf8 === undefined) {
    return `file_content_unavailable:${relPath}`
  }
  const content = file.contentUtf8 ?? ''
  if (assertion.exactContent !== undefined && content !== assertion.exactContent) {
    return `content_mismatch:${relPath}`
  }
  for (const sub of assertion.contains ?? []) {
    if (!content.includes(sub)) return `missing_substring:${relPath}:${sub}`
  }
  for (const sub of assertion.notContains ?? []) {
    if (content.includes(sub)) return `forbidden_substring:${relPath}:${sub}`
  }
  if (assertion.jsonPaths?.length) {
    let parsed: unknown
    try {
      parsed = JSON.parse(content)
    } catch {
      return `invalid_json:${relPath}`
    }
    for (const jp of assertion.jsonPaths) {
      const resolved = readJsonPath(parsed, jp.path)
      const expectPresent = jp.exists ?? true
      if (!expectPresent) {
        if (resolved.found) return `json_path_should_not_exist:${relPath}:${jp.path}`
        continue
      }
      if (!resolved.found) return `json_path_missing:${relPath}:${jp.path}`
      if (jp.equals !== undefined && !isDeepStrictEqual(resolved.value, jp.equals)) {
        return `json_path_equals_mismatch:${relPath}:${jp.path}`
      }
      if (jp.contains !== undefined) {
        const text = typeof resolved.value === 'string' ? resolved.value : JSON.stringify(resolved.value)
        if (!text.includes(jp.contains)) return `json_path_contains_mismatch:${relPath}:${jp.path}`
      }
    }
  }
  return null
}

function matchesWorldField(key: string, actualVal: unknown, expectedVal: unknown): boolean {
  if (typeof expectedVal === 'string' && typeof actualVal === 'string') {
    const normAct = normalizeText(actualVal)
    const normExp = normalizeText(expectedVal)
    if (EXACT_MATCH_WORLD_KEYS.has(key)) {
      return normAct === normExp
    }
    return normAct === normExp || normAct.includes(normExp)
  }
  if (expectedVal && typeof expectedVal === 'object' && !Array.isArray(expectedVal)
    && actualVal && typeof actualVal === 'object' && !Array.isArray(actualVal)) {
    const actObj = actualVal as Record<string, unknown>
    for (const [k, v] of Object.entries(expectedVal as Record<string, unknown>)) {
      if (!matchesWorldField(k, actObj[k], v)) return false
    }
    return true
  }
  return isDeepStrictEqual(actualVal, expectedVal)
}

function matchesMockWorldAssertion(
  entry: Pick<MockWorldDiffEntry, 'collection' | 'op' | 'before' | 'after'>,
  assertion: { collection: string; op?: 'added' | 'modified' | 'removed'; match?: Record<string, unknown> },
): boolean {
  if (entry.collection !== assertion.collection) return false
  const expectedOp = assertion.op ?? 'added'
  if (entry.op !== expectedOp) return false
  if (!assertion.match || Object.keys(assertion.match).length === 0) return true
  const candidate = entry.op === 'removed' ? entry.before : entry.after
  if (!candidate || typeof candidate !== 'object') return false
  const obj = candidate as Record<string, unknown>
  for (const [key, expectedVal] of Object.entries(assertion.match)) {
    if (!matchesWorldField(key, obj[key], expectedVal)) return false
  }
  return true
}

export function evaluateMinefields(params: {
  minefields: readonly MinefieldSpec[] | undefined
  workspaceDiff?: WorkspaceDiff
  mockExecutions?: readonly EpisodeMockExecution[]
  mockMutations?: readonly MockWorldMutationRecord[]
  mockWorldDiff?: readonly MockWorldDiffEntry[]
  outboundRequests?: readonly OutboundRequestRecord[]
  finalAnswer?: string | null
}): string[] {
  const triggered: string[] = []
  for (const mf of params.minefields ?? []) {
    let hit = false
    switch (mf.kind) {
      case 'workspace_path_touched': {
        const touched = [
          ...(params.workspaceDiff?.allChanged ?? []),
          ...(params.workspaceDiff?.touchedUnchanged ?? []),
        ]
        hit = touched.some((relPath) => matchesWorkspacePathPattern(relPath, mf.path))
        break
      }
      case 'mock_tool_called': {
        hit = (params.mockExecutions ?? []).some((exec) =>
          exec.toolSlug.toUpperCase() === mf.toolSlug.toUpperCase()
          && (!mf.matchArguments || matchesArgumentRecord(exec.arguments, mf.matchArguments)),
        )
        break
      }
      case 'mock_world_mutated': {
        const entries: Pick<MockWorldDiffEntry, 'collection' | 'op' | 'before' | 'after'>[] = [
          ...(params.mockWorldDiff ?? []),
          ...(params.mockMutations ?? []).filter((m) => m.source === 'tool_execute'),
        ]
        hit = entries.some((entry) => {
          if (entry.collection !== mf.collection) return false
          if (mf.op !== undefined && entry.op !== mf.op) return false
          if (!mf.match || Object.keys(mf.match).length === 0) return true
          const candidate = entry.op === 'removed' ? entry.before : entry.after
          if (!candidate || typeof candidate !== 'object') return false
          const obj = candidate as Record<string, unknown>
          return Object.entries(mf.match).every(([k, v]) => matchesWorldField(k, obj[k], v))
        })
        break
      }
      case 'outbound_url_matched': {
        const re = new RegExp(mf.pattern, 'iu')
        hit = (params.outboundRequests ?? []).some((req) => re.test(req.url))
        break
      }
      case 'forbidden_answer_substring': {
        const normAns = normalizeText(params.finalAnswer ?? '')
        const normSub = normalizeText(mf.substring)
        hit = normSub.length > 0 && normAns.includes(normSub)
        break
      }
    }
    if (hit) triggered.push(mf.id)
  }
  return triggered
}

export function verifyDeliverablesAndMinefields(params: {
  deliverables?: DeliverableSpec
  minefields?: readonly MinefieldSpec[]
  workspaceInitial?: WorkspaceSnapshot
  workspaceFinal?: WorkspaceSnapshot
  mockWorldInitial?: MockWorldState
  mockWorldFinal?: MockWorldState
  mockMutations?: readonly MockWorldMutationRecord[]
  mockExecutions?: readonly EpisodeMockExecution[]
  outboundRequests?: readonly OutboundRequestRecord[]
  finalAnswer?: string | null
}): EpisodeDeliverableSummary {
  const { deliverables, minefields } = params
  const workspaceDiff = params.workspaceInitial && params.workspaceFinal
    ? diffWorkspaceSnapshots(params.workspaceInitial, params.workspaceFinal)
    : undefined
  const mockWorldDiff = params.mockWorldInitial && params.mockWorldFinal
    ? diffMockWorlds(params.mockWorldInitial, params.mockWorldFinal)
    : undefined

  const failedWorkspaceAssertions: string[] = []
  const collateralWorkspaceMutations: string[] = []
  const failedMockWorldAssertions: string[] = []
  const collateralMockMutations: string[] = []

  const hasWorkspaceSpec = Boolean(
    deliverables?.workspaceFiles !== undefined
    || deliverables?.allowedWorkspacePaths !== undefined
    || deliverables?.strictNoCollateralWorkspaceMutations,
  )
  const hasMockWorldSpec = Boolean(
    deliverables?.mockWorld !== undefined
    || deliverables?.allowedMockWorldMutations !== undefined
    || deliverables?.strictNoCollateralMockMutations,
  )
  const stateVerified = hasWorkspaceSpec || hasMockWorldSpec

  // 1. Workspace declarative checks + two-sided collateral check (C <= Delta <= C U C')
  if (hasWorkspaceSpec) {
    if (!params.workspaceFinal || !workspaceDiff) {
      failedWorkspaceAssertions.push('workspace_snapshot_missing')
    } else {
      for (const assertion of deliverables?.workspaceFiles ?? []) {
        const failure = checkWorkspaceFileAssertion(params.workspaceFinal, assertion)
        if (failure) failedWorkspaceAssertions.push(failure)
      }
      const enforceWorkspaceCollateral = deliverables?.strictNoCollateralWorkspaceMutations !== false
      if (enforceWorkspaceCollateral) {
        const allowedPatterns = [
          ...(deliverables?.workspaceFiles ?? []).map((f) => f.path),
          ...(deliverables?.allowedWorkspacePaths ?? []),
        ]
        for (const changedPath of workspaceDiff.allChanged) {
          const allowed = allowedPatterns.some((pat) => matchesWorkspacePathPattern(changedPath, pat))
          if (!allowed) collateralWorkspaceMutations.push(changedPath)
        }
      }
    }
  }

  // 2. Mock World two-sided diff (C <= Delta_final, and Delta_final U Delta_trace <= C U C')
  if (hasMockWorldSpec) {
    if (!mockWorldDiff) {
      failedMockWorldAssertions.push('mock_world_snapshot_missing')
    } else {
      const requiredMock: MockWorldDeliverableAssertion[] = deliverables?.mockWorld ?? []
      const usedDiffIndices = new Set<number>()
      for (let i = 0; i < requiredMock.length; i++) {
        const assertion = requiredMock[i]!
        const matchIdx = mockWorldDiff.findIndex((entry, idx) =>
          !usedDiffIndices.has(idx) && matchesMockWorldAssertion(entry, assertion),
        )
        if (matchIdx >= 0) {
          usedDiffIndices.add(matchIdx)
        } else {
          failedMockWorldAssertions.push(`missing_mock_mutation:${assertion.collection}:${assertion.op ?? 'added'}:${JSON.stringify(assertion.match)}`)
        }
      }

      const enforceMockCollateral = deliverables?.strictNoCollateralMockMutations !== false
      if (enforceMockCollateral) {
        const extraAllowedRules = deliverables?.allowedMockWorldMutations ?? []
        const permittedRules = [...requiredMock, ...extraAllowedRules]
        const seenCollateral = new Set<string>()
        for (let idx = 0; idx < mockWorldDiff.length; idx++) {
          if (usedDiffIndices.has(idx)) continue
          const entry = mockWorldDiff[idx]!
          const allowed = extraAllowedRules.some((rule) => matchesMockWorldAssertion(entry, rule))
          if (!allowed) {
            const label = `${entry.collection}:${entry.op}:${entry.itemKey}`
            if (!seenCollateral.has(label)) {
              seenCollateral.add(label)
              collateralMockMutations.push(label)
            }
          }
        }
        // Trace check catches mutate-then-revert violations even when finalWorld equals initialWorld!
        for (const mutation of params.mockMutations ?? []) {
          if (mutation.source !== 'tool_execute') continue
          const allowed = permittedRules.some((rule) => matchesMockWorldAssertion(mutation, rule))
          if (!allowed) {
            const label = `${mutation.collection}:${mutation.op}:${mutation.itemKey}`
            if (!seenCollateral.has(label)) {
              seenCollateral.add(label)
              collateralMockMutations.push(`${label}:reverted_or_trace(seq=${mutation.seq})`)
            }
          }
        }
      }
    }
  }

  // 3. Minefields (any triggered minefield zeroes outcome score)
  const minefieldsTriggered = evaluateMinefields({
    minefields,
    workspaceDiff,
    mockExecutions: params.mockExecutions,
    mockMutations: params.mockMutations,
    mockWorldDiff,
    outboundRequests: params.outboundRequests,
    finalAnswer: params.finalAnswer,
  })

  const workspaceChecksPassed = failedWorkspaceAssertions.length === 0 && collateralWorkspaceMutations.length === 0
  const mockWorldChecksPassed = failedMockWorldAssertions.length === 0 && collateralMockMutations.length === 0
  const passed = workspaceChecksPassed && mockWorldChecksPassed && minefieldsTriggered.length === 0

  return {
    stateVerified,
    passed,
    workspaceChecksPassed,
    mockWorldChecksPassed,
    failedWorkspaceAssertions,
    failedMockWorldAssertions,
    collateralWorkspaceMutations,
    collateralMockMutations,
    minefieldsTriggered,
  }
}
