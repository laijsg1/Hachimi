import { createHash, createHmac, randomBytes } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { connectors, memoryCategories } from '../contracts/targets.ts'
import type { Connector, MemoryCategory } from '../contracts/targets.ts'
import { assertPrivateSafe } from './privacy.ts'
import { putJSON, repository } from './storage.ts'

export type EntityKind = 'person' | 'org' | 'domain' | 'email' | 'phone' | 'ip' | 'repo_owner' | 'path'

export type ScrubState = {
  version: 1
  salt: string
  timeOffsetMs: number
}

export type EntityMapFile = {
  version: 1
  entries: Record<string, { kind: EntityKind; pseudonym: string; createdAt: string }>
}

export type BlocklistEntry = {
  id: string
  term: string
  replacement: string
  addedAt: string
  wordBoundary?: boolean
}

export type PersonalBlocklistFile = {
  version: 1
  entries: BlocklistEntry[]
}

export type RawRecordInput = {
  sourceRecordId: string
  connector: Connector
  subject: string
  snippet?: string
  body: string
  recordedAt: string
  sender?: string
  senderName?: string
  direction?: 'inbound' | 'outbound'
  thread?: string
  repository?: string
  private?: boolean
  sourceKind?: 'github_star' | 'github_own_repo' | 'github_issue'
  timeUnknown?: boolean
  listRank?: number
  repoUpdatedAt?: string
  driveFormat?: 'docs' | 'slides' | 'sheets' | 'docx' | 'pptx' | 'xlsx' | 'pdf' | 'text'
  starred?: boolean
  modifiedByMe?: boolean
  viewedRecently?: boolean
  emptySnippet?: boolean
  isPromoOrOtp?: boolean
}

export type RawConversationTurn = {
  role: 'user' | 'assistant' | 'tool' | 'subsession'
  text: string
  timestamp?: string
}

export type RawConversationInput = {
  sourceConversationId: string
  painPointTags?: string[]
  turns: RawConversationTurn[]
  activeMemory?: { id: string; category: MemoryCategory; factKey: string; content: string }[]
  credentials?: string[]
}

export type RawBatchInput = {
  batchId: string
  ownGithubOwners?: string[]
  knownEntities?: {
    persons?: string[]
    orgs?: string[]
    domains?: string[]
  }
  records?: RawRecordInput[]
  conversations?: RawConversationInput[]
}

export type ScrubbedRecord = {
  recordId: string
  connector: Connector
  subject: string
  snippet?: string
  body: string
  recordedAt: string
  sender?: string
  direction?: 'inbound' | 'outbound'
  thread?: string
  repository?: string
  private?: boolean
  sourceKind?: 'github_star' | 'github_own_repo' | 'github_issue'
  timeUnknown?: boolean
  listRank?: number
  repoUpdatedAt?: string
  driveFormat?: 'docs' | 'slides' | 'sheets' | 'docx' | 'pptx' | 'xlsx' | 'pdf' | 'text'
  starred?: boolean
  modifiedByMe?: boolean
  viewedRecently?: boolean
  emptySnippet?: boolean
  isPromoOrOtp: boolean
}

export type ScrubbedExternalBatch = {
  candidateId: string
  kind: 'external_batch'
  batchId: string
  createdAt: string
  contentHash: string
  pseudonyms: string[]
  records: ScrubbedRecord[]
  promoRecordIds: string[]
}

export type ScrubbedConversationReplay = {
  candidateId: string
  kind: 'conversation_replay'
  batchId: string
  createdAt: string
  contentHash: string
  pseudonyms: string[]
  painPointTags: string[]
  turns: RawConversationTurn[]
  activeMemory: { id: string; category: MemoryCategory; factKey: string; content: string }[]
}

export type ScrubbedCandidate = ScrubbedExternalBatch | ScrubbedConversationReplay
export type ScrubbedCandidateInput =
  | (Omit<ScrubbedExternalBatch, 'contentHash'> & { contentHash?: string })
  | (Omit<ScrubbedConversationReplay, 'contentHash'> & { contentHash?: string })

