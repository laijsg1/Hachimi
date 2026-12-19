import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export type FuzzDirection = 'server->client' | 'client->server'
export type FuzzHoldReleaseReason = 'manual' | 'timeout' | 'closed'

export type FuzzHoldFilter = {
  direction?: FuzzDirection
  type?: string
  sessionId?: string
  turnId?: string
  connectionGeneration?: number
  matchText?: string
  timeoutMs?: number
  reachTimeoutMs?: number
}

export type FuzzHoldOutcome = {
  holdId: string
  filter: Omit<FuzzHoldFilter, 'timeoutMs' | 'reachTimeoutMs'>
  matchedCount: number
  matchedFrameType: string | null
  releasedBy: FuzzHoldReleaseReason
  heldAtMs: number
  releasedAtMs: number
}

export type FuzzWsEvent = {
  atMs: number
  path: string
  generation: number
  kind: 'open' | 'close' | 'error' | 'hold_matched' | 'hold_released' | 'frame' | 'reconnect_blocked' | 'upgrade_rejected'
  direction?: FuzzDirection
  frameType?: string
  sessionId?: string
  turnId?: string
  code?: number
  reason?: string
  expected?: boolean
  detail?: string
}

export type FuzzHardError = {
  atMs: number
  source: 'proxy' | 'ws' | 'http' | 'pageerror' | 'console' | 'response' | 'unhandledrejection' | 'resource_error'
  kind?: string
  message: string
  path?: string
  detail?: string
  status?: number
  code?: number
}

export type FuzzTraceAction = {
  seq: number
  atMs: number
  kind:
    | 'click'
    | 'fill'
    | 'press'
    | 'select'
    | 'resize'
    | 'reload'
    | 'navigate'
    | 'proxy_hold'
    | 'proxy_release'
    | 'proxy_disconnect'
    | 'proxy_block_reconnect'
    | 'custom'
  target?: string
  value?: string
  viewport?: { width: number; height: number }
  scenario?: string
  detail?: Record<string, unknown>
}

export type FuzzTraceEvent = {
  atMs: number
  kind: string
  scenario?: string
  detail?: Record<string, unknown>
}

export type FuzzTraceArtifact = {
  version: 1
  createdAt: string
  seed: number
  scenario?: string
  proxyOrigin?: string
  meta?: Record<string, unknown>
  actions: FuzzTraceAction[]
  events: FuzzTraceEvent[]
  hardErrors: FuzzHardError[]
  holdOutcomes: FuzzHoldOutcome[]
  wsGenerations: Record<string, number>
}

const REDACTED = '[REDACTED]'

const SENSITIVE_QUERY_KEYS = new Set([
  'ticket',
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'code',
  'state',
  'key',
  'api_key',
  'apikey',
  'secret',
  'password',
  'auth',
  'authorization',
  'pairing',
  'ops_token',
  'composio_key',
  'vault_key',
  'cookie',
])

const SENSITIVE_NORMALIZED_KEYS = new Set([
  'authorization',
  'cookie',
  'setcookie',
  'token',
  'authtoken',
  'bearertoken',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'opstoken',
  'composiokey',
  'composioprojectkey',
  'composiocontroltoken',
  'vaultkey',
  'vaultkeys',
  'vaultkeypath',
  'apikey',
  'secret',
  'password',
  'passwd',
  'ticket',
  'pairing',
  'pairingcode',
  'bearer',
  'privatekey',
  'xapikey',
  'xauthtoken',
  'oauthcode',
  'oauthstate',
])

const PAIRING_CODE_PATTERN = /\bhachimi-pair-v\d+:[A-Za-z0-9._~+/=-]+/gu
const HACHIMI_DEVICE_TOKEN_PATTERN = /\bhch_dev_[A-Za-z0-9._-]+\b/gu
const BEARER_PATTERN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/giu
const COOKIE_HEADER_LINE_PATTERN = /(^|[^A-Za-z0-9])(Cookie|Set-Cookie)\s*:\s*[^\r\n]+/giu
const AUTH_HEADER_LINE_PATTERN = /\b(Authorization|X-Api-Key|X-Auth-Token)\s*:\s*[^\r\n,;"']+/giu
const INLINE_QUERY_PARAM_PATTERN = /([?&#])(ticket|token|access_token|refresh_token|id_token|code|state|key|api_key|apikey|secret|password|auth|authorization|pairing|ops_token|composio_key|vault_key)=([^&#\s"'`]+)/giu
const JSON_SECRET_FIELD_PATTERN = /("(?:token|authToken|bearerToken|accessToken|access_token|refreshToken|refresh_token|opsToken|composioKey|composioControlToken|vaultKey[A-Za-z0-9_-]*|apiKey|api_key|secret|password|cookie|set-cookie|ticket|pairing|pairingCode|code|state|authorization|k1)"\s*:\s*")([^"]+)(")/giu
const PLATFORM_TOKEN_PATTERN = new RegExp(
  '\\b(?:' + ['ghp_', 'github_pat_', 'AIza', 'sk-(?:proj-|live-|test-)?', 'xox[baprs]-', 'AKIA'].join('|') + ')[A-Za-z0-9_-]{14,}\\b',
  'gu',
)
const PEM_HEADER_PATTERN = new RegExp(
  '-----BEGIN (?:RSA |EC |OPENSSH |PGP |ENCRYPTED )?' + 'PRIVATE KEY-----[\\s\\S]*?(?:-----END [A-Z ]+-----|$)',
  'gu',
)

function normalizeKey(key: string): string {
  return key.replace(/[-_]/gu, '').toLowerCase()
}

function isSensitiveKey(key: string): boolean {
  const norm = normalizeKey(key)
  if (SENSITIVE_NORMALIZED_KEYS.has(norm)) return true
  if (norm.startsWith('vaultkey')) return true
  if (norm.endsWith('token') || norm.endsWith('secret') || norm.endsWith('password') || norm.endsWith('apikey')) return true
  return false
}

export function redactUrlQuery(input: string): string {
  if (!input) return input
  try {
    const isAbsolute = /^[a-z][a-z0-9+.-]*:\/\//iu.test(input)
    const parsed = new URL(input, isAbsolute ? undefined : 'http://127.0.0.1')
    let changed = false
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, REDACTED)
        changed = true
      }
    }
    if (parsed.hash) {
      const scrubbedHash = parsed.hash.replace(INLINE_QUERY_PARAM_PATTERN, `$1$2=${REDACTED}`)
      if (scrubbedHash !== parsed.hash) {
        parsed.hash = scrubbedHash
        changed = true
      }
    }
    if (parsed.password) {
      parsed.password = REDACTED
      changed = true
    }
    if (!changed) return input
    if (isAbsolute) return parsed.toString()
    return parsed.pathname + parsed.search + parsed.hash
  } catch {
    return input.replace(INLINE_QUERY_PARAM_PATTERN, `$1$2=${REDACTED}`)
  }
}

