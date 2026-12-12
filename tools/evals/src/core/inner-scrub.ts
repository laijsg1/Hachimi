import { join } from 'node:path'
import { privacyIssues } from './privacy.ts'
import { putJSON } from './storage.ts'
import {
  assertInnerPrivacySafe,
  computeCandidateContentHash,
  defaultInnerDir,
  defaultRawStagingDir,
  ensureOutsideRepoDir,
  escapeRegExp,
  extractSenderDisplayNames,
  hmacSha256,
  loadOrCreateEntityMap,
  loadOrCreateScrubState,
  loadPersonalBlocklist,
  normalizeForHmac,
  parseScrubbedCandidatesFile,
  readOptionalJson,
  replaceBlocklistTerms,
} from './inner-scrub-privacy.ts'
import type {
  BlocklistEntry,
  BlocklistRescrubResult,
  CandidatesScrubbedFile,
  EntityKind,
  EntityMapFile,
  RawBatchInput,
  RawRecordInput,
  ScrubState,
  ScrubbedCandidate,
  ScrubbedRecord,
  SemanticRewriter,
} from './inner-scrub-privacy.ts'

export * from './inner-scrub-privacy.ts'

const PERSON_FIRST_NAMES = [
  'Alex', 'Jordan', 'Sam', 'Taylor', 'Morgan', 'Casey', 'Riley', 'Jamie',
  'Avery', 'Quinn', 'Drew', 'Cameron', 'Skyler', 'Rowan', 'Parker', 'Reese',
] as const
const PERSON_LAST_NAMES = [
  'Lin', 'Chen', 'Patel', 'Wu', 'Park', 'Kim', 'Zhao', 'Zhou',
  'Brooks', 'Reed', 'Hayes', 'Cole', 'Shaw', 'Grant', 'Lane', 'Kerr',
] as const
const CODE_NAMES = [
  'aurora', 'cedar', 'pine', 'amber', 'maple', 'river', 'summit', 'harbor',
  'quartz', 'meadow', 'canyon', 'cobalt', 'lantern', 'zephyr', 'ridge', 'grove',
] as const

function generatePseudonym(kind: EntityKind, digestHex: string, existingPseudonyms: Set<string>): string {
  const a = Number.parseInt(digestHex.slice(0, 4), 16)
  const b = Number.parseInt(digestHex.slice(4, 8), 16)
  const tag = digestHex.slice(8, 12)
  const ensureUnique = (base: string, buildWithTag: (suffix: string) => string) => {
    if (!existingPseudonyms.has(base)) return base
    const candidate = buildWithTag(tag)
    if (!existingPseudonyms.has(candidate)) return candidate
    let counter = 2
    while (existingPseudonyms.has(buildWithTag(`${tag}${counter}`))) counter++
    return buildWithTag(`${tag}${counter}`)
  }

  switch (kind) {
    case 'person': {
      const first = PERSON_FIRST_NAMES[a % PERSON_FIRST_NAMES.length]!
      const last = PERSON_LAST_NAMES[b % PERSON_LAST_NAMES.length]!
      return ensureUnique(`${first} ${last}`, (suffix) => `${first} ${last}-${suffix}`)
    }
    case 'org': {
      const word1 = CODE_NAMES[a % CODE_NAMES.length]!
      const word2 = CODE_NAMES[(b + 3) % CODE_NAMES.length]!
      const title = word1[0]!.toUpperCase() + word1.slice(1) + '-' + word2[0]!.toUpperCase() + word2.slice(1)
      return ensureUnique(title, (suffix) => `${title}-${suffix}`)
    }
    case 'domain': {
      const word = CODE_NAMES[a % CODE_NAMES.length]!
      return ensureUnique(`${word}-${tag.slice(0, 3)}.example.test`, (suffix) => `${word}-${suffix}.example.test`)
    }
    case 'email': {
      const handle = `${PERSON_FIRST_NAMES[a % PERSON_FIRST_NAMES.length]!.toLowerCase()}.${PERSON_LAST_NAMES[b % PERSON_LAST_NAMES.length]!.toLowerCase()}`
      const org = CODE_NAMES[(a + b) % CODE_NAMES.length]!
      return ensureUnique(`${handle}@${org}.example.test`, (suffix) => `${handle}.${suffix}@${org}.example.test`)
    }
    case 'repo_owner': {
      const word = CODE_NAMES[a % CODE_NAMES.length]!
      return ensureUnique(`dev-${word}-${tag.slice(0, 3)}`, (suffix) => `dev-${word}-${suffix}`)
    }
    case 'phone': {
      const mid = String(a % 100).padStart(2, '0')
      const tail = String(b % 10_000).padStart(4, '0')
      return ensureUnique(`+1-555-01${mid}-${tail}`, (suffix) => `+1-555-01${mid}-${suffix.slice(0, 4)}`)
    }
    case 'ip': {
      const octet = (a % 253) + 1
      return `203.0.113.${octet}`
    }
    case 'path': {
      const word = CODE_NAMES[a % CODE_NAMES.length]!
      return `~/example/${word}-${tag}`
    }
  }
}