export type CandidatesScrubbedFile = {
  version: 1
  updatedAt: string
  candidates: ScrubbedCandidate[]
}

export type SemanticRewriter = (context: {
  candidate: ScrubbedCandidate
  lockedPseudonyms: string[]
}) => Promise<ScrubbedCandidate>

export type BlocklistRescrubResult = {
  blocklist: PersonalBlocklistFile
  candidates: ScrubbedCandidate[]
  affectedCandidateIds: string[]
  affectedRecordIds: string[]
  markedNeedsReviewIds: string[]
}

const scrubStateSchema = z.strictObject({
  version: z.literal(1),
  salt: z.string().regex(/^[a-f0-9]{64}$/u),
  timeOffsetMs: z.number().finite(),
})

const entityMapSchema = z.strictObject({
  version: z.literal(1),
  entries: z.record(
    z.string(),
    z.strictObject({
      kind: z.enum(['person', 'org', 'domain', 'email', 'phone', 'ip', 'repo_owner', 'path']),
      pseudonym: z.string().min(1),
      createdAt: z.string(),
    }),
  ),
})

const blocklistSchema = z.strictObject({
  version: z.literal(1),
  entries: z.array(z.strictObject({
    id: z.string().min(1),
    term: z.string().min(1),
    replacement: z.string().min(1),
    addedAt: z.string(),
    wordBoundary: z.boolean().optional(),
  })),
})

export const scrubbedCandidatesFileSchema = z.strictObject({
  version: z.literal(1),
  updatedAt: z.string(),
  candidates: z.array(z.discriminatedUnion('kind', [
    z.strictObject({
      candidateId: z.string().regex(/^[a-z0-9][a-z0-9_-]+$/u),
      kind: z.literal('external_batch'),
      batchId: z.string().min(1),
      createdAt: z.string(),
      contentHash: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
      pseudonyms: z.array(z.string()),
      records: z.array(z.strictObject({
        recordId: z.string().regex(/^[a-z0-9][a-z0-9_-]+$/u),
        connector: z.enum(connectors),
        subject: z.string(),
        snippet: z.string().optional(),
        body: z.string(),
        recordedAt: z.string(),
        sender: z.string().optional(),
        direction: z.enum(['inbound', 'outbound']).optional(),
        thread: z.string().optional(),
        repository: z.string().optional(),
        private: z.boolean().optional(),
        sourceKind: z.enum(['github_star', 'github_own_repo', 'github_issue']).optional(),
        timeUnknown: z.boolean().optional(),
        listRank: z.int().positive().optional(),
        repoUpdatedAt: z.string().optional(),
        driveFormat: z.enum(['docs', 'slides', 'sheets', 'docx', 'pptx', 'xlsx', 'pdf', 'text']).optional(),
        starred: z.boolean().optional(),
        modifiedByMe: z.boolean().optional(),
        viewedRecently: z.boolean().optional(),
        emptySnippet: z.boolean().optional(),
        isPromoOrOtp: z.boolean(),
      })),
      promoRecordIds: z.array(z.string()),
    }),
    z.strictObject({
      candidateId: z.string().regex(/^[a-z0-9][a-z0-9_-]+$/u),
      kind: z.literal('conversation_replay'),
      batchId: z.string().min(1),
      createdAt: z.string(),
      contentHash: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
      pseudonyms: z.array(z.string()),
      painPointTags: z.array(z.string()),
      turns: z.array(z.strictObject({
        role: z.enum(['user', 'assistant', 'tool', 'subsession']),
        text: z.string(),
        timestamp: z.string().optional(),
      })),
      activeMemory: z.array(z.strictObject({
        id: z.string(),
        category: z.enum(memoryCategories),
        factKey: z.string(),
        content: z.string(),
      })),
    }),
  ])),
})

export function defaultInnerEvalRoot() {
  return process.env.HACHIMI_EVAL_DIR ?? join(homedir(), '.hachimi-evals')
}

export function defaultRawStagingDir(root = defaultInnerEvalRoot()) {
  return join(root, 'raw-staging')
}

export function defaultInnerDir(root = defaultInnerEvalRoot()) {
  return join(root, 'inner')
}

