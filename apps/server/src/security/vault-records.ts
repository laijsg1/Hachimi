import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import { readPrivateFile, vaultIdentifier } from './vault-keys.ts'
import type { VaultKeys } from './vault-keys.ts'

const bindingHash = z.string().regex(/^[a-f0-9]{64}$/u)
export const recordBinding = z.strictObject({ recordId: vaultIdentifier, kind: vaultIdentifier, bindingHash })
const metadata = recordBinding.extend({
  keyId: vaultIdentifier, version: z.number().int().positive(), updatedAtMs: z.number().int().nonnegative(),
})
const encrypted = metadata.extend({
  iv: z.string().length(16), tag: z.string().length(24), ciphertext: z.string().max(350000),
})
export const vaultEnvelopeSchema = z.strictObject({ version: z.literal(1), records: z.array(encrypted).max(2048), manifest: encrypted })
export type RecordBinding = z.infer<typeof recordBinding>
export type RecordMetadata = z.infer<typeof metadata>
type Encrypted = z.infer<typeof encrypted>
export type VaultFile = z.infer<typeof vaultEnvelopeSchema>
export const vaultFileLimit = 16 * 1024 * 1024

function aad(record: RecordMetadata) {
  return Buffer.from(`v1|${record.keyId}|${record.recordId}|${record.kind}|${record.bindingHash}`)
}

export function encrypt(header: Omit<RecordMetadata, 'keyId'>, secret: Uint8Array, keys: VaultKeys): Encrypted {
  const keyId = keys.currentKeyId
  const iv = randomBytes(12)
  const record = { ...header, keyId }
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(keys.keys[keyId]!, 'base64'), iv)
  cipher.setAAD(aad(record))
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()])
  return { ...record, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') }
}

function decode(value: string, length?: number) {
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value || (length !== undefined && bytes.length !== length)) throw new Error('vault_invalid')
  return bytes
}

export function decrypt(record: Encrypted, keys: VaultKeys) {
  if (!Object.hasOwn(keys.keys, record.keyId)) throw new Error('vault_invalid')
  const key = Buffer.from(keys.keys[record.keyId]!, 'base64')
  const decipher = createDecipheriv('aes-256-gcm', key, decode(record.iv, 12))
  decipher.setAAD(aad(record))
  decipher.setAuthTag(decode(record.tag, 16))
  return Buffer.concat([decipher.update(decode(record.ciphertext)), decipher.final()])
}

function manifestBinding(records: Encrypted[]) {
  return {
    recordId: 'manifest', kind: 'vault_manifest', version: 1, updatedAtMs: 0,
    bindingHash: createHash('sha256').update(JSON.stringify(records.map((record) => [
      record.recordId, record.kind, record.bindingHash, record.keyId, record.version, record.updatedAtMs,
      record.iv, record.tag, record.ciphertext,
    ]))).digest('hex'),
  }
}

export function sealVault(records: Encrypted[], keys: VaultKeys): VaultFile {
  return { version: 1, records, manifest: encrypt(manifestBinding(records), Buffer.alloc(0), keys) }
}

export function verifyVault(path: string, keys: VaultKeys) {
  const parsed = vaultEnvelopeSchema.safeParse(JSON.parse(readPrivateFile(path, vaultFileLimit, 0o600)))
  if (!parsed.success) throw new Error('vault_invalid')
  const { manifest, records } = parsed.data
  const expected = manifestBinding(records)
  if (manifest.recordId !== expected.recordId || manifest.kind !== expected.kind
    || manifest.bindingHash !== expected.bindingHash || manifest.version !== 1 || manifest.updatedAtMs !== 0
    || decrypt(manifest, keys).length || new Set(records.map(({ recordId }) => recordId)).size !== records.length) {
    throw new Error('vault_invalid')
  }
  for (const record of records) decrypt(record, keys).fill(0)
  return parsed.data
}

export function recordMetadata({ recordId, kind, keyId, bindingHash, version, updatedAtMs }: Encrypted): RecordMetadata {
  return { recordId, kind, keyId, bindingHash, version, updatedAtMs }
}