class EntityPseudonymizer {
  private readonly state: ScrubState
  private readonly entityMap: EntityMapFile
  private readonly usedPseudonyms: Set<string>
  constructor(state: ScrubState, entityMap: EntityMapFile) {
    this.state = state
    this.entityMap = entityMap
    this.usedPseudonyms = new Set(Object.values(entityMap.entries).map((entry) => entry.pseudonym))
  }

  resolve(kind: EntityKind, realValue: string): string {
    const normalized = normalizeForHmac(realValue)
    const key = hmacSha256(this.state.salt, `${kind}:${normalized}`)
    const existing = this.entityMap.entries[key]
    if (existing) return existing.pseudonym
    const pseudonym = generatePseudonym(kind, key, this.usedPseudonyms)
    this.usedPseudonyms.add(pseudonym)
    this.entityMap.entries[key] = {
      kind,
      pseudonym,
      createdAt: new Date(Date.now() + this.state.timeOffsetMs).toISOString(),
    }
    return pseudonym
  }

  stableId(prefix: string, sourceId: string): string {
    return `${prefix}-${hmacSha256(this.state.salt, `${prefix}:${sourceId}`).slice(0, 24)}`
  }

  shiftIso(iso: string): string {
    const ms = Date.parse(iso)
    if (Number.isNaN(ms)) return iso
    return new Date(ms + this.state.timeOffsetMs).toISOString()
  }
}

