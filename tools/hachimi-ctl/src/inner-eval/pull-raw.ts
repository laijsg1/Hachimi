import { randomBytes } from 'node:crypto'
import { chmod, lstat, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { runIsolatedCommand } from '../isolated-process.ts'

const REPOSITORY_ROOT = resolve(fileURLToPath(new URL('../../../..', import.meta.url)))

const SAFE_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.:_-]{0,252}$/u
const SAFE_USER_RE = /^[a-z_][a-z0-9_-]{0,63}$/u
const SAFE_PATH_RE = /^\/[A-Za-z0-9._/@-]+$/u
const SAFE_BATCH_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/u
const SHELL_META_RE = /[;&|$`<>(){}[\]!\\'"\s\0]/u

const VALID_CONNECTORS = new Set([
  'gmail', 'googlecalendar', 'googledrive', 'github', 'notion',
  'linear', 'slack', 'confluence', 'outlook', 'todoist',
])
const VALID_ROLES = new Set(['user', 'assistant', 'tool', 'subsession'])
const VALID_MEMORY_CATEGORIES = new Set(['response_style', 'user_profile', 'preference', 'ongoing_fact'])
const VALID_COMPOSIO_STATUSES = new Set(['disabled', 'ok', 'vault_locked', 'vault_unconfigured', 'partial'])
const VALID_DIRECTIONS = new Set(['inbound', 'outbound'])
const VALID_SOURCE_KINDS = new Set(['github_star', 'github_own_repo', 'github_issue'])
const VALID_DRIVE_FORMATS = new Set(['docs', 'slides', 'sheets', 'docx', 'pptx', 'xlsx', 'pdf', 'text'])
const FORBIDDEN_SECRET_KEY_RE = /^(?:.*(?:access_?token|refresh_?token|id_?token|oauth_?token|api_?key|private_?key|secret|password|cookie|authorization|credential|connected_account_id|ingest_claim_token|claim_token).*)$/iu

export type RawExportAmbientGrantMeta = {
  id: string
  connectorKind: string
  accountId: string
  label: string
  grantedReadTools: string[]
  allowedScope: string
  scopeHint: string
  grantGeneration: number
  intervalMs: number
  enabled: boolean
  lastSyncAtMs: number | null
  lastStatus: string
  createdAtMs: number
  updatedAtMs: number
}

export type RawExportWatchMeta = {
  id: string
  sourceGrantId: string
  kind: string
  title: string
  entityKind: string
  entityId: string
  queryTemplate: string
  resolvedPublicQuery: string
  publicSearchQuery: string | null
  approvalStatus: string
  status: string
  createdAtMs: number
  updatedAtMs: number
  lastEvidenceAtMs: number
}

export type RawExportAmbientAlertMeta = {
  sourceGrantId: string
  sourceObjectId: string
  grantGeneration: number
  messageId: string
  createdAtMs: number
  urgency: string | null
  itemOrder: number | null
  title: string | null
  summary: string | null
  sender: string | null
  subject: string | null
  receivedAtMs: number | null
  sourceLabel: string | null
}

export type RawExportAmbientNoticeMeta = {
  messageId: string
  watchId: string
  grantGeneration: number
  fingerprint: string
}

export type RawExportRecord = {
  sourceRecordId: string
  connector:
    | 'gmail' | 'googlecalendar' | 'googledrive' | 'github' | 'notion'
    | 'linear' | 'slack' | 'confluence' | 'outlook' | 'todoist'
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

export type RawExportConversation = {
  sourceConversationId: string
  painPointTags?: string[]
  turns: { role: 'user' | 'assistant' | 'tool' | 'subsession'; text: string; timestamp?: string }[]
  activeMemory?: {
    id: string
    category: 'response_style' | 'user_profile' | 'preference' | 'ongoing_fact'
    factKey: string
    content: string
  }[]
}

export type RawExportBundle = {
  version: 1
  batchId: string
  exportedAt: string
  windowDays: number
  ownGithubOwners: string[]
  records: RawExportRecord[]
  conversations: RawExportConversation[]
  ambientMetadata: {
    grants: RawExportAmbientGrantMeta[]
    watches: RawExportWatchMeta[]
    alerts: RawExportAmbientAlertMeta[]
    notices: RawExportAmbientNoticeMeta[]
  }
  stats: {
    conversationCount: number
    painPointConversationCount: number
    memoryItemCount: number
    recordCount: number
    composioStatus: 'disabled' | 'ok' | 'vault_locked' | 'vault_unconfigured' | 'partial'
  }
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid RawExportBundle: ${label} must be an object`)
  }
  return value as Record<string, unknown>
}

function asNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Invalid RawExportBundle: ${label} must be a non-empty string`)
  }
  return value
}

function asString(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new Error(`Invalid RawExportBundle: ${label} must be a string`)
  }
  return value
}

function asOptionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined
  return asString(value, label)
}

function asNullableString(value: unknown, label: string): string | null {
  if (value === null) return null
  return asString(value, label)
}

function asBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`Invalid RawExportBundle: ${label} must be a boolean`)
  }
  return value
}

function asOptionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined
  return asBoolean(value, label)
}

function asFiniteInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error(`Invalid RawExportBundle: ${label} must be an integer`)
  }
  return value
}

function asNullableInt(value: unknown, label: string): number | null {
  if (value === null) return null
  return asFiniteInt(value, label)
}

function asNonNegInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid RawExportBundle: ${label} must be a non-negative integer`)
  }
  return value
}

function asStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new Error(`Invalid RawExportBundle: ${label} must be a string array`)
  }
  return [...value]
}

function assertNoForbiddenSecretKeys(value: unknown, path = 'root', depth = 0): void {
  if (depth > 32 || !value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoForbiddenSecretKeys(value[i], `${path}[${i}]`, depth + 1)
    }
    return
  }
  for (const [key, entry] of Object.entries(value)) {
    if (FORBIDDEN_SECRET_KEY_RE.test(key)) {
      throw new Error(`Invalid RawExportBundle: forbidden secret-like key '${path}.${key}'`)
    }
    assertNoForbiddenSecretKeys(entry, `${path}.${key}`, depth + 1)
  }
}

function projectRecord(raw: unknown, index: number): RawExportRecord {
  const label = `records[${index}]`
  const rec = asObject(raw, label)
  const connector = asString(rec.connector, `${label}.connector`)
  if (!VALID_CONNECTORS.has(connector)) {
    throw new Error(`Invalid RawExportBundle: ${label}.connector is invalid`)
  }

  const out: RawExportRecord = {
    sourceRecordId: asNonEmptyString(rec.sourceRecordId, `${label}.sourceRecordId`),
    connector: connector as RawExportRecord['connector'],
    subject: asString(rec.subject, `${label}.subject`),
    body: asString(rec.body, `${label}.body`),
    recordedAt: asNonEmptyString(rec.recordedAt, `${label}.recordedAt`),
  }

  const snippet = asOptionalString(rec.snippet, `${label}.snippet`)
  if (snippet !== undefined) out.snippet = snippet
  const sender = asOptionalString(rec.sender, `${label}.sender`)
  if (sender !== undefined) out.sender = sender
  const senderName = asOptionalString(rec.senderName, `${label}.senderName`)
  if (senderName !== undefined) out.senderName = senderName
  if (rec.direction !== undefined) {
    const direction = asString(rec.direction, `${label}.direction`)
    if (!VALID_DIRECTIONS.has(direction)) throw new Error(`Invalid RawExportBundle: ${label}.direction is invalid`)
    out.direction = direction as RawExportRecord['direction']
  }
  const thread = asOptionalString(rec.thread, `${label}.thread`)
  if (thread !== undefined) out.thread = thread
  const repository = asOptionalString(rec.repository, `${label}.repository`)
  if (repository !== undefined) out.repository = repository
  const isPrivate = asOptionalBoolean(rec.private, `${label}.private`)
  if (isPrivate !== undefined) out.private = isPrivate
  if (rec.sourceKind !== undefined) {
    const sourceKind = asString(rec.sourceKind, `${label}.sourceKind`)
    if (!VALID_SOURCE_KINDS.has(sourceKind)) throw new Error(`Invalid RawExportBundle: ${label}.sourceKind is invalid`)
    out.sourceKind = sourceKind as RawExportRecord['sourceKind']
  }
  const timeUnknown = asOptionalBoolean(rec.timeUnknown, `${label}.timeUnknown`)
  if (timeUnknown !== undefined) out.timeUnknown = timeUnknown
  if (rec.listRank !== undefined) {
    const rank = asFiniteInt(rec.listRank, `${label}.listRank`)
    if (rank <= 0) throw new Error(`Invalid RawExportBundle: ${label}.listRank must be positive`)
    out.listRank = rank
  }
  const repoUpdatedAt = asOptionalString(rec.repoUpdatedAt, `${label}.repoUpdatedAt`)
  if (repoUpdatedAt !== undefined) out.repoUpdatedAt = repoUpdatedAt
  if (rec.driveFormat !== undefined) {
    const fmt = asString(rec.driveFormat, `${label}.driveFormat`)
    if (!VALID_DRIVE_FORMATS.has(fmt)) throw new Error(`Invalid RawExportBundle: ${label}.driveFormat is invalid`)
    out.driveFormat = fmt as RawExportRecord['driveFormat']
  }
  const starred = asOptionalBoolean(rec.starred, `${label}.starred`)
  if (starred !== undefined) out.starred = starred
  const modifiedByMe = asOptionalBoolean(rec.modifiedByMe, `${label}.modifiedByMe`)
  if (modifiedByMe !== undefined) out.modifiedByMe = modifiedByMe
  const viewedRecently = asOptionalBoolean(rec.viewedRecently, `${label}.viewedRecently`)
  if (viewedRecently !== undefined) out.viewedRecently = viewedRecently
  const emptySnippet = asOptionalBoolean(rec.emptySnippet, `${label}.emptySnippet`)
  if (emptySnippet !== undefined) out.emptySnippet = emptySnippet
  const isPromoOrOtp = asOptionalBoolean(rec.isPromoOrOtp, `${label}.isPromoOrOtp`)
  if (isPromoOrOtp !== undefined) out.isPromoOrOtp = isPromoOrOtp

  return out
}

