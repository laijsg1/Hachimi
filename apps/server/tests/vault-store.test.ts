import { createHash, randomBytes } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createVaultStore } from '../src/security/vault-store.ts'
import { decrypt, encrypt } from '../src/security/vault-records.ts'

const old = randomBytes(32).toString('base64')
const next = randomBytes(32).toString('base64')
const binding = { recordId: 'account_1', kind: 'mcp', bindingHash: createHash('sha256').update('account https://mcp.test').digest('hex') }
const secret = 'vault-cleartext-sentinel'
let directory: string
let ciphertext: string
let keysPath: string
let vault: ReturnType<typeof createVaultStore>
function keys(currentKeyId: string, values: Record<string, string>) {
  writeFileSync(keysPath, JSON.stringify({ currentKeyId, keys: values }), { mode: 0o640 })
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'hachimi-vault-'))
  ciphertext = join(directory, 'vault.enc')
  keysPath = join(directory, 'vault.keys.json')
  vault = createVaultStore(directory, keysPath)
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))

it('authenticates key id, record id, kind and binding with AES-256-GCM AAD', () => {
  const ring = { currentKeyId: 'first', keys: { first: old, other: old } }
  const record = encrypt({ ...binding, version: 1, updatedAtMs: 0 }, Buffer.from(secret), ring)
  expect(Buffer.from(record.iv, 'base64')).toHaveLength(12)
  expect(Buffer.from(record.tag, 'base64')).toHaveLength(16)
  expect(decrypt(record, ring).toString()).toBe(secret)
  for (const override of [{ keyId: 'other' }, { recordId: 'other' }, { kind: 'other' }, { bindingHash: 'f'.repeat(64) }]) {
    expect(() => decrypt({ ...record, ...override }, ring)).toThrow()
  }
})

it('stores authenticated records in a separate 0600 file, and projects only write-only metadata', () => {
  expect(vault.status().status).toBe('unconfigured')
  keys('first', { first: old })
  const record = vault.write(binding, Buffer.from(secret), 42)
  expect(record).toEqual({ ...binding, keyId: 'first', version: 1, updatedAtMs: 42 })
  expect(vault.status()).toEqual({ status: 'ready', currentKeyId: 'first', records: [record] })
  expect(statSync(ciphertext).mode & 0o777).toBe(0o600)
  expect(readFileSync(ciphertext, 'utf8')).not.toContain(secret)
  expect(vault.use(binding, 1, (bytes) => bytes.toString())).toBe(secret)
  expect(() => vault.use({ ...binding, kind: secret }, 1, () => {})).toThrow(/^vault_binding_mismatch$/u)
})

it('retains the old ciphertext through a staged rotation interruption and verifies every record under the new key', () => {
  keys('first', { first: old })
  vault.write(binding, Buffer.from(secret), 0)
  const original = readFileSync(ciphertext)
  writeFileSync(ciphertext + '.new', '{ truncated', { mode: 0o600 })
  keys('second', { first: old, second: next })
  expect(createVaultStore(directory, keysPath).use(binding, 1, (bytes) => bytes.toString())).toBe(secret)
  expect(readFileSync(ciphertext)).toEqual(original)
  const second = { ...binding, recordId: 'account_2' }
  expect(vault.write(second, Buffer.from(secret)).keyId).toBe('second')
  expect(vault.status().records.map(({ keyId }) => keyId)).toEqual(['first', 'second'])
  expect(vault.rotate()).toEqual({ currentKeyId: 'second', verifiedRecords: 2 })
  keys('second', { second: next })
  const reopened = createVaultStore(directory, keysPath)
  expect(reopened.status().records.map(({ keyId }) => keyId)).toEqual(['second', 'second'])
  expect(reopened.use(binding, 1, (bytes) => bytes.toString())).toBe(secret)
})

it.each(['missing', 'wrong', 'corrupt-json', 'invalid-tag', 'swapped-records'] as const)(
  'locks on %s without overwriting ciphertext before explicit reset',
  (fault) => {
    keys('first', { first: old })
    vault.write(binding, Buffer.from(secret))
    vault.write({ ...binding, recordId: 'account_2' }, Buffer.from(secret))
    if (fault === 'missing') rmSync(keysPath)
    if (fault === 'wrong') keys('first', { first: next })
    if (fault === 'corrupt-json') writeFileSync(keysPath, '{ ' + secret)
    if (fault === 'invalid-tag' || fault === 'swapped-records') {
      const original = readFileSync(ciphertext, 'utf8')
      const parsed = JSON.parse(original)
      if (fault === 'invalid-tag') parsed.records[0].tag = Buffer.alloc(16).toString('base64')
      else parsed.records.reverse()
      writeFileSync(ciphertext, JSON.stringify(parsed))
    }
    const preserved = readFileSync(ciphertext)
    expect(vault.status()).toEqual({ status: 'locked', records: [] })
    for (const op of [() => vault.write(binding, Buffer.from(secret)), () => vault.rotate()]) {
      expect(op).toThrow(expect.objectContaining({ code: 'vault_locked', status: 503 }))
    }
    expect(readFileSync(ciphertext)).toEqual(preserved)
    expect(vault.resetLockedStore(() => 2).epoch).toBe(2)
    expect(() => readFileSync(ciphertext)).toThrow(expect.objectContaining({ code: 'ENOENT' }))
    keys('second', { second: next })
    expect(vault.status()).toEqual({ status: 'ready', currentKeyId: 'second', records: [] })
  },
)

it('authenticates even an empty vault and refuses symlinks and overly permissive files', () => {
  keys('first', { first: old })
  expect(vault.rotate().verifiedRecords).toBe(0)
  keys('first', { first: next })
  expect(vault.status().status).toBe('locked')
  keys('first', { first: old })
  const replacement = join(directory, 'other')
  copyFileSync(ciphertext, replacement)
  rmSync(ciphertext)
  symlinkSync(replacement, ciphertext)
  expect(vault.status().status).toBe('locked')
  writeFileSync(ciphertext + '.candidate', readFileSync(replacement), { mode: 0o644 })
  renameSync(ciphertext + '.candidate', ciphertext)
  expect(vault.status().status).toBe('locked')
})
