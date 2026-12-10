import { describe, expect, it } from 'vitest'
import { startComposioMock } from '../src/composio-mock/server.ts'

async function brokerJson(url: string, path: string, options?: RequestInit) {
  const response = await fetch(url + path, options)
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : null }
}

describe('Composio mock layer', () => {
  it('supports managed broker flow, multi-toolkit stateful read/write, pagination, version drift, and fault injection', async () => {
    const mock = await startComposioMock({ syntheticGithubTools: 120 })
    try {
      // 1. Control plane health & state
      const health = await brokerJson(mock.controlUrl, '/__mock/health')
      expect(health.status).toBe(200)
      expect(health.body?.ok).toBe(true)

      // 2. Register installation on real composio-broker
      const reg = await brokerJson(mock.brokerUrl, '/v1/installations', { method: 'POST' })
      expect(reg.status).toBe(201)
      const token = String(reg.body?.token)
      const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }

      // 3. Search toolkits catalog
      const catalog = await brokerJson(mock.brokerUrl, '/v1/toolkits?q=git&limit=20', { headers })
      expect(catalog.status).toBe(200)
      const toolkits = catalog.body?.toolkits as Array<{ slug: string }>
      expect(toolkits.some((t) => t.slug === 'github')).toBe(true)

      // 4. Connect GitHub account and complete OAuth via control plane
      const connect = await brokerJson(mock.brokerUrl, '/v1/accounts/connect', {
        method: 'POST',
        headers,
        body: JSON.stringify({ toolkit: 'github', callbackUrl: 'http://127.0.0.1:9999/mcp-oauth/callback', alias: 'test_gh' }),
      })
      expect(connect.status).toBe(201)
      const accountId = String(connect.body?.accountId)
      const redirectUrl = String(connect.body?.redirectUrl)
      expect(redirectUrl).toContain('https://connect.composio.dev/link/')

      const oauthDone = await brokerJson(mock.controlUrl, '/__mock/oauth/complete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ authorizeUrl: redirectUrl }),
      })
      expect(oauthDone.status).toBe(200)
      expect(String(oauthDone.body?.callbackUrl)).toContain(`connected_account_id=${accountId}`)

      // 5. Fetch paginated tools (7 base + 120 synthetic = 127 across 2 upstream pages)
      const toolsRes = await brokerJson(mock.brokerUrl, `/v1/accounts/${accountId}/tools`, { headers })
      expect(toolsRes.status).toBe(200)
      const tools = toolsRes.body?.tools as Array<{ slug: string; version: string }>
      expect(tools.length).toBeGreaterThanOrEqual(127)
      const createIssueTool = tools.find((t) => t.slug === 'GITHUB_CREATE_AN_ISSUE')
      expect(createIssueTool).toBeDefined()

      // 6. Execute stateful write tool then verify read tool sees the new issue
      const created = await brokerJson(mock.brokerUrl, '/v1/tools/execute', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          connectedAccountId: accountId,
          toolSlug: 'GITHUB_CREATE_AN_ISSUE',
          version: createIssueTool!.version,
          arguments: { owner: 'moka', repo: 'hachimi-demo', title: 'Mock chaos issue', body: 'Hello from mock test' },
        }),
      })
      expect(created.status).toBe(200)
      expect(created.body?.successful).toBe(true)

      const listed = await brokerJson(mock.brokerUrl, '/v1/tools/execute', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          connectedAccountId: accountId,
          toolSlug: 'GITHUB_LIST_ISSUES_ASSIGNED_TO_THE_AUTHENTICATED_USER',
          version: createIssueTool!.version,
          arguments: { state: 'open' },
        }),
      })
      expect(listed.status).toBe(200)
      const issues = ((listed.body?.data as { issues: Array<{ title: string }> }).issues)
      expect(issues.some((i) => i.title === 'Mock chaos issue')).toBe(true)

      // 7. Trigger version drift -> 409 tool_version_changed
      const bump = await brokerJson(mock.controlUrl, '/__mock/tools/bump-version', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ toolkit: 'github', version: '20261210_01' }),
      })
      expect(bump.status).toBe(200)

      const drifted = await brokerJson(mock.brokerUrl, '/v1/tools/execute', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          connectedAccountId: accountId,
          toolSlug: 'GITHUB_LIST_ISSUES_ASSIGNED_TO_THE_AUTHENTICATED_USER',
          version: createIssueTool!.version,
          arguments: { state: 'open' },
        }),
      })
      expect(drifted.status).toBe(409)
      expect(drifted.body?.error).toBe('tool_version_changed')

      // 8. Inject transient 429 fault on broker
      await brokerJson(mock.controlUrl, '/__mock/faults', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'rate-limit-once', pathPattern: '^/v1/toolkits$', status: 429, errorCode: 'rate_limited', remaining: 1 }),
      })
      const limited = await brokerJson(mock.brokerUrl, '/v1/toolkits?q=gmail&limit=10', { headers })
      expect(limited.status).toBe(429)
      const recovered = await brokerJson(mock.brokerUrl, '/v1/toolkits?q=gmail&limit=10', { headers })
      expect(recovered.status).toBe(200)

      // 9. Verify audit logs captured calls and executions
      const logs = await brokerJson(mock.controlUrl, '/__mock/logs')
      expect(logs.status).toBe(200)
      expect((logs.body?.executions as unknown[]).length).toBeGreaterThanOrEqual(2)
      expect((logs.body?.brokerCalls as unknown[]).length).toBeGreaterThanOrEqual(7)
    } finally {
      await mock.close()
    }
  })

  it('returns downloaded_file_content for GOOGLEDRIVE_DOWNLOAD_FILE matching real Composio shape', async () => {
    const mock = await startComposioMock()
    try {
      const reg = await brokerJson(mock.brokerUrl, '/v1/installations', { method: 'POST' })
      expect(reg.status).toBe(201)
      const headers = { authorization: `Bearer ${String(reg.body?.token)}`, 'content-type': 'application/json' }

      const connectRes = await brokerJson(mock.brokerUrl, '/v1/accounts/connect', {
        method: 'POST',
        headers,
        body: JSON.stringify({ toolkit: 'googledrive', callbackUrl: 'http://127.0.0.1:9999/mcp-oauth/callback', alias: 'test_drive' }),
      })
      expect(connectRes.status).toBe(201)
      const accountId = String(connectRes.body?.accountId)
      const redirectUrl = String(connectRes.body?.redirectUrl)

      const oauthDone = await brokerJson(mock.controlUrl, '/__mock/oauth/complete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ authorizeUrl: redirectUrl }),
      })
      expect(oauthDone.status).toBe(200)

      const toolsRes = await brokerJson(mock.brokerUrl, `/v1/accounts/${accountId}/tools`, { headers })
      expect(toolsRes.status).toBe(200)
      const downloadTool = (toolsRes.body?.tools as Array<{ slug: string; version: string }>)
        .find((t) => t.slug === 'GOOGLEDRIVE_DOWNLOAD_FILE')
      expect(downloadTool).toBeDefined()

      const state = await brokerJson(mock.controlUrl, '/__mock/state')
      const world = state.body?.world as { driveFiles: Array<{ id: string; content: string }> }
      const firstFile = world.driveFiles[0]
      expect(firstFile).toBeDefined()

      const res = await brokerJson(mock.brokerUrl, '/v1/tools/execute', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          connectedAccountId: accountId,
          toolSlug: 'GOOGLEDRIVE_DOWNLOAD_FILE',
          version: downloadTool!.version,
          arguments: { file_id: firstFile!.id, mime_type: 'text/plain' },
        }),
      })
      expect(res.status).toBe(200)
      expect(res.body?.successful).toBe(true)
      const data = res.body?.data as Record<string, unknown>
      expect(data.file_id).toBe(firstFile!.id)
      expect(data.mimeType).toBe('text/plain')
      const downloaded = data.downloaded_file_content as Record<string, unknown>
      expect(downloaded.content).toBe(firstFile!.content)
      expect(downloaded.mimeType).toBe('text/plain')
    } finally {
      await mock.close()
    }
  })
})