function projectConversation(raw: unknown, index: number): RawExportConversation {
  const label = `conversations[${index}]`
  const conv = asObject(raw, label)
  if (!Array.isArray(conv.turns)) {
    throw new Error(`Invalid RawExportBundle: ${label}.turns must be an array`)
  }

  const turns: RawExportConversation['turns'] = conv.turns.map((rawTurn, j) => {
    const turnLabel = `${label}.turns[${j}]`
    const turn = asObject(rawTurn, turnLabel)
    const role = asString(turn.role, `${turnLabel}.role`)
    if (!VALID_ROLES.has(role)) {
      throw new Error(`Invalid RawExportBundle: ${turnLabel}.role is invalid`)
    }
    const timestamp = asOptionalString(turn.timestamp, `${turnLabel}.timestamp`)
    return {
      role: role as RawExportConversation['turns'][number]['role'],
      text: asString(turn.text, `${turnLabel}.text`),
      ...(timestamp !== undefined ? { timestamp } : {}),
    }
  })

  const out: RawExportConversation = {
    sourceConversationId: asNonEmptyString(conv.sourceConversationId, `${label}.sourceConversationId`),
    turns,
  }

  if (conv.painPointTags !== undefined) {
    out.painPointTags = asStringArray(conv.painPointTags, `${label}.painPointTags`)
  }
  if (conv.activeMemory !== undefined) {
    if (!Array.isArray(conv.activeMemory)) {
      throw new Error(`Invalid RawExportBundle: ${label}.activeMemory must be an array`)
    }
    out.activeMemory = conv.activeMemory.map((rawMem, k) => {
      const memLabel = `${label}.activeMemory[${k}]`
      const mem = asObject(rawMem, memLabel)
      const category = asString(mem.category, `${memLabel}.category`)
      if (!VALID_MEMORY_CATEGORIES.has(category)) {
        throw new Error(`Invalid RawExportBundle: ${memLabel}.category is invalid`)
      }
      return {
        id: asNonEmptyString(mem.id, `${memLabel}.id`),
        category: category as NonNullable<RawExportConversation['activeMemory']>[number]['category'],
        factKey: asString(mem.factKey, `${memLabel}.factKey`),
        content: asString(mem.content, `${memLabel}.content`),
      }
    })
  }
  return out
}

