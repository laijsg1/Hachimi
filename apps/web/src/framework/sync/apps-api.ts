import { appOauthResultSchema, appOauthStartSchema, composioAccountSchema, composioAppsSchema, composioCatalogSchema, mcpAppsSchema, mcpAppSchema } from '@hachimi/protocol'
import type { AppGrants, ComposioAccountCreate } from '@hachimi/protocol'

export function appsApi(request: (path: string, options?: { method?: string; body?: object; timeoutMs?: number }) => Promise<unknown>) {
  const send = (path: string, method?: string, body?: object) => request('apps/' + path, { method, body, timeoutMs: 90_000 })
  const account = (id: string) => 'composio/accounts/' + encodeURIComponent(id)
  const server = (id: string) => 'mcp/' + encodeURIComponent(id)
  return {
    mcp: async () => mcpAppsSchema.parse(await send('mcp')),
    serverEnabled: async (id: string, enabled: boolean) => mcpAppSchema.parse(await send(server(id), 'PATCH', { enabled })),
    serverGrants: async (id: string, body: AppGrants) => mcpAppSchema.parse(await send(server(id) + '/tools', 'PATCH', body)),
    testServer: async (id: string) => mcpAppSchema.parse(await send(server(id) + '/test', 'POST')),
    startServerOauth: async (id: string) => appOauthStartSchema.parse(await send(server(id) + '/oauth/start', 'POST')),
    removeServer: (id: string) => send(server(id), 'DELETE'),
    composio: async (options?: { refresh?: boolean }) => composioAppsSchema.parse(await send('composio' + (options?.refresh ? '?refresh=1' : ''))),
    toolkits: async (q: string, options?: { refresh?: boolean }) => composioCatalogSchema.parse(await send('composio/toolkits?'
      + new URLSearchParams({ q, ...(options?.refresh && { refresh: '1' }) }))),
    setKey: (key: string) => send('composio/key', 'POST', { key }),
    deleteKey: () => send('composio/key', 'DELETE'),
    createAccount: async (body: ComposioAccountCreate) => composioAccountSchema.parse(await send('composio/accounts', 'POST', body)),
    deleteAccount: (id: string) => send(account(id), 'DELETE'),
    connectAccount: async (id: string) => appOauthStartSchema.parse(await send(account(id) + '/connect', 'POST')),
    syncTools: async (id: string) => composioAccountSchema.parse(await send(account(id) + '/sync-tools', 'POST')),
    accountGrants: async (id: string, body: AppGrants) => composioAccountSchema.parse(await send(account(id) + '/tools', 'PATCH', body)),
    disconnectAccount: (id: string) => send(account(id) + '/disconnect', 'POST'),
    complete: async (callbackUrl: string) => appOauthResultSchema.parse(await send('oauth/complete', 'POST', { callbackUrl })),
  }
}

export type AppsApi = ReturnType<typeof appsApi>
