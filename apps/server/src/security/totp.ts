import { createHmac } from 'node:crypto'
import { vaultTotpSeedSchema } from '@hachimi/protocol'

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const period = 30

function decodeBase32(seed: string) {
  const normalized = vaultTotpSeedSchema.safeParse(seed)
  if (!normalized.success) throw new Error('vault_totp_seed_invalid')
  const key = Buffer.alloc(Math.floor(normalized.data.length * 5 / 8))
  let bits = 0
  let value = 0
  let index = 0
  for (const character of normalized.data) {
    value = (value << 5) | alphabet.indexOf(character)
    bits += 5
    if (bits < 8) continue
    bits -= 8
    key[index++] = value >>> bits
    value &= (1 << bits) - 1
  }
  return key
}

export function generateTotp(seed: string, nowMs = Date.now()) {
  const seconds = Math.floor(nowMs / 1000)
  if (!Number.isSafeInteger(seconds) || seconds < 0) throw new Error('vault_totp_time_invalid')
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(seconds / period)))
  const key = decodeBase32(seed)
  try {
    const digest = createHmac('sha1', key).update(counter).digest()
    const offset = digest[digest.length - 1]! & 15
    const value = (digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000
    return { code: String(value).padStart(6, '0'), expiresInSeconds: period - seconds % period }
  } finally {
    key.fill(0)
  }
}