function projectAmbientGrantMeta(raw: unknown, index: number): RawExportAmbientGrantMeta {
  const label = `ambientMetadata.grants[${index}]`
  const g = asObject(raw, label)
  return {
    id: asNonEmptyString(g.id, `${label}.id`),
    connectorKind: asString(g.connectorKind, `${label}.connectorKind`),
    accountId: asString(g.accountId, `${label}.accountId`),
    label: asString(g.label, `${label}.label`),
    grantedReadTools: asStringArray(g.grantedReadTools, `${label}.grantedReadTools`),
    allowedScope: asString(g.allowedScope, `${label}.allowedScope`),
    scopeHint: asString(g.scopeHint, `${label}.scopeHint`),
    grantGeneration: asFiniteInt(g.grantGeneration, `${label}.grantGeneration`),
    intervalMs: asFiniteInt(g.intervalMs, `${label}.intervalMs`),
    enabled: asBoolean(g.enabled, `${label}.enabled`),
    lastSyncAtMs: asNullableInt(g.lastSyncAtMs, `${label}.lastSyncAtMs`),
    lastStatus: asString(g.lastStatus, `${label}.lastStatus`),
    createdAtMs: asFiniteInt(g.createdAtMs, `${label}.createdAtMs`),
    updatedAtMs: asFiniteInt(g.updatedAtMs, `${label}.updatedAtMs`),
  }
}

function projectWatchMeta(raw: unknown, index: number): RawExportWatchMeta {
  const label = `ambientMetadata.watches[${index}]`
  const w = asObject(raw, label)
  return {
    id: asNonEmptyString(w.id, `${label}.id`),
    sourceGrantId: asString(w.sourceGrantId, `${label}.sourceGrantId`),
    kind: asString(w.kind, `${label}.kind`),
    title: asString(w.title, `${label}.title`),
    entityKind: asString(w.entityKind, `${label}.entityKind`),
    entityId: asString(w.entityId, `${label}.entityId`),
    queryTemplate: asString(w.queryTemplate, `${label}.queryTemplate`),
    resolvedPublicQuery: asString(w.resolvedPublicQuery, `${label}.resolvedPublicQuery`),
    publicSearchQuery: asNullableString(w.publicSearchQuery, `${label}.publicSearchQuery`),
    approvalStatus: asString(w.approvalStatus, `${label}.approvalStatus`),
    status: asString(w.status, `${label}.status`),
    createdAtMs: asFiniteInt(w.createdAtMs, `${label}.createdAtMs`),
    updatedAtMs: asFiniteInt(w.updatedAtMs, `${label}.updatedAtMs`),
    lastEvidenceAtMs: asFiniteInt(w.lastEvidenceAtMs, `${label}.lastEvidenceAtMs`),
  }
}

function projectAmbientAlertMeta(raw: unknown, index: number): RawExportAmbientAlertMeta {
  const label = `ambientMetadata.alerts[${index}]`
  const a = asObject(raw, label)
  return {
    sourceGrantId: asString(a.sourceGrantId, `${label}.sourceGrantId`),
    sourceObjectId: asString(a.sourceObjectId, `${label}.sourceObjectId`),
    grantGeneration: asFiniteInt(a.grantGeneration, `${label}.grantGeneration`),
    messageId: asString(a.messageId, `${label}.messageId`),
    createdAtMs: asFiniteInt(a.createdAtMs, `${label}.createdAtMs`),
    urgency: asNullableString(a.urgency, `${label}.urgency`),
    itemOrder: asNullableInt(a.itemOrder, `${label}.itemOrder`),
    title: asNullableString(a.title, `${label}.title`),
    summary: asNullableString(a.summary, `${label}.summary`),
    sender: asNullableString(a.sender, `${label}.sender`),
    subject: asNullableString(a.subject, `${label}.subject`),
    receivedAtMs: asNullableInt(a.receivedAtMs, `${label}.receivedAtMs`),
    sourceLabel: asNullableString(a.sourceLabel, `${label}.sourceLabel`),
  }
}

function projectAmbientNoticeMeta(raw: unknown, index: number): RawExportAmbientNoticeMeta {
  const label = `ambientMetadata.notices[${index}]`
  const n = asObject(raw, label)
  return {
    messageId: asString(n.messageId, `${label}.messageId`),
    watchId: asString(n.watchId, `${label}.watchId`),
    grantGeneration: asFiniteInt(n.grantGeneration, `${label}.grantGeneration`),
    fingerprint: asString(n.fingerprint, `${label}.fingerprint`),
  }
}

