import { vaultEntryCreateSchema, vaultEntryPatchSchema } from '@hachimi/protocol'
import { expect, it } from 'vitest'
import { generateTotp } from '../src/security/totp.ts'

const seed = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'

it.each([
  [59, '287082', 1],
  [1111111109, '081804', 1],
  [1111111111, '050471', 29],
  [1234567890, '005924', 30],
  [2000000000, '279037', 10],
  [20000000000, '353130', 10],
] as const)('matches the final six digits of the RFC 6238 SHA-1 vector at %i', (seconds, code, expiresInSeconds) => {
  expect(generateTotp(seed, seconds * 1000)).toEqual({ code, expiresInSeconds })
})

it('normalizes grouped exports consistently when saving, updating and generating a code', () => {
  const grouped = 'gezd gnbv-gy3t qojq\tgezd-gnbv gy3t-qojq'
  expect(vaultEntryCreateSchema.parse({ kind: 'login', label: 'Login', username: 'me', password: 'password', totpSeed: grouped }))
    .toMatchObject({ totpSeed: seed })
  expect(vaultEntryPatchSchema.parse({ totpSeed: grouped })).toEqual({ totpSeed: seed })
  expect(generateTotp(grouped, 59999)).toEqual({ code: '287082', expiresInSeconds: 1 })
  expect(generateTotp(grouped, 60000).expiresInSeconds).toBe(30)
  expect(generateTotp('M-Y== == ==', 0)).toEqual(generateTotp('MY', 0))
  for (const malformed of ['0Q', 'MZ', 'A', 'M=Y', ' -- ', 'ſA']) {
    expect(vaultEntryPatchSchema.safeParse({ totpSeed: malformed }).success).toBe(false)
    expect(() => generateTotp(malformed, 0)).toThrow('vault_totp_seed_invalid')
  }
})
