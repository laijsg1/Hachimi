import type { DomObservation } from './multimodal-types.ts'

export const REDACTED_MARKER = '[REDACTED]'

const PEM_BLOCK_PATTERN = new RegExp(
  ['-----BEGIN ', '(?:RSA |EC |OPENSSH |PGP |ENCRYPTED )?', 'PRIVATE KEY-----[\\s\\S]*?-----END ', '(?:RSA |EC |OPENSSH |PGP |ENCRYPTED )?', 'PRIVATE KEY-----'].join(''),
  'gu',
)

const PROVIDER_TOKEN_PATTERN = new RegExp(
  [
    '\\b(?:',
    'gh', 'p_[A-Za-z0-9]{16,}|',
    'github_', 'pat_[A-Za-z0-9_]{16,}|',
    'AI', 'za[0-9A-Za-z\\-_]{28,}|',
    'sk', '-(?:proj-|live-|test-)?[A-Za-z0-9\\-_]{20,}|',
    'xo', 'x[baprs]-[0-9A-Za-z\\-]{10,}|',
    'AK', 'IA[0-9A-Z]{16}',
    ')\\b',
  ].join(''),
  'gu',
)

const PAIRING_BUNDLE_PATTERN = /\bhachimi-pair-v1:[A-Za-z0-9+/_=-]{8,}/gu

const BEARER_HEADER_PATTERN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu

const AUTH_HEADER_PATTERN = /\b(Authorization\s*[:=]\s*["']?)(?:Bearer\s+|Basic\s+)?[^\s"',;}{]{8,}/giu

const COOKIE_HEADER_PATTERN = /\b((?:Set-)?Cookie\s*[:=]\s*)[^\r\n]+/giu

const SENSITIVE_QUERY_PARAM_PATTERN = /([?&;#](?:ws_?ticket|ticket|token|access_token|refresh_token|auth_?token|auth|api_?key|key|secret|password|ops_?token|control_?token|composio_?control_?token|vault_?key|pairing_?token|session_?token|code)=)([^&#\s"'<>]+)/giu

const SENSITIVE_KV_PATTERN = /(["']?(?:token|ticket|auth_?token|ops_?token|composio_?control_?token|control_?token|vault_?key(?:_?base64)?|api_?key|access_?token|refresh_?token|ws_?ticket|session_?token|pairing_?token|pairing_?bundle|client_?secret|private_?key|secret|password|cookie|set-cookie|authorization)["']?\s*[:=]\s*["']?)([^"',;\s}\]]{4,})/giu

const SENSITIVE_OBJECT_KEY_PATTERN = /(?:^|_|-)(?:auth|ops|control|composioControl|vault|api|access|refresh|session|pairing|ws)?(?:token|ticket|secret|password|passwd|cookie|authorization|privatekey|vaultkey|vaultkeybase64|apikey|bundle)$/iu

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

export function collectSecretVariants(extraSecrets?: readonly string[]): string[] {
  if (!extraSecrets || extraSecrets.length === 0) return []
  const variants = new Set<string>()
  for (const raw of extraSecrets) {
    const trimmed = raw.trim()
    if (trimmed.length < 6) continue
    variants.add(trimmed)
    const urlEncoded = encodeURIComponent(trimmed)
    if (urlEncoded !== trimmed && urlEncoded.length >= 6) {
      variants.add(urlEncoded)
    }
    const base64 = Buffer.from(trimmed, 'utf8').toString('base64')
    if (base64.length >= 8) {
      variants.add(base64)
    }
    const base64Url = Buffer.from(trimmed, 'utf8').toString('base64url')
    if (base64Url.length >= 8) {
      variants.add(base64Url)
    }
  }
  return [...variants].sort((a, b) => b.length - a.length)
}

export function redactForLlmAndArtifacts(
  text: string,
  extraSecrets?: readonly string[],
): string {
  if (!text) return text

  let output = text
  const secretVariants = collectSecretVariants(extraSecrets)
  for (const secret of secretVariants) {
    output = output.replace(new RegExp(escapeRegExp(secret), 'gu'), REDACTED_MARKER)
  }

  output = output.replace(PEM_BLOCK_PATTERN, REDACTED_MARKER)
  output = output.replace(PAIRING_BUNDLE_PATTERN, `hachimi-pair-v1:${REDACTED_MARKER}`)
  output = output.replace(PROVIDER_TOKEN_PATTERN, REDACTED_MARKER)
  output = output.replace(AUTH_HEADER_PATTERN, `$1${REDACTED_MARKER}`)
  output = output.replace(BEARER_HEADER_PATTERN, `$1${REDACTED_MARKER}`)
  output = output.replace(COOKIE_HEADER_PATTERN, `$1${REDACTED_MARKER}`)
  output = output.replace(SENSITIVE_QUERY_PARAM_PATTERN, `$1${REDACTED_MARKER}`)
  output = output.replace(SENSITIVE_KV_PATTERN, `$1${REDACTED_MARKER}`)

  return output
}

function isSensitiveKeyName(key: string): boolean {
  const compact = key.replace(/[^a-zA-Z0-9_-]/gu, '')
  if (!compact) return false
  if (SENSITIVE_OBJECT_KEY_PATTERN.test(compact)) return true
  const lower = compact.toLowerCase()
  return (
    lower === 'token'
    || lower === 'ticket'
    || lower === 'secret'
    || lower === 'password'
    || lower === 'cookie'
    || lower === 'set-cookie'
    || lower === 'authorization'
    || lower === 'apikey'
    || lower === 'vaultkey'
    || lower === 'vaultkeybase64'
    || lower === 'opstoken'
    || lower === 'authtoken'
    || lower === 'wsticket'
    || lower === 'composiocontroltoken'
    || lower === 'pairingbundle'
  )
}

export function redactUnknown<T>(
  value: T,
  extraSecrets?: readonly string[],
): T {
  const seen = new WeakSet<object>()

  function visit(current: unknown): unknown {
    if (typeof current === 'string') {
      return redactForLlmAndArtifacts(current, extraSecrets)
    }
    if (
      current === null
      || current === undefined
      || typeof current === 'number'
      || typeof current === 'boolean'
    ) {
      return current
    }
    if (current instanceof Error) {
      return {
        name: current.name,
        message: redactForLlmAndArtifacts(current.message, extraSecrets),
      }
    }
    if (Array.isArray(current)) {
      if (seen.has(current)) return '[Circular]'
      seen.add(current)
      return current.map((item) => visit(item))
    }
    if (typeof current === 'object') {
      if (seen.has(current)) return '[Circular]'
      seen.add(current)
      const result: Record<string, unknown> = {}
      for (const [key, entry] of Object.entries(current as Record<string, unknown>)) {
        if (isSensitiveKeyName(key)) {
          result[key] = typeof entry === 'string' || typeof entry === 'number'
            ? REDACTED_MARKER
            : entry === null || entry === undefined
              ? entry
              : REDACTED_MARKER
        } else {
          result[key] = visit(entry)
        }
      }
      return result
    }
    return current
  }

  return visit(value) as T
}

export type SensitiveScreenCheckResult = {
  readonly sensitive: boolean
  readonly reasons: readonly string[]
}

const SENSITIVE_URL_PATTERN = /(?:^|\/)(?:pair|pairing|vault|secrets?|credentials?|oauth\/callback|auth\/token)(?:[/?#]|$)/iu
const SENSITIVE_TEXT_PATTERNS: readonly { readonly reason: string; readonly pattern: RegExp }[] = [
  { reason: 'pairing_bundle_visible', pattern: /\bhachimi-pair-v1:/iu },
  { reason: 'pairing_qr_screen', pattern: /(?:scan\s+(?:this\s+)?qr|配对二维码|扫码配对|pairing\s+(?:qr|code|bundle))/iu },
  { reason: 'bearer_token_visible', pattern: /\bAuthorization\s*:\s*Bearer\s+\S+/iu },
  { reason: 'ws_ticket_visible', pattern: /\b(?:ws_?ticket|ticket|ops_?token|composio_?control_?token)=[^\s&#"']{4,}/iu },
  { reason: 'vault_key_visible', pattern: /\bvault_?key(?:_?base64)?\b/iu },
  { reason: 'credential_or_secret_modal', pattern: /(?:vault\s+(?:master\s+)?key|api\s+key|bearer\s+token|private\s+key|recovery\s+phrase|ops\s+token|密钥管理|导出私钥)/iu },
]
const SENSITIVE_ELEMENT_PATTERN = /(?:password|passcode|otp|one-time\s+code|api\s*key|secret\s*key|vault\s*key|bearer\s*token|pairing\s*(?:code|token|qr)|private\s*key|密码|验证码|密钥)/iu

export function isSensitiveScreenState(
  domMap: Pick<DomObservation, 'elements' | 'visibleTextSample' | 'title'>,
  url: string,
  extraSecrets?: readonly string[],
): SensitiveScreenCheckResult {
  const reasons = new Set<string>()

  if (SENSITIVE_URL_PATTERN.test(url)) {
    reasons.add('sensitive_url_route')
  }

  const elementNames = domMap.elements.map((el) => el.name).join('\n')
  const combinedText = `${url}\n${domMap.title}\n${domMap.visibleTextSample}\n${elementNames}`

  for (const check of SENSITIVE_TEXT_PATTERNS) {
    if (check.pattern.test(combinedText)) {
      reasons.add(check.reason)
    }
  }

  const secretVariants = collectSecretVariants(extraSecrets)
  for (const secret of secretVariants) {
    if (combinedText.includes(secret)) {
      reasons.add('registered_secret_visible')
      break
    }
  }

  for (const element of domMap.elements) {
    if (!element.visible) continue
    const descriptor = `${element.tag} ${element.role} ${element.name}`
    if (SENSITIVE_ELEMENT_PATTERN.test(descriptor)) {
      reasons.add('credential_form_element')
      break
    }
  }

  return {
    sensitive: reasons.size > 0,
    reasons: [...reasons],
  }
}

export function sanitizeDomObservation(
  obs: DomObservation,
  extraSecrets?: readonly string[],
): DomObservation {
  const redacted = redactUnknown(obs, extraSecrets)
  if (!redacted.sensitiveScreen) {
    return redacted
  }
  return {
    ...redacted,
    title: '[SENSITIVE SCREEN]',
    visibleTextSample: '[SENSITIVE SCREEN REDACTED]',
    elements: redacted.elements.map((el) => ({
      ...el,
      name: '[REDACTED_SENSITIVE_ELEMENT]',
    })),
    geometry: {
      ...redacted.geometry,
      clippedContainers: redacted.geometry.clippedContainers.map((c) => ({
        ...c,
        selectorHint: redactForLlmAndArtifacts(c.selectorHint, extraSecrets),
      })),
    },
  }
}