export function parseRawExportBundle(raw: unknown): RawExportBundle {
  assertNoForbiddenSecretKeys(raw)
  const root = asObject(raw, 'root')
  if (root.version !== 1) throw new Error('Invalid RawExportBundle: version must be 1')

  const windowDays = asFiniteInt(root.windowDays, 'windowDays')
  if (windowDays <= 0) {
    throw new Error('Invalid RawExportBundle: windowDays must be a positive integer')
  }
  if (!Array.isArray(root.records)) throw new Error('Invalid RawExportBundle: records must be an array')
  if (!Array.isArray(root.conversations)) throw new Error('Invalid RawExportBundle: conversations must be an array')

  const ambient = asObject(root.ambientMetadata, 'ambientMetadata')
  if (
    !Array.isArray(ambient.grants)
    || !Array.isArray(ambient.watches)
    || !Array.isArray(ambient.alerts)
    || !Array.isArray(ambient.notices)
  ) {
    throw new Error('Invalid RawExportBundle: ambientMetadata fields must be arrays')
  }

  const stats = asObject(root.stats, 'stats')
  const composioStatus = asString(stats.composioStatus, 'stats.composioStatus')
  if (!VALID_COMPOSIO_STATUSES.has(composioStatus)) {
    throw new Error('Invalid RawExportBundle: stats.composioStatus is invalid')
  }

  return {
    version: 1,
    batchId: asNonEmptyString(root.batchId, 'batchId'),
    exportedAt: asNonEmptyString(root.exportedAt, 'exportedAt'),
    windowDays,
    ownGithubOwners: asStringArray(root.ownGithubOwners, 'ownGithubOwners'),
    records: root.records.map(projectRecord),
    conversations: root.conversations.map(projectConversation),
    ambientMetadata: {
      grants: ambient.grants.map(projectAmbientGrantMeta),
      watches: ambient.watches.map(projectWatchMeta),
      alerts: ambient.alerts.map(projectAmbientAlertMeta),
      notices: ambient.notices.map(projectAmbientNoticeMeta),
    },
    stats: {
      conversationCount: asNonNegInt(stats.conversationCount, 'stats.conversationCount'),
      painPointConversationCount: asNonNegInt(stats.painPointConversationCount, 'stats.painPointConversationCount'),
      memoryItemCount: asNonNegInt(stats.memoryItemCount, 'stats.memoryItemCount'),
      recordCount: asNonNegInt(stats.recordCount, 'stats.recordCount'),
      composioStatus: composioStatus as RawExportBundle['stats']['composioStatus'],
    },
  }
}
export type CommandRunner = typeof runIsolatedCommand

export type PullRawFromVpsOptions = {
  host?: string
  sshKey?: string
  serviceUser?: string
  sshUser?: string
  remoteDir?: string
  remoteDbPath?: string
  days?: number
  noComposio?: boolean
  batchId?: string
  outputDir?: string
  env?: NodeJS.ProcessEnv
  commandRunner?: CommandRunner
  signal?: AbortSignal
  repositoryRoot?: string
}

export type PullRawFromVpsResult = {
  batchId: string
  outputDir: string
  rawBundlePath: string
  sshArgs: string[]
  stats: RawExportBundle['stats']
}

function validateSafeHost(raw: string | undefined): string {
  const value = raw?.trim()
  if (!value) {
    throw new Error('Missing VPS host: pass --host or set HACHIMI_VPS_HOST')
  }
  if (value.startsWith('-') || SHELL_META_RE.test(value) || !SAFE_HOST_RE.test(value)) {
    throw new Error(`Invalid VPS host '${value}': disallowed characters or leading dash`)
  }
  return value
}

function validateSafeKeyPath(raw: string | undefined): string {
  const value = raw?.trim()
  if (!value) {
    throw new Error('Missing SSH private key path: pass --ssh-key or set HACHIMI_VPS_SSH_KEY')
  }
  if (value.startsWith('-') || /[\0\r\n]/u.test(value)) {
    throw new Error('Invalid SSH key path: disallowed control characters or leading dash')
  }
  return resolve(value)
}

function validateSafeUser(raw: string | undefined, label: string, envVar: string): string {
  const value = raw?.trim()
  if (!value) {
    throw new Error(`Missing ${label}: pass CLI option or set ${envVar}`)
  }
  if (!SAFE_USER_RE.test(value)) {
    throw new Error(`Invalid ${label} '${value}': must match ${SAFE_USER_RE.source}`)
  }
  return value
}

