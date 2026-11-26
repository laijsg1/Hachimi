import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { isMissing, removeFile, replaceFile, syncParent } from './durable-file.ts'
import { loginSecrets } from './vault-login-record.ts'
import { defaultVaultKeysPath, readVaultKeys } from './vault-keys.ts'
import { decrypt, encrypt, recordBinding, recordMetadata, sealVault, vaultFileLimit, verifyVault } from './vault-records.ts'
import type { RecordBinding } from './vault-records.ts'

export class VaultError extends Error {
  readonly code: 'vault_locked' | 'vault_unconfigured' | 'vault_binding_mismatch' | 'vault_write_failed' | 'vault_not_locked'
  readonly status: number

  constructor(code: VaultError['code'], status = 503) {
    super(code)
    this.code = code
    this.status = status
  }
}

export function createVaultStore(directory: string, keysPath = defaultVaultKeysPath) {
  const path = join(directory, 'vault.enc')

  function load() {
    let exists = true
    try {
      lstatSync(path)
    } catch (error) {
      if (!isMissing(error)) return { status: 'locked' } as const
      exists = false
    }
    try {
      const keys = readVaultKeys(keysPath)
      return { status: 'ready', keys, file: exists ? verifyVault(path, keys) : undefined } as const
    } catch (error) {
      return { status: !exists && isMissing(error) ? 'unconfigured' : 'locked' } as const
    }
  }

  function ready() {
    const store = load()
    if (store.status !== 'ready') throw new VaultError(store.status === 'locked' ? 'vault_locked' : 'vault_unconfigured')
    return store
  }

  function persist(keys: ReturnType<typeof readVaultKeys>, records: ReturnType<typeof verifyVault>['records']) {
    try {
      const data = JSON.stringify(sealVault(records, keys))
      if (Buffer.byteLength(data) > vaultFileLimit) throw new Error('vault_limit')
      replaceFile(path, data, { mode: 0o600, verify(temporary) {
        const verified = verifyVault(temporary, keys)
        if (verified.manifest.keyId !== keys.currentKeyId) throw new Error('vault_invalid')
      } })
    } catch {
      throw new VaultError('vault_write_failed')
    }
  }

  function write(binding: RecordBinding, secret: Uint8Array, now: number, revision?: number) {
    const { keys, file } = ready()
    const parsed = recordBinding.safeParse(binding)
    if (!parsed.success || secret.byteLength > 256 * 1024 || !Number.isSafeInteger(now) || now < 0) {
      throw new VaultError('vault_write_failed', 400)
    }
    const current = file?.records.find(({ recordId }) => recordId === binding.recordId)
    if (revision !== undefined && (current || !Number.isSafeInteger(revision) || revision < 1)) throw new VaultError('vault_write_failed')
    const record = encrypt({ ...parsed.data, version: revision ?? (current?.version ?? 0) + 1, updatedAtMs: now }, secret, keys)
    persist(keys, [...(file?.records.filter(({ recordId }) => recordId !== binding.recordId) ?? []), record])
    return recordMetadata(record)
  }

  return {
    assertReady() { ready() },
    status() {
      const state = load()
      return state.status === 'ready' ? {
        status: state.status, currentKeyId: state.keys.currentKeyId,
        records: state.file?.records.map(recordMetadata) ?? [],
      } : { status: state.status, records: [] }
    },
    write(binding: RecordBinding, secret: Uint8Array, now = Date.now()) {
      return write(binding, secret, now)
    },
    writeRevision(binding: RecordBinding, secret: Uint8Array, revision: number, now: number) {
      return write(binding, secret, now, revision)
    },
    collectEntries(removed: readonly (RecordBinding & { recordVersion: number })[]) {
      const { keys, file } = ready()
      if (!file || !removed.length) return
      const pending = new Map(removed.map((record) => [record.recordId, record]))
      const records = file.records.filter(({ kind, recordId, bindingHash, version }) => {
        const ref = pending.get(recordId)
        return (kind !== 'login' && kind !== 'api_credential') || ref?.kind !== kind || ref.bindingHash !== bindingHash
          || ref.recordVersion !== version
      })
      if (records.length !== file.records.length) persist(keys, records)
    },
    use<T>(binding: RecordBinding, version: number, consume: (value: Buffer) => T): T {
      const { keys, file } = ready()
      const record = file?.records.find(({ recordId }) => recordId === binding.recordId)
      if (!record || record.kind !== binding.kind || record.bindingHash !== binding.bindingHash || record.version !== version) {
        throw new VaultError('vault_binding_mismatch', 409)
      }
      const secret = decrypt(record, keys)
      try {
        return consume(secret)
      } finally {
        secret.fill(0)
      }
    },
    remove(binding: RecordBinding, version: number) {
      const { keys, file } = ready()
      const record = file?.records.find(({ recordId }) => recordId === binding.recordId)
      if (!record || record.kind !== binding.kind || record.bindingHash !== binding.bindingHash || record.version !== version) return
      persist(keys, file!.records.filter(({ recordId }) => recordId !== binding.recordId))
    },
    withSecrets<T>(scrub: (values: string[]) => T): T {
      const { keys, file } = ready()
      const buffers = (file?.records ?? []).map((record) => decrypt(record, keys))
      try {
        return scrub(buffers.flatMap((value, index) => {
          const text = value.toString('utf8')
          return file?.records[index]?.kind === 'login' ? loginSecrets(text) : [text]
        }))
      } finally {
        for (const buffer of buffers) buffer.fill(0)
      }
    },
    rotate() {
      const { keys, file } = ready()
      const records = (file?.records ?? []).map((record) => {
        const { keyId: _, ...header } = recordMetadata(record)
        const secret = decrypt(record, keys)
        try {
          return encrypt(header, secret, keys)
        } finally {
          secret.fill(0)
        }
      })
      persist(keys, records)
      const verified = ready()
      if (verified.keys.currentKeyId !== keys.currentKeyId || verified.file?.manifest.keyId !== keys.currentKeyId
        || verified.file.records.some(({ keyId }) => keyId !== keys.currentKeyId)) throw new VaultError('vault_write_failed')
      return { currentKeyId: keys.currentKeyId, verifiedRecords: verified.file.records.length }
    },
    resetLockedStore(invalidate: () => number) {
      if (load().status !== 'locked') throw new VaultError('vault_not_locked', 409)
      const epoch = invalidate()
      try {
        removeFile(path + '.new')
        removeFile(path)
        syncParent(path)
      } catch {
        throw new VaultError('vault_write_failed')
      }
      return { epoch, status: load().status }
    },
  }
}

export type VaultStore = ReturnType<typeof createVaultStore>
