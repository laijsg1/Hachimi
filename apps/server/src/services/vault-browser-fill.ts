import { z } from 'zod'
import type { openDatabase } from '../db/database.ts'
import { getVaultEntry, listVaultEntries } from '../db/vault-entries.ts'
import { generateTotp } from '../security/totp.ts'
import { loginRecord } from '../security/vault-login-record.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { VaultError } from '../security/vault-store.ts'
import { BrokerError } from './broker-http.ts'
import { cleanValue, withRedactor } from './connector-redaction.ts'
import { DesktopControlHttpError, type DesktopControlClient } from './desktop-control-client.ts'
import type { DesktopMcpBridge } from './desktop-mcp-bridge.ts'
import { fillVaultPage } from './vault-browser-page.ts'

const credentialId = z.uuid()
export const vaultLoginsInput = z.strictObject({})
const selector = z.string().trim().min(1).max(1024).optional()
export const loginFillInput = z.strictObject({
  credentialId, usernameSelector: selector, passwordSelector: selector, submitSelector: selector,
})
export const totpFillInput = z.strictObject({ credentialId, codeSelector: selector })

type Session = Awaited<ReturnType<DesktopMcpBridge['openSession']>>
type Db = ReturnType<typeof openDatabase>
const evaluateResult = z.object({ isError: z.boolean().optional(), content: z.array(z.object({ type: z.string(), text: z.string().optional() })) })
const filledCodes = new WeakMap<VaultStore, Map<string, number>>()
const filledPasswords = new WeakMap<VaultStore, Set<string>>()

function parse<T>(schema: z.ZodType<T>, args: unknown) {
  const result = schema.safeParse(args)
  if (!result.success) throw new BrokerError(400, 'broker_params_invalid')
  return result.data
}

function reply(value: unknown) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], isError: false }
}

function extractVaultReply(text: string) {
  for (const rawLine of text.split(/\r?\n/u)) {
    let candidate = rawLine.trim().replace(/^`+|`+$/gu, '').trim()
    if (!candidate) continue
    if (candidate.startsWith('"') && candidate.endsWith('"')) {
      try {
        const unquoted = JSON.parse(candidate)
        if (typeof unquoted === 'string') candidate = unquoted
      } catch {
        // Fall through to direct regex match if not a valid JSON string literal.
      }
    }
    const value = /^"?HACHIMI_VAULT=([^"\r\n]+)"?$/u.exec(candidate)?.[1]
    if (value) return value
  }
}

async function evaluate(session: Session, expression: string, signal: AbortSignal) {
  try {
    const parsed = evaluateResult.parse(await session.callTool('browser_evaluate', { function: expression }, signal))
    if (!parsed.isError) {
      for (const { type, text } of parsed.content) {
        if (type !== 'text' || !text) continue
        const value = extractVaultReply(text)
        if (value) return value
      }
    }
  } catch {
    signal.throwIfAborted()
  }
  throw new BrokerError(502, 'vault_browser_fill_failed')
}

export function listVaultLogins(db: Db, vault: VaultStore, args: unknown) {
  parse(vaultLoginsInput, args)
  vault.assertReady()
  return reply(listVaultEntries(db).flatMap(({ id, kind, label, siteOrigin, username, hasTotp }) =>
    kind === 'login' ? [{ id, label, site: siteOrigin ?? null, username, hasTotp }] : []))
}

export function scrubDesktopReply(vault: VaultStore, result: unknown) {
  const now = Date.now()
  const codes = filledCodes.get(vault)
  for (const [code, expires] of codes ?? []) if (expires <= now) codes?.delete(code)
  const credentials = [...filledPasswords.get(vault) ?? [], ...codes?.keys() ?? []]
  try {
    return withRedactor(vault, (redact) => cleanValue(result, redact), { allowUnconfigured: true, credentials })
  } catch (error) {
    if (!(error instanceof VaultError) || error.code !== 'vault_locked') throw error
    return cleanValue(result, (text) => credentials.reduce((clean, secret) => clean.replaceAll(secret, '[已隐藏]'), text))
  }
}

function originMatches(pageOrigin: string, siteOrigin: string) {
  if (pageOrigin === siteOrigin) return true
  try {
    const page = new URL(pageOrigin)
    const saved = new URL(siteOrigin)
    if (page.protocol !== 'https:' || saved.protocol !== 'https:' || page.port !== saved.port) return false
    if (!saved.hostname.includes('.') || saved.hostname.includes(':') || /^\d+(?:\.\d+){3}$/u.test(saved.hostname)) return false
    return page.hostname.endsWith('.' + saved.hostname)
  } catch {
    return false
  }
}

