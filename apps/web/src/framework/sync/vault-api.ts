import { vaultEntriesSchema, vaultEntrySchema, vaultTemplateSchema, vaultTemplatesSchema, vaultWorkbenchStatusSchema } from '@hachimi/protocol'
import type { VaultEntryCreate, VaultEntryPatch, VaultTemplateCreate, VaultTemplatePatch } from '@hachimi/protocol'

export function vaultApi(request: (path: string, options?: { method?: string; body?: object }) => Promise<unknown>) {
  const send = (path: string, method?: string, body?: object) => request('vault/' + path, { method, body })
  const entry = (id: string) => 'entries/' + encodeURIComponent(id)
  const template = (id: string) => 'templates/' + encodeURIComponent(id)
  return {
    status: async () => vaultWorkbenchStatusSchema.parse(await send('status')),
    entries: async () => vaultEntriesSchema.parse(await send('entries')),
    templates: async () => vaultTemplatesSchema.parse(await send('templates')),
    createEntry: async (input: VaultEntryCreate) => vaultEntrySchema.parse(await send('entries', 'POST', input)),
    patchEntry: async (id: string, input: VaultEntryPatch) => vaultEntrySchema.parse(await send(entry(id), 'PATCH', input)),
    deleteEntry: (id: string) => send(entry(id), 'DELETE'),
    createTemplate: async (input: VaultTemplateCreate) => vaultTemplateSchema.parse(await send('templates', 'POST', input)),
    patchTemplate: async (id: string, input: VaultTemplatePatch) => vaultTemplateSchema.parse(await send(template(id), 'PATCH', input)),
    grant: async (id: string, granted: boolean) => vaultTemplateSchema.parse(await send(template(id) + '/grant', 'PATCH', { granted })),
    deleteTemplate: (id: string) => send(template(id), 'DELETE'),
  }
}

export type VaultApi = ReturnType<typeof vaultApi>