export async function ensureOutsideRepoDir(dirPath: string): Promise<string> {
  const resolved = resolve(dirPath)
  let ancestor = resolved
  for (;;) {
    try {
      await lstat(ancestor)
      break
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      ancestor = dirname(ancestor)
    }
  }
  const canonical = resolve(await realpath(ancestor), relative(ancestor, resolved))
  const fromRepo = relative(await realpath(repository), canonical)
  if (fromRepo === '' || (!isAbsolute(fromRepo) && !fromRepo.startsWith('..' + sep) && fromRepo !== '..') ||
    canonical.split(sep).includes('test-results')) {
    throw new Error('Inner eval directories must stay strictly outside the repository and test-results: ' + canonical)
  }
  await mkdir(canonical, { recursive: true, mode: 0o700 })
  await chmod(canonical, 0o700)
  if (await realpath(canonical) !== canonical) {
    throw new Error('Inner eval directory must not be a symbolic link: ' + canonical)
  }
  return canonical
}

export function hmacSha256(salt: string, value: string): string {
  return createHmac('sha256', salt).update(value).digest('hex')
}

export function normalizeForHmac(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase()
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

export function multiDecodeUri(text: string): string {
  let current = text
  for (let i = 0; i < 3; i++) {
    const next = current.replace(/(?:%[\da-f]{2})+/giu, (part) => {
      try { return decodeURIComponent(part) } catch { return part }
    })
    if (next === current) break
    current = next
  }
  return current
}

export function normalizeAndDecodeVariants(text: string): string[] {
  const variants = new Set<string>([text, text.normalize('NFKC')])
  let current = text
  for (let i = 0; i < 3; i++) {
    const unescaped = current
      .replace(/\\u([\da-f]{4})/giu, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
      .replace(/(?:%[\da-f]{2})+/giu, (part) => {
        try { return decodeURIComponent(part) } catch { return part }
      })
    const nfkc = unescaped.normalize('NFKC')
    variants.add(unescaped)
    variants.add(nfkc)
    if (nfkc === current) break
    current = nfkc
  }
  return [...variants]
}

function shouldUseAsciiWordBoundary(term: string, explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit
  return /^[A-Za-z]{1,4}$/u.test(term.normalize('NFKC').trim())
}

function buildTermMatchRegex(term: string, wordBoundary: boolean): RegExp {
  const escaped = escapeRegExp(term.normalize('NFKC').trim())
  return wordBoundary
    ? new RegExp(`(?<![A-Za-z])${escaped}(?![A-Za-z])`, 'iu')
    : new RegExp(escaped, 'iu')
}

export function findBlocklistHits(text: string, terms: readonly string[]): string[] {
  if (!terms.length) return []
  const loweredVariants = normalizeAndDecodeVariants(text).flatMap((variant) => {
    const norm = variant.normalize('NFKC').toLowerCase()
    return [norm, norm.replace(/\s+/gu, ' ')]
  })
  const hits: string[] = []
  for (const rawTerm of terms) {
    const term = rawTerm.normalize('NFKC').trim().toLowerCase()
    if (!term) continue
    const boundary = shouldUseAsciiWordBoundary(term)
    if (boundary) {
      const re = buildTermMatchRegex(term, true)
      if (loweredVariants.some((variant) => re.test(variant))) hits.push(rawTerm)
    } else if (loweredVariants.some((variant) => variant.includes(term))) {
      hits.push(rawTerm)
    }
  }
  return hits
}

const STRUCTURAL_ENUM_KEYS = new Set([
  'kind', 'connector', 'sourceKind', 'role', 'category', 'driveFormat', 'direction',
  'candidateId', 'recordId', 'thread', 'batchId', 'contentHash', 'createdAt', 'recordedAt', 'repoUpdatedAt',
  'timestamp', 'promoRecordIds', 'painPointTags', 'id', 'suite', 'tier', 'network', 'status',
])

function collectScannableText(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    if (value) out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectScannableText(item, out)
    return
  }
  if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      if (STRUCTURAL_ENUM_KEYS.has(key)) continue
      collectScannableText(entry, out)
    }
  }
}