export function redactSensitiveText(input: string): string {
  if (!input) return input
  return input
    .replace(PEM_HEADER_PATTERN, REDACTED)
    .replace(PAIRING_CODE_PATTERN, `hachimi-pair-v1:${REDACTED}`)
    .replace(HACHIMI_DEVICE_TOKEN_PATTERN, REDACTED)
    .replace(JSON_SECRET_FIELD_PATTERN, `$1${REDACTED}$3`)
    .replace(COOKIE_HEADER_LINE_PATTERN, `$1$2: ${REDACTED}`)
    .replace(BEARER_PATTERN, `$1${REDACTED}`)
    .replace(AUTH_HEADER_LINE_PATTERN, `$1: ${REDACTED}`)
    .replace(INLINE_QUERY_PARAM_PATTERN, `$1$2=${REDACTED}`)
    .replace(PLATFORM_TOKEN_PATTERN, REDACTED)
}

function redactMapLeaves(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (depth > 16) return '[TRUNCATED]'
  if (value === null || typeof value !== 'object') return REDACTED
  if (seen.has(value)) return '[CIRCULAR]'
  seen.add(value)
  if (Array.isArray(value)) return value.map(() => REDACTED)
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    out[k] = v !== null && typeof v === 'object' ? redactMapLeaves(v, seen, depth + 1) : REDACTED
  }
  return out
}

function redactRecursive(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (depth > 16) return '[TRUNCATED]'
  if (typeof value === 'string') return redactSensitiveText(value)
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return '[CIRCULAR]'
  seen.add(value)
  if (Array.isArray(value)) {
    return value.map((item) => redactRecursive(item, seen, depth + 1))
  }
  const output: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    const norm = normalizeKey(key)
    if (norm === 'keys' && entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
      output[key] = redactMapLeaves(entry, seen, depth + 1)
    } else if (norm === 'code' && typeof entry === 'string') {
      output[key] = REDACTED
    } else if (isSensitiveKey(key)) {
      output[key] = REDACTED
    } else if (key === 'url' && typeof entry === 'string') {
      output[key] = redactSensitiveText(redactUrlQuery(entry))
    } else {
      output[key] = redactRecursive(entry, seen, depth + 1)
    }
  }
  return output
}

export function redactSensitiveObject<T>(value: T): T {
  return redactRecursive(value, new WeakSet<object>(), 0) as T
}

export async function writeTraceArtifact(filePath: string, artifact: FuzzTraceArtifact): Promise<void> {
  const sanitized = redactSensitiveObject(artifact)
  await mkdir(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`
  try {
    await writeFile(tmpPath, JSON.stringify(sanitized, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    await rename(tmpPath, filePath)
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw error
  }
}

export async function readTraceArtifact(filePath: string): Promise<FuzzTraceArtifact> {
  const raw = await readFile(filePath, 'utf8')
  const parsed: unknown = JSON.parse(raw)
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('Invalid fuzz trace artifact: expected JSON object')
  }
  const candidate = parsed as Partial<FuzzTraceArtifact>
  if (candidate.version !== 1 || !Array.isArray(candidate.actions) || typeof candidate.seed !== 'number') {
    throw new Error('Invalid fuzz trace artifact: missing version=1, numeric seed, or actions array')
  }
  return {
    version: 1,
    createdAt: typeof candidate.createdAt === 'string' ? candidate.createdAt : new Date(0).toISOString(),
    seed: candidate.seed,
    scenario: typeof candidate.scenario === 'string' ? candidate.scenario : undefined,
    proxyOrigin: typeof candidate.proxyOrigin === 'string' ? candidate.proxyOrigin : undefined,
    meta: candidate.meta && typeof candidate.meta === 'object' ? candidate.meta : undefined,
    actions: candidate.actions,
    events: Array.isArray(candidate.events) ? candidate.events : [],
    hardErrors: Array.isArray(candidate.hardErrors) ? candidate.hardErrors : [],
    holdOutcomes: Array.isArray(candidate.holdOutcomes) ? candidate.holdOutcomes : [],
    wsGenerations: candidate.wsGenerations && typeof candidate.wsGenerations === 'object' ? candidate.wsGenerations : {},
  }
}
