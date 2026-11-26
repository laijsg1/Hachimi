import { randomUUID } from 'node:crypto'
import type { VaultEntryCreate, VaultEntryPatch } from '@hachimi/protocol'
import { transaction } from '../db/database.ts'
import type { openDatabase } from '../db/database.ts'
import {
  clearVaultCleanup, deleteVaultEntry, getVaultEntry, listVaultEntries, queueVaultCleanup, saveVaultEntry, vaultCleanup, vaultEntryView,
} from '../db/vault-entries.ts'
import { loginRecord } from '../security/vault-login-record.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { BrokerError } from './broker-http.ts'
import { hash } from './broker-tools.ts'
import { assertVaultMetadata } from './vault-metadata.ts'

type Entry = NonNullable<ReturnType<typeof getVaultEntry>>
type Db = ReturnType<typeof openDatabase>

function binding(entry: Entry) {
  return { recordId: entry.recordId, kind: entry.kind, bindingHash: entry.bindingHash }
}

export function vaultEntries(db: Db, vault: VaultStore, refresh: (id: string) => void) {
  function get(id: string) {
    const entry = getVaultEntry(db, id)
    if (!entry) throw new BrokerError(404, 'vault_entry_missing')
    return entry
  }

  function collect() {
    const pending = vaultCleanup(db)
    vault.collectEntries(pending)
    if (pending.length) transaction(db, () => {
      for (const record of pending) clearVaultCleanup(db, record.recordId)
    })
  }

  function write(entry: Entry, value: string) {
    queueVaultCleanup(db, entry)
    const buffer = Buffer.from(value)
    try {
      vault.writeRevision(binding(entry), buffer, entry.recordVersion, entry.updatedAtMs)
    } finally {
      buffer.fill(0)
    }
  }

  function save(entry: Entry, prior?: Entry) {
    const rotated = prior && prior.recordId !== entry.recordId
    transaction(db, () => {
      saveVaultEntry(db, entry)
      clearVaultCleanup(db, entry.recordId)
      if (rotated) queueVaultCleanup(db, prior)
    })
    if (entry.kind === 'api_credential') refresh(entry.id)
    if (rotated) collect()
    return vaultEntryView(entry)
  }

  return {
    collect,
    list() {
      vault.assertReady()
      return { entries: listVaultEntries(db).map(vaultEntryView) }
    },
    create(input: VaultEntryCreate) {
      collect()
      const id = randomUUID()
      const now = Date.now()
      const login = input.kind === 'login'
      const siteOrigin = login ? input.siteOrigin : undefined
      const username = login ? input.username : undefined
      const supplied = login ? [input.password, input.totpSeed] : [input.secret]
      assertVaultMetadata(vault, [input.label, siteOrigin, username], supplied)
      const entry = {
        id, kind: input.kind, label: input.label, siteOrigin, username, hasTotp: login && Boolean(input.totpSeed),
        recordId: randomUUID(), bindingHash: hash(JSON.stringify([id, input.kind])), recordVersion: 1, createdAtMs: now, updatedAtMs: now,
      }
      write(entry, login ? JSON.stringify({ password: input.password, totpSeed: input.totpSeed }) : input.secret)
      return save(entry)
    },
    patch(id: string, patch: VaultEntryPatch) {
      collect()
      const entry = get(id)
      const login = entry.kind === 'login'
      if (login ? patch.secret !== undefined
        : [patch.password, patch.totpSeed, patch.username, patch.siteOrigin].some((value) => value !== undefined)) {
        throw new BrokerError(400, 'vault_entry_fields_invalid')
      }
      const next = { ...entry, label: patch.label ?? entry.label, username: patch.username ?? entry.username,
        siteOrigin: patch.siteOrigin === null ? undefined : patch.siteOrigin ?? entry.siteOrigin, updatedAtMs: Date.now() }
      assertVaultMetadata(vault, [next.label, next.siteOrigin, next.username], [patch.secret, patch.password, patch.totpSeed])
      const rotate = patch.secret !== undefined || patch.password !== undefined || patch.totpSeed !== undefined
      if (rotate) {
        next.recordId = randomUUID()
        next.recordVersion += 1
        if (patch.secret !== undefined) write(next, patch.secret)
        else {
          vault.use(binding(entry), entry.recordVersion, (bytes) => {
            const previous = loginRecord.parse(JSON.parse(bytes.toString('utf8')))
            const totpSeed = patch.totpSeed === null ? undefined : patch.totpSeed ?? previous.totpSeed
            next.hasTotp = totpSeed !== undefined
            write(next, JSON.stringify({ password: patch.password ?? previous.password, totpSeed }))
          })
        }
      }
      return save(next, entry)
    },
    delete(id: string) {
      vault.assertReady()
      const entry = get(id)
      transaction(db, () => {
        deleteVaultEntry(db, id)
        queueVaultCleanup(db, entry)
      })
      if (entry.kind === 'api_credential') refresh(id)
      collect()
    },
  }
}