function validateSafeRemotePath(raw: string | undefined, label: string, envVar: string): string {
  const value = raw?.trim()
  if (!value) {
    throw new Error(`Missing ${label}: pass CLI option or set ${envVar}`)
  }
  if (!SAFE_PATH_RE.test(value) || value.split('/').includes('..')) {
    throw new Error(`Invalid ${label} '${value}': must be an absolute path without '..' or shell metacharacters`)
  }
  return value
}

function validateBatchId(raw: string | undefined): string {
  if (!raw) {
    const stamp = new Date().toISOString().replace(/[-:.]/gu, '').slice(0, 15) + 'Z'
    return `batch-${stamp}-${randomBytes(3).toString('hex')}`
  }
  const value = raw.trim()
  if (!SAFE_BATCH_ID_RE.test(value) || value.includes('..')) {
    throw new Error(`Invalid batchId '${value}': must match ${SAFE_BATCH_ID_RE.source}`)
  }
  return value
}

function validateDays(days: number | undefined): number {
  const value = days ?? 14
  if (!Number.isInteger(value) || value < 1 || value > 3650) {
    throw new Error(`Invalid days '${value}': expected integer in 1..3650`)
  }
  return value
}

function shellQuote(arg: string): string {
  return `'${arg.replaceAll("'", "'\\''")}'`
}

export async function ensureOutsideRepositoryDir(dirPath: string, repoRoot = REPOSITORY_ROOT): Promise<string> {
  const resolved = resolve(dirPath)
  let ancestor = resolved
  for (;;) {
    try {
      await lstat(ancestor)
      break
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      const parent = dirname(ancestor)
      if (parent === ancestor) break
      ancestor = parent
    }
  }
  const canonical = resolve(await realpath(ancestor), relative(ancestor, resolved))
  const canonicalRepo = await realpath(repoRoot)
  const fromRepo = relative(canonicalRepo, canonical)
  if (
    fromRepo === ''
    || (!isAbsolute(fromRepo) && !fromRepo.startsWith('..' + sep) && fromRepo !== '..')
    || canonical.split(sep).includes('test-results')
  ) {
    throw new Error(`Raw staging directory must remain strictly outside the git repository: ${canonical}`)
  }
  await mkdir(canonical, { recursive: true, mode: 0o700 })
  await chmod(canonical, 0o700)
  if (await realpath(canonical) !== canonical) {
    throw new Error(`Raw staging directory must not be a symbolic link: ${canonical}`)
  }
  return canonical
}