export function assertInnerPrivacySafe(payload: unknown, blocklistTerms: readonly string[]) {
  const textToScan = typeof payload === 'string'
    ? payload
    : (() => {
      const parts: string[] = []
      collectScannableText(payload, parts)
      return parts.join('\n')
    })()
  const substringSentinels = blocklistTerms.filter((term) => !shouldUseAsciiWordBoundary(term))
  for (const variant of normalizeAndDecodeVariants(textToScan)) {
    assertPrivateSafe(variant, substringSentinels)
  }
  const extraHits = findBlocklistHits(textToScan, blocklistTerms)
  if (extraHits.length) {
    throw new Error('PRIVACY_SCAN_FAILED: blocklist term matched (' + extraHits.length + ' hits)')
  }
}

export function computeCandidateContentHash(candidate: ScrubbedCandidateInput): string {
  const canonical = candidate.kind === 'external_batch'
    ? { kind: candidate.kind, records: candidate.records, promoRecordIds: candidate.promoRecordIds }
    : { kind: candidate.kind, painPointTags: candidate.painPointTags, turns: candidate.turns, activeMemory: candidate.activeMemory }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

export function parseScrubbedCandidatesFile(raw: unknown): CandidatesScrubbedFile {
  const parsed = scrubbedCandidatesFileSchema.parse(raw)
  return {
    ...parsed,
    candidates: parsed.candidates.map((cand) => ({
      ...cand,
      contentHash: cand.contentHash ?? computeCandidateContentHash(cand),
    })),
  }
}

export async function readOptionalJson(path: string): Promise<unknown | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
    throw error
  }
}

export async function loadOrCreateScrubState(rawStagingDir: string, defaultOffsetMs?: number): Promise<ScrubState> {
  const dir = await ensureOutsideRepoDir(rawStagingDir)
  const filePath = join(dir, 'scrub-state.json')
  const existing = await readOptionalJson(filePath)
  if (existing !== null) return scrubStateSchema.parse(existing)
  const salt = randomBytes(32).toString('hex')
  const offsetDays = 14 + (randomBytes(1)[0]! % 28)
  const state: ScrubState = {
    version: 1,
    salt,
    timeOffsetMs: defaultOffsetMs ?? -(offsetDays * 86_400_000 + 3 * 3_600_000),
  }
  await putJSON(filePath, state)
  return state
}

export async function loadOrCreateEntityMap(rawStagingDir: string): Promise<EntityMapFile> {
  const dir = await ensureOutsideRepoDir(rawStagingDir)
  const filePath = join(dir, 'entity-map.json')
  const existing = await readOptionalJson(filePath)
  if (existing !== null) return entityMapSchema.parse(existing)
  const empty: EntityMapFile = { version: 1, entries: {} }
  await putJSON(filePath, empty)
  return empty
}

export async function loadPersonalBlocklist(rawStagingDir: string): Promise<PersonalBlocklistFile> {
  const dir = await ensureOutsideRepoDir(rawStagingDir)
  const filePath = join(dir, 'personal-blocklist.json')
  const existing = await readOptionalJson(filePath)
  if (existing !== null) return blocklistSchema.parse(existing)
  const empty: PersonalBlocklistFile = { version: 1, entries: [] }
  await putJSON(filePath, empty)
  return empty
}

const AUTOMATED_SENDER_LOCAL_RE = /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|notifications?|mailer[-_.]?daemon|bounces?|automated|newsletter|billing|support|updates?|alerts?|security|info|hello|team|admin|postmaster|reply|noreply\+.+)$/iu
const PUBLIC_PLATFORM_SENDERS = new Set([
  'github', 'google', 'google drive', 'google calendar', 'google docs', 'google cloud',
  'gmail', 'slack', 'notion', 'linear', 'outlook', 'microsoft', 'confluence', 'atlassian',
  'todoist', 'apple', 'icloud', 'amazon', 'aws', 'cloudflare', 'vercel', 'netlify',
  'openai', 'anthropic', 'claude', 'gemini', 'stripe', 'discord', 'npm', 'docker',
  'figma', 'youtube', 'x', 'twitter', 'linkedin', 'reddit', 'hacker news', 'arxiv',
])

