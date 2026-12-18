import { createHash, randomUUID } from 'node:crypto'

export const chatTopicKeyMaxLength = 180

const hex64Pattern = /^[0-9a-f]{64}$/iu

export function normalizeChatTopicKey(raw: string): string {
  return raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\u3000]+/gu, ' ')
    .trim()
    .slice(0, chatTopicKeyMaxLength)
    .trim()
}

export function hashChatTopicKey(rawOrNormalized: string): string {
  const normalized = normalizeChatTopicKey(rawOrNormalized)
  if (!normalized) return ''
  return createHash('sha256').update(normalized).digest('hex')
}

export function formatTopicHashSuppression(rawOrNormalized: string, alreadyHashed = false): string {
  if (alreadyHashed) {
    const trimmed = rawOrNormalized.trim().toLowerCase()
    return hex64Pattern.test(trimmed) ? `topic_hash:${trimmed}` : ''
  }
  const digest = hashChatTopicKey(rawOrNormalized)
  return digest ? `topic_hash:${digest}` : ''
}

export function createSuppressedTombstoneTopicKey(): string {
  return `suppressed:${randomUUID()}`
}

export function parseMergedTopicHashes(rawJson: string | null | undefined): string[] {
  if (typeof rawJson !== 'string' || !rawJson.trim()) return []
  try {
    const parsed: unknown = JSON.parse(rawJson)
    if (!Array.isArray(parsed)) return []
    const hashes: string[] = []
    const seen = new Set<string>()
    for (const item of parsed) {
      if (typeof item !== 'string') continue
      const normalized = item.trim().toLowerCase()
      if (!hex64Pattern.test(normalized) || seen.has(normalized)) continue
      seen.add(normalized)
      hashes.push(normalized)
    }
    return hashes
  } catch {
    return []
  }
}

export function mergeTopicHashesFromRawKeys(
  existingJson: string | null | undefined,
  ...rawTopicKeys: string[]
): string[] {
  const hashes = parseMergedTopicHashes(existingJson)
  const seen = new Set(hashes)
  for (const input of rawTopicKeys) {
    if (typeof input !== 'string') continue
    const hash = hashChatTopicKey(input)
    if (!hash || seen.has(hash)) continue
    seen.add(hash)
    hashes.push(hash)
  }
  return hashes
}

export function mergePrecomputedTopicHashes(
  existingJson: string | null | undefined,
  ...precomputedHashes: string[]
): string[] {
  const hashes = parseMergedTopicHashes(existingJson)
  const seen = new Set(hashes)
  for (const input of precomputedHashes) {
    if (typeof input !== 'string') continue
    const trimmed = input.trim().toLowerCase()
    if (!hex64Pattern.test(trimmed) || seen.has(trimmed)) continue
    seen.add(trimmed)
    hashes.push(trimmed)
  }
  return hashes
}

export function mergeTopicHashes(
  existingJson: string | null | undefined,
  ...rawTopicKeys: string[]
): string[] {
  return mergeTopicHashesFromRawKeys(existingJson, ...rawTopicKeys)
}
