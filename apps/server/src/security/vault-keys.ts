import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { z } from 'zod'

export const defaultVaultKeysPath = '/etc/hachimi/gateway/vault.keys.json'
export const vaultIdentifier = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u)
const base64Key = z.string().regex(/^[A-Za-z0-9+/]{43}=$/u).refine((key) =>
  Buffer.from(key, 'base64').toString('base64') === key)
const keyringSchema = z.strictObject({ currentKeyId: vaultIdentifier, keys: z.record(vaultIdentifier, base64Key) })
  .refine(({ keys, currentKeyId }) => Object.hasOwn(keys, currentKeyId) && Object.keys(keys).length <= 2)

export function readPrivateFile(path: string, limit: number, permittedMode: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.size > limit || (info.mode & 0o777 & ~permittedMode)) throw new Error('private_file_invalid')
    const data = readFileSync(fd, 'utf8')
    if (Buffer.byteLength(data) > limit) throw new Error('private_file_invalid')
    return data
  } finally {
    closeSync(fd)
  }
}

export function readVaultKeys(path: string) {
  const parsed = keyringSchema.safeParse(JSON.parse(readPrivateFile(path, 8192, 0o640)))
  if (!parsed.success) throw new Error('vault_keyring_invalid')
  return parsed.data
}

export type VaultKeys = ReturnType<typeof readVaultKeys>