const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gu
const SECRET_TOKEN_RE = /\b(?:ghp_[\w]{20,}|github_pat_[\w]{20,}|AIza[\w-]{30,}|sk-[\w-]{24,}|xox[baprs]-[\w-]{10,}|AKIA[A-Z\d]{16})\b/gu
const BEARER_RE = /\bBearer\s+[\w.+/=-]{8,}/giu
const COOKIE_HEADER_RE = /^((?:Cookie|Set-Cookie)\s*:\s*).+$/gimu
const OAUTH_PARAM_RE = /([?&](?:access_token|refresh_token|id_token|oauth_token|client_secret|client_id|code|state|token|sig|signature|auth|api_key|key)=)([^&\s#"']+)/giu
const UNIX_USER_PATH_RE = /\/(?:Users|home)\/[^/\s"'`<>]+(\/[^\s"'`<>]*)?/giu
const UNIX_TEMP_PATH_RE = /\/(?:private\/var|tmp)(?:\/[^\s"'`<>]*)?/giu
const WIN_USER_PATH_RE = /[A-Z]:\\+Users\\+[^\\\s"'`<>]+(\\[^\s"'`<>]*)?/giu
const EMAIL_RE = /[\w.+-]+@([\w-]+(?:\.[\w-]+)+)/gu
const IPV4_RE = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/gu
const PHONE_RE = /(?:\+\d{1,3}[\s.-]?(?:\(\d{2,4}\)|\d{2,4})[\s.-]?\d{3,4}[\s.-]?\d{4}\b|\b(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}\b|\b1[3-9]\d{9}\b)/gu

function sanitizePathTail(tail: string): string {
  return tail
    .replaceAll('\\', '/')
    .replace(/\/(?:Users|home|private\/var|tmp)\//giu, '/dir/')
}

function isPromoOrOtpRecord(record: RawRecordInput): boolean {
  if (record.isPromoOrOtp !== undefined) return record.isPromoOrOtp
  const combined = `${record.subject}\n${record.snippet ?? ''}\n${record.body}`
  return /\b(?:one-time\s+(?:password|code)|verification\s+code|otp|2fa\s+code|unsubscribe|promotional\s+offer|% off)\b/iu.test(combined)
}

function scrubTextStage1(
  input: string,
  pseudo: EntityPseudonymizer,
  options: {
    ownGithubOwners: readonly string[]
    knownPersons: readonly string[]
    knownOrgs: readonly string[]
    knownDomains: readonly string[]
    blocklist: readonly BlocklistEntry[]
  },
  generatedPseudonyms: Set<string>,
): string {
  let out = input.normalize('NFKC')

  // 1. Credentials, keys, Bearer tokens, cookies, OAuth params
  out = out
    .replace(PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]')
    .replace(SECRET_TOKEN_RE, '[REDACTED_CREDENTIAL]')
    .replace(BEARER_RE, 'Bearer [REDACTED_TOKEN]')
    .replace(COOKIE_HEADER_RE, '$1[REDACTED_COOKIE]')
    .replace(OAUTH_PARAM_RE, '$1[REDACTED_PARAM]')

  // 2. Host filesystem paths -> ~/example/... (compatible with assertPrivateSafe)
  out = out
    .replace(UNIX_USER_PATH_RE, (_, tail = '') => `~/example${sanitizePathTail(tail)}`)
    .replace(UNIX_TEMP_PATH_RE, '~/example/temp')
    .replace(WIN_USER_PATH_RE, (_, tail = '') => `~/example${sanitizePathTail(tail)}`)

  // 3. Own GitHub repo owners (keep third-party open-source repos, arXiv IDs, public protocols untouched)
  for (const owner of [...options.ownGithubOwners].sort((a, b) => b.length - a.length)) {
    const trimmed = owner.trim()
    if (!trimmed) continue
    const ownerPseudo = pseudo.resolve('repo_owner', trimmed)
    generatedPseudonyms.add(ownerPseudo)
    const escaped = escapeRegExp(trimmed)
    out = out.replace(new RegExp(`(https?:\\/\\/github\\.com\\/)${escaped}(\\/[\\w.-]+)`, 'giu'), `$1${ownerPseudo}$2`)
    out = out.replace(new RegExp(`(^|[^\\w/-])${escaped}(\\/[\\w.-]+)`, 'giu'), `$1${ownerPseudo}$2`)
    out = out.replace(new RegExp(`@${escaped}\\b`, 'giu'), `@${ownerPseudo}`)
    out = replaceBlocklistTerms(out, [{ id: 'own-owner', term: trimmed, replacement: ownerPseudo, addedAt: '' }]).text
  }

  // 4. Emails -> *.example.test
  out = out.replace(EMAIL_RE, (match, domain: string) => {
    const lowerDomain = domain.toLowerCase()
    if (lowerDomain.endsWith('.test') || lowerDomain === 'example.test') return match
    const mapped = pseudo.resolve('email', match)
    generatedPseudonyms.add(mapped)
    return mapped
  })

  // 5. Real IPv4 -> 203.0.113.*
  out = out.replace(IPV4_RE, (match) => {
    if (/^(?:203\.0\.113|198\.51\.100|192\.0\.2)\./u.test(match)) return match
    const mapped = pseudo.resolve('ip', match)
    generatedPseudonyms.add(mapped)
    return mapped
  })

  // 6. Phone numbers -> +1-555-01XX-XXXX
  out = out.replace(PHONE_RE, (match) => {
    const digits = match.replace(/\D/gu, '')
    const mapped = pseudo.resolve('phone', digits || match)
    generatedPseudonyms.add(mapped)
    return mapped
  })

  // 7. Declared known domains, orgs, and persons (longest first, NFKC + URL-encoded aware)
  for (const [kind, values] of [
    ['domain', options.knownDomains],
    ['org', options.knownOrgs],
    ['person', options.knownPersons],
  ] as const) {
    for (const value of [...values].sort((a, b) => b.length - a.length)) {
      const trimmed = value.normalize('NFKC').trim()
      if (!trimmed) continue
      const mapped = pseudo.resolve(kind, trimmed)
      generatedPseudonyms.add(mapped)
      out = replaceBlocklistTerms(out, [{ id: 'known-' + kind, term: trimmed, replacement: mapped, addedAt: '' }]).text
    }
  }

  // 8. Existing personal blocklist terms (NFKC + URL-encoded aware)
  out = replaceBlocklistTerms(out, options.blocklist).text

  return out
}

export async function scrubRawBatch(
  batch: RawBatchInput,
  options: {
    rawStagingDir?: string
    innerDir?: string
    semanticRewriter?: SemanticRewriter
    defaultTimeOffsetMs?: number
    appendToExisting?: boolean
  } = {},
): Promise<{
  candidatesFilePath: string
  entityMapPath: string
  blocklistPath: string
  candidates: ScrubbedCandidate[]
  totalRecords: number
}> {
  const rawStagingDir = await ensureOutsideRepoDir(options.rawStagingDir ?? defaultRawStagingDir())
  const innerDir = await ensureOutsideRepoDir(options.innerDir ?? defaultInnerDir())
  const state = await loadOrCreateScrubState(rawStagingDir, options.defaultTimeOffsetMs)
  const entityMap = await loadOrCreateEntityMap(rawStagingDir)
  const blocklist = await loadPersonalBlocklist(rawStagingDir)
  const pseudo = new EntityPseudonymizer(state, entityMap)

  const recordOwners = (batch.records ?? [])
    .filter((record) => record.sourceKind === 'github_own_repo' && record.repository?.includes('/'))
    .map((record) => record.repository!.split('/')[0]!)
  const ownGithubOwners = [...new Set([...(batch.ownGithubOwners ?? []), ...recordOwners])]
  const senderDisplayNames = (batch.records ?? []).flatMap((record) =>
    record.sender ? extractSenderDisplayNames(record.sender) : [])
  const knownPersons = [...new Set([
    ...(batch.knownEntities?.persons ?? []),
    ...(batch.records ?? []).flatMap((record) => record.senderName ? [record.senderName] : []),
    ...senderDisplayNames,
  ])]
  const knownOrgs = [...new Set(batch.knownEntities?.orgs ?? [])]
  const knownDomains = [...new Set(batch.knownEntities?.domains ?? [])]

  const stage1Opts = {
    ownGithubOwners,
    knownPersons,
    knownOrgs,
    knownDomains,
    blocklist: blocklist.entries,
  }

  const createdAt = new Date(Date.now() + state.timeOffsetMs).toISOString()
  const newCandidates: ScrubbedCandidate[] = []
  const candidateSecrets = new Map<string, string[]>()
  let totalRecords = 0

  if (batch.records?.length) {
    const candidatePseudonyms = new Set<string>()
    const scrubbedRecords: ScrubbedRecord[] = []
    const promoRecordIds: string[] = []
    for (const raw of batch.records) {
      totalRecords++
      const recordId = pseudo.stableId('rec', raw.sourceRecordId)
      const isPromoOrOtp = isPromoOrOtpRecord(raw)
      if (isPromoOrOtp) promoRecordIds.push(recordId)
      const scrubField = (value: string) => scrubTextStage1(value, pseudo, stage1Opts, candidatePseudonyms)
      const scrubbed: ScrubbedRecord = {
        recordId,
        connector: raw.connector,
        subject: scrubField(raw.subject),
        ...(raw.snippet !== undefined ? { snippet: scrubField(raw.snippet) } : {}),
        body: scrubField(raw.body),
        recordedAt: pseudo.shiftIso(raw.recordedAt),
        ...(raw.sender !== undefined ? { sender: scrubField(raw.sender) } : {}),
        ...(raw.direction !== undefined ? { direction: raw.direction } : {}),
        ...(raw.thread !== undefined ? { thread: pseudo.stableId('thr', raw.thread) } : {}),
        ...(raw.repository !== undefined ? { repository: scrubField(raw.repository) } : {}),
        ...(raw.private !== undefined ? { private: raw.private } : {}),
        ...(raw.sourceKind !== undefined ? { sourceKind: raw.sourceKind } : {}),
        ...(raw.timeUnknown !== undefined ? { timeUnknown: raw.timeUnknown } : {}),
        ...(raw.listRank !== undefined ? { listRank: raw.listRank } : {}),
        ...(raw.repoUpdatedAt !== undefined ? { repoUpdatedAt: pseudo.shiftIso(raw.repoUpdatedAt) } : {}),
        ...(raw.driveFormat !== undefined ? { driveFormat: raw.driveFormat } : {}),
        ...(raw.starred !== undefined ? { starred: raw.starred } : {}),
        ...(raw.modifiedByMe !== undefined ? { modifiedByMe: raw.modifiedByMe } : {}),
        ...(raw.viewedRecently !== undefined ? { viewedRecently: raw.viewedRecently } : {}),
        ...(raw.emptySnippet !== undefined ? { emptySnippet: raw.emptySnippet } : {}),
        isPromoOrOtp,
      }
      scrubbedRecords.push(scrubbed)
    }
    const baseBatch = {
      candidateId: pseudo.stableId('batch', batch.batchId),
      kind: 'external_batch' as const,
      batchId: batch.batchId,
      createdAt,
      pseudonyms: [...candidatePseudonyms],
      records: scrubbedRecords,
      promoRecordIds,
    }
    newCandidates.push({ ...baseBatch, contentHash: computeCandidateContentHash(baseBatch) })
  }

  for (const conv of batch.conversations ?? []) {
    const candidatePseudonyms = new Set<string>()
    const credBlocklist: BlocklistEntry[] = [
      ...blocklist.entries,
      ...(conv.credentials ?? []).map((cred, index) => ({
        id: `cred-${index}`,
        term: cred,
        replacement: '[REDACTED_CREDENTIAL]',
        addedAt: createdAt,
      })),
    ]
    const convOpts = { ...stage1Opts, blocklist: credBlocklist }
    const scrubField = (value: string) => scrubTextStage1(value, pseudo, convOpts, candidatePseudonyms)
    // Scrub all turns & memory fields BEFORE collecting candidatePseudonyms so Stage 2 receives the full locked list.
    const turns = conv.turns.map((turn) => ({
      role: turn.role,
      text: scrubField(turn.text),
      ...(turn.timestamp ? { timestamp: pseudo.shiftIso(turn.timestamp) } : {}),
    }))
    const activeMemory = (conv.activeMemory ?? []).map((item) => ({
      id: pseudo.stableId('mem', item.id),
      category: item.category,
      factKey: scrubField(item.factKey),
      content: scrubField(item.content),
    }))
    const candidateId = pseudo.stableId('conv', conv.sourceConversationId)
    candidateSecrets.set(candidateId, conv.credentials ?? [])
    const baseConv = {
      candidateId,
      kind: 'conversation_replay' as const,
      batchId: batch.batchId,
      createdAt,
      pseudonyms: [...candidatePseudonyms],
      painPointTags: [...(conv.painPointTags ?? [])],
      turns,
      activeMemory,
    }
    newCandidates.push({ ...baseConv, contentHash: computeCandidateContentHash(baseConv) })
  }

  const blocklistTerms = blocklist.entries.map((entry) => entry.term)
  const batchSensitiveTerms = [...new Set([
    ...blocklistTerms,
    ...knownPersons,
    ...knownOrgs,
    ...knownDomains,
    ...ownGithubOwners,
  ])]

  // Stage 2: Optional semantic rewrite (cross-family model agnostic) + strict pre/post privacy verification
  const rewrittenCandidates: ScrubbedCandidate[] = []
  for (const candidate of newCandidates) {
    const checkTerms = [...new Set([...batchSensitiveTerms, ...(candidateSecrets.get(candidate.candidateId) ?? [])])]
    assertInnerPrivacySafe(candidate, checkTerms)

    let finalCandidate = candidate
    if (options.semanticRewriter) {
      const rewritten = await options.semanticRewriter({
        candidate,
        lockedPseudonyms: candidate.pseudonyms,
      })
      if (rewritten.candidateId !== candidate.candidateId) {
        throw new Error('Stage 2 semanticRewriter must preserve candidateId')
      }
      const mergedPseudonyms = [...new Set([...rewritten.pseudonyms, ...candidate.pseudonyms])]
      finalCandidate = {
        ...rewritten,
        pseudonyms: mergedPseudonyms,
        contentHash: computeCandidateContentHash({ ...rewritten, pseudonyms: mergedPseudonyms }),
      }
      assertInnerPrivacySafe(finalCandidate, checkTerms)
    }
    rewrittenCandidates.push(finalCandidate)
  }

  const candidatesFilePath = join(innerDir, 'candidates.scrubbed.json')
  let mergedCandidates: ScrubbedCandidate[] = rewrittenCandidates
  const changedContentCandidateIds = new Set<string>()
  const newHashById = new Map(rewrittenCandidates.map((item) => [item.candidateId, item.contentHash]))
  if (options.appendToExisting !== false) {
    const existingRaw = await readOptionalJson(candidatesFilePath)
    if (existingRaw !== null) {
      const existing = parseScrubbedCandidatesFile(existingRaw)
      for (const prev of existing.candidates) {
        const nextHash = newHashById.get(prev.candidateId)
        if (nextHash !== undefined && prev.contentHash !== nextHash) {
          changedContentCandidateIds.add(prev.candidateId)
        }
      }
      const replacedIds = new Set(rewrittenCandidates.map((item) => item.candidateId))
      const preserved = existing.candidates.filter((item) => !replacedIds.has(item.candidateId))
      mergedCandidates = [...preserved, ...rewrittenCandidates]
    }
  }

  const outputPayload: CandidatesScrubbedFile = {
    version: 1,
    updatedAt: createdAt,
    candidates: mergedCandidates,
  }

  assertInnerPrivacySafe(outputPayload, batchSensitiveTerms)
  assertInnerPrivacySafe(entityMap, batchSensitiveTerms)

  const entityMapPath = join(rawStagingDir, 'entity-map.json')
  const blocklistPath = join(rawStagingDir, 'personal-blocklist.json')
  await putJSON(entityMapPath, entityMap)
  await putJSON(candidatesFilePath, outputPayload)

  const labelingPath = join(innerDir, 'labeling-state.json')
  const labelingRaw = await readOptionalJson(labelingPath)
  if (labelingRaw && typeof labelingRaw === 'object' && 'labels' in labelingRaw && labelingRaw.labels && typeof labelingRaw.labels === 'object') {
    const stateObj = labelingRaw as { version?: number; updatedAt?: string; labels: Record<string, Record<string, unknown>> }
    let labelMutated = false
    for (const [candidateId, label] of Object.entries(stateObj.labels)) {
      if (!label || typeof label !== 'object') continue
      const nextHash = newHashById.get(candidateId)
      if (!nextHash) continue
      const labelHashChanged = typeof label.contentHash === 'string' && label.contentHash !== nextHash
      if (changedContentCandidateIds.has(candidateId) || labelHashChanged) {
        label.needsReview = true
        label.reviewReason = 'content_changed'
        if (label.status === 'labeled') {
          label.status = 'pending'
        }
        labelMutated = true
      }
    }
    if (labelMutated) {
      stateObj.updatedAt = createdAt
      await putJSON(labelingPath, stateObj)
    }
  }

  return {
    candidatesFilePath,
    entityMapPath,
    blocklistPath,
    candidates: mergedCandidates,
    totalRecords,
  }
}

export async function applyBlocklistRescrub(options: {
  rawStagingDir?: string
  innerDir?: string
  newTerms?: { term: string; replacement?: string }[]
}): Promise<BlocklistRescrubResult> {
  const rawStagingDir = await ensureOutsideRepoDir(options.rawStagingDir ?? defaultRawStagingDir())
  const innerDir = await ensureOutsideRepoDir(options.innerDir ?? defaultInnerDir())
  const state = await loadOrCreateScrubState(rawStagingDir)
  const blocklist = await loadPersonalBlocklist(rawStagingDir)
  const nowIso = new Date().toISOString()

  for (const addition of options.newTerms ?? []) {
    const trimmed = addition.term.trim()
    if (!trimmed) continue
    const exists = blocklist.entries.some((entry) => entry.term.normalize('NFKC').toLowerCase() === trimmed.normalize('NFKC').toLowerCase())
    if (exists) continue
    const id = 'blk-' + hmacSha256(state.salt, trimmed.normalize('NFKC').toLowerCase()).slice(0, 12)
    const replacement = addition.replacement?.trim() || `[TERM_${id.slice(4, 10).toUpperCase()}]`
    if (privacyIssues(replacement, [trimmed]).length > 0) {
      throw new Error('Blocklist replacement must itself pass privacy checks')
    }
    blocklist.entries.push({ id, term: trimmed, replacement, addedAt: nowIso })
  }

  const blocklistPath = join(rawStagingDir, 'personal-blocklist.json')
  await putJSON(blocklistPath, blocklist)

  const candidatesPath = join(innerDir, 'candidates.scrubbed.json')
  const existingCandidatesRaw = await readOptionalJson(candidatesPath)
  if (existingCandidatesRaw === null) {
    return { blocklist, candidates: [], affectedCandidateIds: [], affectedRecordIds: [], markedNeedsReviewIds: [] }
  }
  const parsedCandidates = parseScrubbedCandidatesFile(existingCandidatesRaw)
  const affectedCandidateIds: string[] = []
  const affectedRecordIds: string[] = []
  const updatedTextByRecord = new Map<string, string>()

  const updatedCandidates: ScrubbedCandidate[] = parsedCandidates.candidates.map((candidate) => {
    let candidateChanged = false
    if (candidate.kind === 'external_batch') {
      const nextRecords = candidate.records.map((record) => {
        let recordChanged = false
        const applyField = (val: string) => {
          const res = replaceBlocklistTerms(val, blocklist.entries)
          if (res.changed) recordChanged = true
          return res.text
        }
        const nextRecord: ScrubbedRecord = {
          ...record,
          subject: applyField(record.subject),
          ...(record.snippet !== undefined ? { snippet: applyField(record.snippet) } : {}),
          body: applyField(record.body),
          ...(record.sender !== undefined ? { sender: applyField(record.sender) } : {}),
          ...(record.repository !== undefined ? { repository: applyField(record.repository) } : {}),
        }
        updatedTextByRecord.set(nextRecord.recordId, `${nextRecord.subject}\n${nextRecord.snippet ?? ''}\n${nextRecord.body}`)
        if (recordChanged) {
          candidateChanged = true
          affectedRecordIds.push(nextRecord.recordId)
        }
        return nextRecord
      })
      if (candidateChanged) affectedCandidateIds.push(candidate.candidateId)
      const nextCand = { ...candidate, records: nextRecords }
      return { ...nextCand, contentHash: computeCandidateContentHash(nextCand) }
    }

    const nextTurns = candidate.turns.map((turn) => {
      const res = replaceBlocklistTerms(turn.text, blocklist.entries)
      if (res.changed) candidateChanged = true
      return { ...turn, text: res.text }
    })
    const nextMemory = candidate.activeMemory.map((item) => {
      const fk = replaceBlocklistTerms(item.factKey, blocklist.entries)
      const content = replaceBlocklistTerms(item.content, blocklist.entries)
      if (fk.changed || content.changed) candidateChanged = true
      return { ...item, factKey: fk.text, content: content.text }
    })
    if (candidateChanged) affectedCandidateIds.push(candidate.candidateId)
    const nextCand = { ...candidate, turns: nextTurns, activeMemory: nextMemory }
    return { ...nextCand, contentHash: computeCandidateContentHash(nextCand) }
  })

  const updatedPayload: CandidatesScrubbedFile = {
    version: 1,
    updatedAt: nowIso,
    candidates: updatedCandidates,
  }
  const blocklistTerms = blocklist.entries.map((entry) => entry.term)
  assertInnerPrivacySafe(updatedPayload, blocklistTerms)
  await putJSON(candidatesPath, updatedPayload)

  const labelingPath = join(innerDir, 'labeling-state.json')
  const labelingRaw = await readOptionalJson(labelingPath)
  const markedNeedsReviewIds: string[] = []
  if (labelingRaw && typeof labelingRaw === 'object' && 'labels' in labelingRaw && labelingRaw.labels && typeof labelingRaw.labels === 'object') {
    const affectedSet = new Set(affectedCandidateIds)
    const affectedRecordSet = new Set(affectedRecordIds)
    const stateObj = labelingRaw as { version?: number; updatedAt?: string; labels: Record<string, Record<string, unknown>> }
    for (const [candidateId, label] of Object.entries(stateObj.labels)) {
      if (!label || typeof label !== 'object') continue
      let needsReview = Boolean(label.needsReview)
      const isCandidateAffected = affectedSet.has(candidateId)

      if (label.kind === 'external_batch') {
        const reqSubstrings = (label.requiredInfoSubstrings ?? {}) as Record<string, string[]>
        for (const [recordId, substrings] of Object.entries(reqSubstrings)) {
          const updatedSubstrings = substrings.map((sub) => {
            const res = replaceBlocklistTerms(sub, blocklist.entries)
            if (res.changed) needsReview = true
            return res.text
          })
          reqSubstrings[recordId] = updatedSubstrings
          const bodyText = updatedTextByRecord.get(recordId) ?? ''
          if (affectedRecordSet.has(recordId) || updatedSubstrings.some((sub) => !bodyText.includes(sub))) {
            needsReview = true
          }
        }
        const watchTopics = Array.isArray(label.watchTopics) ? label.watchTopics as { topic: string; records: string[]; evidence: string[] }[] : []
        for (const topic of watchTopics) {
          const tRes = replaceBlocklistTerms(topic.topic, blocklist.entries)
          if (tRes.changed) { topic.topic = tRes.text; needsReview = true }
          topic.evidence = topic.evidence.map((ev) => {
            const eRes = replaceBlocklistTerms(ev, blocklist.entries)
            if (eRes.changed) needsReview = true
            return eRes.text
          })
          if (topic.records.some((rid) => affectedRecordSet.has(rid))) needsReview = true
        }
        if (isCandidateAffected && label.status === 'labeled') needsReview = true
      } else if (isCandidateAffected) {
        if (label.status === 'labeled') needsReview = true
      }

      if (needsReview && !label.needsReview) {
        label.needsReview = true
        label.reviewReason = 'blocklist_rescrub'
        markedNeedsReviewIds.push(candidateId)
      }
    }
    stateObj.updatedAt = nowIso
    await putJSON(labelingPath, stateObj)
  }

  return {
    blocklist,
    candidates: updatedCandidates,
    affectedCandidateIds,
    affectedRecordIds,
    markedNeedsReviewIds,
  }
}
