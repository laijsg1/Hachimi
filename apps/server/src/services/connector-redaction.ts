import { VaultError } from '../security/vault-store.ts'
import type { VaultStore } from '../security/vault-store.ts'

export function withRedactor<T>(vault: VaultStore, use: (redact: (text: string) => string) => T,
  options?: { allowUnconfigured?: boolean; credentials?: readonly string[] }) {
  const scrub = (values: string[]) => {
    const raw = [...values, ...options?.credentials ?? []].flatMap((value) => [value, /^Bearer (.+)$/iu.exec(value)?.[1] ?? '']).filter(Boolean)
    const secrets = [...new Set(raw.flatMap((value) => [value, encodeURIComponent(value)]))]
      .sort((a, b) => b.length - a.length)
    return use((text) => {
      for (const secret of secrets) text = text.replaceAll(secret, '[已隐藏]')
      return text
        .replace(/\bBearer[ \t]+[A-Za-z0-9._~+\/=-]+/giu, '[已隐藏]')
        .replace(/\bhch_dev_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/gu, '[已隐藏]')
    })
  }
  try {
    return vault.withSecrets(scrub)
  } catch (error) {
    if (options?.allowUnconfigured && error instanceof VaultError && error.code === 'vault_unconfigured') return scrub([])
    throw error
  }
}

export function cleanValue(value: unknown, redact: (text: string) => string, depth = 0): unknown {
  if (depth > 32) return null
  if (typeof value === 'string') return redact(value)
  if (typeof value === 'number' && redact(String(value)) !== String(value)) return null
  if (Array.isArray(value)) return value.map((item: unknown) => cleanValue(item, redact, depth + 1))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([key]) => redact(key) === key)
    .map(([key, item]) => [key, cleanValue(item, redact, depth + 1)]))
  return value
}