export function extractSenderDisplayNames(sender: string): string[] {
  const names: string[] = []
  for (const match of sender.matchAll(/([^<>,;\r\n]+?)\s*<([^<>@\s]+)@[^<>@\s]+>/gu)) {
    const cleaned = match[1]?.trim().replace(/^["']+|["']+$/gu, '').trim()
    const localPart = match[2]?.trim() ?? ''
    if (!cleaned || cleaned.length < 2 || cleaned.includes('@')) continue
    if (AUTOMATED_SENDER_LOCAL_RE.test(localPart)) continue
    if (PUBLIC_PLATFORM_SENDERS.has(cleaned.normalize('NFKC').toLowerCase())) continue
    names.push(cleaned)
  }
  return names
}

function buildTermPattern(term: string, wordBoundary: boolean): RegExp {
  const normalized = term.normalize('NFKC').trim()
  const escaped = escapeRegExp(normalized)
  if (wordBoundary) {
    return new RegExp(`(?<![A-Za-z])${escaped}(?![A-Za-z])`, 'giu')
  }
  const encoded = escapeRegExp(encodeURIComponent(normalized))
  const patterns = encoded !== escaped ? [escaped, encoded] : [escaped]
  return new RegExp(patterns.join('|'), 'giu')
}

function replaceNfkcCaseInsensitive(text: string, term: string, replacement: string, wordBoundary = false): string {
  const normTerm = term.normalize('NFKC').toLowerCase()
  if (!normTerm) return text
  const chars = [...text]
  let normStr = ''
  const normToOrigStart: number[] = []
  const normToOrigEnd: number[] = []
  let origOffset = 0
  for (const ch of chars) {
    const endOffset = origOffset + ch.length
    const normCh = ch.normalize('NFKC').toLowerCase()
    for (let i = 0; i < normCh.length; i++) {
      normStr += normCh[i]
      normToOrigStart.push(origOffset)
      normToOrigEnd.push(endOffset)
    }
    origOffset = endOffset
  }
  const ranges: [number, number][] = []
  let pos = 0
  while (pos <= normStr.length - normTerm.length) {
    const idx = normStr.indexOf(normTerm, pos)
    if (idx === -1) break
    const prevOk = !wordBoundary || idx === 0 || !/[a-z]/u.test(normStr[idx - 1]!)
    const nextIdx = idx + normTerm.length
    const nextOk = !wordBoundary || nextIdx >= normStr.length || !/[a-z]/u.test(normStr[nextIdx]!)
    if (!prevOk || !nextOk) {
      pos = idx + 1
      continue
    }
    const start = normToOrigStart[idx]!
    const end = normToOrigEnd[nextIdx - 1]!
    ranges.push([start, end])
    pos = nextIdx
  }
  if (!ranges.length) return text
  let out = ''
  let cursor = 0
  for (const [start, end] of ranges) {
    if (start < cursor) continue
    out += text.slice(cursor, start) + replacement
    cursor = end
  }
  return out + text.slice(cursor)
}

export function replaceBlocklistTerms(text: string, entries: readonly BlocklistEntry[]): { text: string; changed: boolean } {
  let out = text
  let changed = false
  for (const entry of [...entries].sort((a, b) => b.term.length - a.term.length)) {
    const boundary = shouldUseAsciiWordBoundary(entry.term, entry.wordBoundary)
    const re = buildTermPattern(entry.term, boundary)
    let next = out.replace(re, entry.replacement)
    next = replaceNfkcCaseInsensitive(next, entry.term, entry.replacement, boundary)
    next = next.replace(/(?:[^\s"'`<>]*%[\da-f]{2}[^\s"'`<>]*)/giu, (segment) => {
      const decoded = multiDecodeUri(segment)
      if (!findBlocklistHits(decoded, [entry.term]).length) return segment
      return replaceNfkcCaseInsensitive(decoded.replace(re, entry.replacement), entry.term, entry.replacement, boundary)
    })
    if (next !== out) {
      changed = true
      out = next
    }
  }
  return { text: out, changed }
}
