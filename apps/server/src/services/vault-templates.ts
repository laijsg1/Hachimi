import { randomUUID } from 'node:crypto'
import { vaultTemplateCreateSchema } from '@hachimi/protocol'
import type { VaultTemplate, VaultTemplateCreate, VaultTemplatePatch } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { getVaultEntry } from '../db/vault-entries.ts'
import { deleteVaultTemplate, getVaultTemplate, grantedVaultTemplates, listVaultTemplates, saveVaultTemplate, vaultTemplateNameTaken } from '../db/vault-templates.ts'
import type { VaultStore } from '../security/vault-store.ts'
import { BrokerError } from './broker-http.ts'
import { canonicalJson } from './broker-tools.ts'
import type { ConnectorRegistry } from './connector-registry.ts'
import { assertVaultMetadata } from './vault-metadata.ts'

type Db = ReturnType<typeof openDatabase>

export function vaultTemplates(db: Db, vault: VaultStore, registry: ConnectorRegistry, refresh: (id: string) => void) {
  function get(id: string) {
    const item = getVaultTemplate(db, id)
    if (!item) throw new BrokerError(404, 'vault_template_missing')
    return item
  }

  function save(template: VaultTemplate, prior?: VaultTemplate) {
    if (getVaultEntry(db, template.credentialId)?.kind !== 'api_credential') throw new BrokerError(400, 'vault_template_credential_invalid')
    if (vaultTemplateNameTaken(db, template.name, template.id)) throw new BrokerError(409, 'vault_template_name_taken')
    assertVaultMetadata(vault, [template.label, template.name, template.description, template.origin, template.pathTemplate, template.authHeaderName,
      ...template.outputFields, ...template.paramSpecs.map(({ name }) => name)])
    if (template.granted) registry.budget(undefined, [...grantedVaultTemplates(db).filter(({ id }) => id !== template.id), template])
    saveVaultTemplate(db, template)
    if (prior?.granted && prior.credentialId !== template.credentialId) refresh(prior.credentialId)
    if (template.granted || (prior?.granted && prior.credentialId === template.credentialId)) refresh(template.credentialId)
    return template
  }

  return {
    list() {
      vault.assertReady()
      return { templates: listVaultTemplates(db), budget: registry.budget() }
    },
    create(input: VaultTemplateCreate) {
      vault.assertReady()
      return save({ ...input, id: randomUUID(), granted: false, version: 1, updatedAtMs: Date.now() })
    },
    patch(id: string, patch: VaultTemplatePatch) {
      vault.assertReady()
      const prior = get(id)
      const { id: _, version, updatedAtMs: _updated, granted, ...before } = prior
      const authHeaderName = patch.authHeaderName === undefined
        ? (patch.authPlacement === 'bearer_header' ? undefined : prior.authHeaderName)
        : patch.authHeaderName ?? undefined
      const parsed = vaultTemplateCreateSchema.safeParse({ ...before, ...patch, authHeaderName })
      if (!parsed.success) throw new BrokerError(400, 'vault_template_invalid')
      const next = parsed.data
      const authorized = authorizationBinding(before) === authorizationBinding(next)
      return save({ ...next, id, version: version + 1, granted: granted && authorized, updatedAtMs: Date.now() }, prior)
    },
    grant(id: string, granted: boolean) {
      vault.assertReady()
      const prior = get(id)
      if (prior.granted === granted) return prior
      return save({ ...prior, granted, version: prior.version + 1, updatedAtMs: Date.now() }, prior)
    },
    delete(id: string) {
      vault.assertReady()
      const prior = get(id)
      deleteVaultTemplate(db, id)
      if (prior.granted) refresh(prior.credentialId)
    },
  }
}

function authorizationBinding({ label: _, description: _description, authHeaderName, ...operation }: VaultTemplateCreate) {
  return canonicalJson({ ...operation, authHeaderName: authHeaderName ?? null })
}