export async function pullRawFromVps(options: PullRawFromVpsOptions = {}): Promise<PullRawFromVpsResult> {
  const env = options.env ?? process.env
  const host = validateSafeHost(options.host ?? env.HACHIMI_VPS_HOST)
  const sshKey = validateSafeKeyPath(options.sshKey ?? env.HACHIMI_VPS_SSH_KEY)
  const serviceUser = validateSafeUser(
    options.serviceUser ?? env.HACHIMI_VPS_SERVICE_USER,
    'service user',
    'HACHIMI_VPS_SERVICE_USER',
  )
  const sshUser = options.sshUser !== undefined || env.HACHIMI_VPS_SSH_USER !== undefined
    ? validateSafeUser(options.sshUser ?? env.HACHIMI_VPS_SSH_USER, 'SSH user', 'HACHIMI_VPS_SSH_USER')
    : serviceUser
  const remoteDir = validateSafeRemotePath(
    options.remoteDir ?? env.HACHIMI_VPS_REMOTE_DIR,
    'remote directory',
    'HACHIMI_VPS_REMOTE_DIR',
  )
  const rawRemoteDb = options.remoteDbPath ?? env.HACHIMI_VPS_REMOTE_DB
  const remoteDbPath = rawRemoteDb?.trim()
    ? validateSafeRemotePath(rawRemoteDb, 'remote database path', 'HACHIMI_VPS_REMOTE_DB')
    : undefined
  const days = validateDays(options.days)
  const batchId = validateBatchId(options.batchId)

  const evalRoot = env.HACHIMI_EVAL_DIR?.trim() || join(homedir(), '.hachimi-evals')
  const requestedOutDir = options.outputDir?.trim() || join(evalRoot, 'raw-staging', batchId)
  const outputDir = await ensureOutsideRepositoryDir(requestedOutDir, options.repositoryRoot)

  const remoteCliPath = `${remoteDir.replace(/\/+$/u, '')}/apps/server/src/http/inner-export-cli.ts`
  const cliArgs = [
    'node',
    remoteCliPath,
    '--days',
    String(days),
    '--batch-id',
    batchId,
    ...(remoteDbPath ? ['--db', remoteDbPath] : []),
    ...(options.noComposio ? ['--no-composio'] : []),
  ]
  const remoteTokens = sshUser === serviceUser
    ? cliArgs
    : ['sudo', '-n', '-u', serviceUser, '--', ...cliArgs]
  const remoteCommand = remoteTokens.map(shellQuote).join(' ')

  const sshArgs = [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=15',
    '-o', 'IdentitiesOnly=yes',
    '-i', sshKey,
    `${sshUser}@${host}`,
    remoteCommand,
  ]

  const runner = options.commandRunner ?? runIsolatedCommand
  const result = await runner('ssh', sshArgs, { signal: options.signal })
  if (result.exitCode !== 0) {
    throw new Error(
      `Remote inner export failed via SSH (exit=${String(result.exitCode)}): ${result.errors || 'no stderr output'}`,
    )
  }

  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(result.output)
  } catch (error) {
    throw new Error(
      `Remote inner export did not return valid JSON on stdout: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  const bundle = parseRawExportBundle(parsedJson)
  const rawBundlePath = join(outputDir, 'raw-bundle.json')
  const tmpPath = join(outputDir, `.raw-bundle.json.tmp-${randomBytes(6).toString('hex')}`)

  try {
    await writeFile(tmpPath, JSON.stringify(bundle, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    await chmod(tmpPath, 0o600)
    await rename(tmpPath, rawBundlePath)
    await chmod(rawBundlePath, 0o600)
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw error
  }

  return {
    batchId: bundle.batchId,
    outputDir,
    rawBundlePath,
    sshArgs,
    stats: bundle.stats,
  }
}

const PULL_RAW_HELP = [
  'Usage: node tools/hachimi-ctl/src/inner-eval/pull-raw.ts [options]',
  'Options:',
  '  --host <host>           VPS hostname or IP (or HACHIMI_VPS_HOST)',
  '  --ssh-key <path>        SSH private key path (or HACHIMI_VPS_SSH_KEY)',
  '  --service-user <user>   VPS service user (or HACHIMI_VPS_SERVICE_USER)',
  '  --ssh-user <user>       SSH login user if different from service user (or HACHIMI_VPS_SSH_USER)',
  '  --remote-dir <path>     Remote Hachimi repository directory (or HACHIMI_VPS_REMOTE_DIR)',
  '  --db <path>             Remote SQLite DB path (or HACHIMI_VPS_REMOTE_DB)',
  '  --days <n>              Number of recent days to export (default: 14)',
  '  --no-composio           Disable live Composio connector pull on VPS',
  '  --batch-id <id>         Explicit batch ID',
  '  --out-dir <path>        Output directory outside repo (default: ~/.hachimi-evals/raw-staging/<batch-id>/)',
  '  -h, --help              Show help',
].join('\n')

export async function runPullRawCli(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      host: { type: 'string' },
      'ssh-key': { type: 'string' },
      'service-user': { type: 'string' },
      'ssh-user': { type: 'string' },
      'remote-dir': { type: 'string' },
      db: { type: 'string' },
      days: { type: 'string' },
      'no-composio': { type: 'boolean' },
      'batch-id': { type: 'string' },
      'out-dir': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })

  if (values.help) {
    process.stderr.write(PULL_RAW_HELP + '\n')
    return 0
  }

  let days: number | undefined
  if (values.days !== undefined) {
    if (!/^\d{1,4}$/u.test(values.days)) {
      throw new Error(`Invalid --days '${values.days}': expected positive integer`)
    }
    days = Number(values.days)
  }

  const result = await pullRawFromVps({
    host: values.host,
    sshKey: values['ssh-key'],
    serviceUser: values['service-user'],
    sshUser: values['ssh-user'],
    remoteDir: values['remote-dir'],
    remoteDbPath: values.db,
    days,
    noComposio: values['no-composio'],
    batchId: values['batch-id'],
    outputDir: values['out-dir'],
    env,
  })

  process.stdout.write(JSON.stringify({
    batchId: result.batchId,
    rawBundlePath: result.rawBundlePath,
    stats: result.stats,
  }) + '\n')
  return 0
}

if (import.meta.main) {
  try {
    process.exitCode = await runPullRawCli(process.argv.slice(2), process.env)
  } catch (error) {
    process.stderr.write(`pull-raw error: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
