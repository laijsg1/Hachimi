import { z } from 'zod'

export const loginRecord = z.strictObject({ password: z.string(), totpSeed: z.string().optional() })

export function loginSecrets(value: string) {
  const { password, totpSeed } = loginRecord.parse(JSON.parse(value))
  return totpSeed ? [password, totpSeed, totpSeed.toLowerCase()] : [password]
}
