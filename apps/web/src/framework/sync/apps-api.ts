import {
  appOauthResultSchema, appOauthStartSchema, composioAccountSchema, composioAppsSchema, mcpAppSchema, mcpAppsSchema,
  mcpDraftResponseSchema,
} from '@hachimi/protocol'
import type { AppGrants, ComposioAccountCreate, McpPatch } from '@hachimi/protocol'

export function appsApi(request: (path: string, options?: { method?: string; body?: object; timeoutMs?: number }) => Promise<unknown>) {
  const send = (path: string, method?: string, body?: object) => request('apps/' + path, { method, body, timeoutMs: 90_000 })
  const mcp = (id: string) => 'mcp/' + encodeURIComponent(id)
  const account = (id: string) => 'composio/accounts/' + encodeURIComponent(id)
  return {
    mcp: async () => mcpAppsSchema.parse(await send('mcp')),
    parseDraft: async (text: string) => mcpDraftResponseSchema.parse(await send('mcp/parse-draft', 'POST', { text })),
    createMcp: async (text: string) => mcpAppSchema.parse(await send('mcp', 'POST', { text })),
    patchMcp: async (id: string, body: McpPatch) => mcpAppSchema.parse(await send(mcp(id), 'PATCH', body)),
    testMcp: async (id: string) => mcpAppSchema.parse(await send(mcp(id) + '/test', 'POST')),
    mcpOauth: async (id: string) => appOauthStartSchema.parse(await send(mcp(id) + '/oauth/start', 'POST')),
    mcpGrants: async (id: string, body: AppGrants) => mcpAppSchema.parse(await send(mcp(id) + '/tools', 'PATCH', body)),
    disconnectMcp: (id: string) => send(mcp(id) + '/disconnect', 'POST'),
    deleteMcp: (id: string) => send(mcp(id), 'DELETE'),
    composio: async () => composioAppsSchema.parse(await send('composio')),
    setKey: (key: string) => send('composio/key', 'POST', { key }),
    deleteKey: () => send('composio/key', 'DELETE'),
    createAccount: async (body: ComposioAccountCreate) => composioAccountSchema.parse(await send('composio/accounts', 'POST', body)),
    connectAccount: async (id: string) => appOauthStartSchema.parse(await send(account(id) + '/connect', 'POST')),
    syncTools: async (id: string) => composioAccountSchema.parse(await send(account(id) + '/sync-tools', 'POST')),
    accountGrants: async (id: string, body: AppGrants) => composioAccountSchema.parse(await send(account(id) + '/tools', 'PATCH', body)),
    disconnectAccount: (id: string) => send(account(id) + '/disconnect', 'POST'),
    complete: async (callbackUrl: string) => appOauthResultSchema.parse(await send('oauth/complete', 'POST', { callbackUrl })),
  }
}

export type AppsApi = ReturnType<typeof appsApi>