export async function fillVaultBrowser(db: Db, vault: VaultStore, session: Session, name: 'browser_fill_vault_login' | 'browser_fill_vault_totp',
  args: unknown, signal: AbortSignal, fence: () => void,
  binding?: { scopeId?: string; grantGen?: number; strictVaultTransaction?: boolean; control?: Pick<DesktopControlClient, 'vaultInspect' | 'vaultFill'> }) {
  const { credentialId, ...selectors } = parse(name === 'browser_fill_vault_login' ? loginFillInput : totpFillInput, args)
  vault.assertReady()
  const entry = getVaultEntry(db, credentialId)
  if (entry?.kind !== 'login' || entry.username === undefined) throw new BrokerError(404, 'vault_entry_missing')
  const scope = binding?.scopeId && binding.grantGen !== undefined && binding.control
    ? { scopeId: binding.scopeId, grantGen: binding.grantGen } : undefined
  const control = binding?.control
  if (binding?.strictVaultTransaction && (!scope || !control)) {
    throw new BrokerError(502, 'vault_browser_inspect_failed')
  }
  const inspect = scope && control ? await control.vaultInspect(scope, signal).catch((error: unknown) => {
    if (error instanceof DesktopControlHttpError && error.status === 404 && ['http_404', 'not_found'].includes(error.code)) {
      if (binding?.strictVaultTransaction) throw new BrokerError(502, 'vault_browser_inspect_failed')
      return undefined
    }
    if (error instanceof DesktopControlHttpError && error.status === 409) throw new BrokerError(409, 'vault_stale_context')
    throw new BrokerError(502, 'vault_browser_inspect_failed')
  }) : undefined
  if (binding?.strictVaultTransaction && !inspect) {
    throw new BrokerError(502, 'vault_browser_inspect_failed')
  }
  const origin = inspect?.origin ?? await evaluate(session, "() => 'HACHIMI_' + 'VAULT=' + (location.protocol === 'https:' ? location.origin : 'invalid_origin')", signal)
  fence()
  if (!origin.startsWith('https://') || (entry.siteOrigin && !originMatches(origin, entry.siteOrigin))) throw new BrokerError(403, 'vault_origin_mismatch')
  const current = getVaultEntry(db, credentialId)
  if (current?.recordId !== entry.recordId || current.siteOrigin !== entry.siteOrigin || current.username !== entry.username) {
    throw new BrokerError(409, 'vault_entry_changed')
  }
  const { password, totpSeed } = vault.use(entry, entry.recordVersion, (bytes) => loginRecord.parse(JSON.parse(bytes.toString('utf8'))))
  const requestedAt = Date.now()
  const totp = name === 'browser_fill_vault_totp' && totpSeed ? generateTotp(totpSeed, requestedAt) : undefined
  if (name === 'browser_fill_vault_totp' && !totp) throw new BrokerError(404, 'vault_totp_missing')
  if (totp) {
    const codes = filledCodes.get(vault) ?? new Map()
    codes.set(totp.code, Date.now() + 60_000)
    filledCodes.set(vault, codes)
  } else if (password) {
    const values = filledPasswords.get(vault) ?? new Set()
    values.add(password)
    values.add(JSON.stringify(password).slice(1, -1))
    values.add(new URLSearchParams({ value: password }).toString().slice('value='.length))
    filledPasswords.set(vault, values)
  }
  const fields = totp ? { ...selectors, code: totp.code } : { ...selectors, username: entry.username, password }
  const fill = scope && control && inspect
    ? (await control.vaultFill({ ...scope, tokenId: inspect.tokenId, expectedOrigin: origin, fields }, signal).catch((error: unknown) => {
      if (error instanceof DesktopControlHttpError) {
        if (error.status === 409) throw new BrokerError(409, 'vault_stale_context')
        if (error.status === 403) throw new BrokerError(403, 'vault_origin_mismatch')
        if (error.status === 422) throw new BrokerError(422, 'vault_browser_input_missing')
      }
      throw new BrokerError(502, 'submitSelector' in fields && fields.submitSelector ? 'vault_unknown_outcome_do_not_retry' : 'vault_browser_fill_failed')
    })).status
    : await evaluate(session, '() => (' + fillVaultPage.toString() + ')(' + JSON.stringify(origin) + ',' + JSON.stringify(fields) + ')', signal)
  fence()
  if (fill === 'unknown_outcome') throw new BrokerError(502, 'vault_unknown_outcome_do_not_retry')
  if (fill === 'stale_context') throw new BrokerError(409, 'vault_stale_context')
  if (fill === 'origin_mismatch') throw new BrokerError(403, 'vault_origin_mismatch')
  if (fill === 'input_missing') throw new BrokerError(422, 'vault_browser_input_missing')
  const step = fill === 'filled' ? 'both' : fill === 'filled_username' ? 'username' : fill === 'filled_password' ? 'password' : undefined
  if (!step) throw new BrokerError(502, 'vault_browser_fill_failed')
  if (!totp) return reply({ filled: true, step, origin, hasTotp: entry.hasTotp })
  const expiresInSeconds = Math.max(0, totp.expiresInSeconds - (Math.floor(Date.now() / 1000) - Math.floor(requestedAt / 1000)))
  return reply({ filled: true, expiresInSeconds })
}
