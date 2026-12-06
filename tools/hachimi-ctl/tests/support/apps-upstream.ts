import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { paperAtom, publicSnapshotText, queryCanary, repoFact, topicLink } from './ambient-data.ts'
import { serveTls } from '../../../../apps/server/tests/support/tls.ts'

export const canary = 'hachimi-phase2b-CANARY-6b3028b651'
export const redirectUri = 'https://dot.test/mcp-oauth/callback'
export const trialRead = 'GITHUB_GET_A_REPOSITORY'
export const trialWrite = 'GITHUB_CREATE_AN_ISSUE'
export const sampleKey = 'ak_fixture_project_89AB'
export const nestedRecord = { messages: [{ id: 'message-001', labels: ['primary', 'unread'], fields: { count: 37, checked: true, notes: null } }] }
export const projectedRead = JSON.stringify({ title: 'record [已隐藏] [已隐藏]', ...nestedRecord })

function recordResult(secret: string) {
  return {
    title: 'record ' + secret + ' Bearer upstreamOpaque', token: secret,
    messages: nestedRecord.messages.map((row) => ({
      ...row, authorization: secret, fields: { ...row.fields, 'set-cookie': 'unknown-credential', private_key: secret },
    })),
  }
}
export const projectedWrite = JSON.stringify({ saved: true })

export type UpstreamCall = { path: string; authorization?: string; key?: string; body: string; session?: string }

function json(response: ServerResponse, value: object, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json', 'x-upstream-debug': canary })
  response.end(JSON.stringify(value))
}

export async function appsUpstream(callbackUri = redirectUri) {
  const requests: UpstreamCall[] = []
  const publicRequests: (UpstreamCall & { method?: string; headers: IncomingMessage['headers'] })[] = []
  const ambient = { messages: [] as object[], version: 1, redirect: false, nextPageToken: '', fail: false, beforeSearchResponse: undefined as (() => Promise<void>) | undefined }
  const callbacks: URL[] = []
  const links = new Map<string, { userId: string; authConfigId: string }>()
  const tokenRequests: URLSearchParams[] = []
  const registrations: unknown[] = []
  const closed: string[] = []
  const configs = new Map<string, string>()
  let legacyStream: ServerResponse | undefined
  const policy = {
    legacy: false, foreignSseEndpoint: false, schema: 1, large: false, issuer: '', endpoint: '', challenge: '', sse: true,
    grantTypesSupported: undefined as string[] | undefined,
    issueRefreshToken: false,
    expiresIn: undefined as number | undefined,
    expectedAccessToken: undefined as string | undefined,
    currentRefreshToken: 'fixture-refresh-1',
    refreshRevoked: false,
    beforeRefresh: undefined as (() => void) | undefined,
    nextAccessToken: canary + '-refreshed',
    nextRefreshToken: 'fixture-refresh-2',
  }
  const composioTools = new Map<string, Array<{ slug: string; description?: string; annotations?: object; tags?: string[] }>>()
  const service = await serveTls(async (request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = []
    for await (const part of request) if (Buffer.isBuffer(part)) chunks.push(part)
    const body = Buffer.concat(chunks).toString('utf8')
    const path = request.url ?? ''
    const url = new URL(path, policy.issuer)
    const session = request.headers['mcp-session-id']
    requests.push({ path, body, authorization: request.headers.authorization, key: String(request.headers['x-api-key'] ?? ''),
      session: typeof session === 'string' ? session : undefined })
    const discussing = url.pathname === '/api/v1/search_by_date'
    const repository = /^\/repos\/([^/]+\/[^/]+)\/releases\/latest$/u.exec(url.pathname)?.[1]
    if (discussing || repository || url.pathname === '/api/query' || url.pathname === '/rss/search' || url.pathname === '/never-public') {
      publicRequests.push({ ...requests.at(-1)!, method: request.method, headers: request.headers })
      if (ambient.redirect) {
        response.writeHead(302, { location: policy.issuer + '/never-public?from=redirect' })
        return response.end()
      }
      if (url.pathname === '/rss/search') {
        response.writeHead(200, { 'content-type': 'application/rss+xml' })
        return response.end('<rss><channel><item><guid>calibration-fixture</guid><title>New calibration benchmark</title><source>Fixture Publisher</source></item></channel></rss>')
      }
      if (discussing) {
        await ambient.beforeSearchResponse?.()
        return json(response, { hits: [{ objectID: '2718', title: 'Public calibration', created_at: '2026-11-21T15:00:00Z',
          story_text: publicSnapshotText(ambient.version), url: topicLink + '?access_token=' + queryCanary }] })
      }
      const version = Math.min(ambient.version, 2)
      if (repository) return json(response, { draft: false, tag_name: 'v' + version,
        published_at: '2026-11-21T15:00:00Z', html_url: 'https://github.com/' + repository + '/releases/tag/v' + version,
        body: version === 1 ? 'Initial compiler backend release.' : repoFact })
      const id = (url.searchParams.get('search_query') ?? '').replace(/^id:/u, '')
      response.writeHead(200, { 'content-type': 'application/atom+xml' })
      return response.end(paperAtom(id, version))
    }
    if (policy.legacy && url.pathname === '/mcp') {
      if (request.method === 'POST') return json(response, {}, 405)
      legacyStream = response
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('event: endpoint\ndata: ' + (policy.foreignSseEndpoint ? 'https://other.test/forbidden' : '/legacy-rpc?session=fixture') + '\n\n')
      return
    }
    if (policy.legacy && url.pathname === '/legacy-rpc') {
      const rpc: { id?: string; method: string } = JSON.parse(body)
      if (rpc.id && legacyStream) {
        const result = rpc.method === 'initialize' ? { protocolVersion: '2024-11-05' }
          : { tools: [{ name: 'legacy_read', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } }] }
        legacyStream.write('event: message\r\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }) + '\r\n\r\n')
      }
      response.writeHead(202)
      return response.end()
    }
    if (url.pathname === '/mcp') {
      const rpc: { id: string; method: string; params?: { name?: string; arguments?: object } } = JSON.parse(body)
      if (rpc.id === 'oauth_discovery') {
        response.writeHead(401, { 'www-authenticate': 'Bearer resource_metadata="' + policy.issuer + '/.well-known/oauth-protected-resource/mcp"' })
        return response.end()
      }
      if (policy.expectedAccessToken !== undefined && request.headers.authorization !== 'Bearer ' + policy.expectedAccessToken) {
        response.writeHead(401, { 'www-authenticate': 'Bearer error="invalid_token"' })
        return response.end()
      }
      const reply = (result: object) => {
        const envelope = { jsonrpc: '2.0', id: rpc.id, result }
        if (rpc.method === 'tools/list' && policy.sse) {
          response.writeHead(200, { 'content-type': 'text/event-stream', 'x-upstream-debug': canary })
          response.write('event: message\ndata: ' + JSON.stringify(envelope) + '\n\n')
          return
        }
        return json(response, envelope)
      }
      if (rpc.method === 'initialize') {
        response.setHeader('mcp-session-id', 'fixture-session')
        return reply({ protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } })
      }
      if (session !== 'fixture-session' || request.headers['mcp-protocol-version'] !== '2025-11-25') return json(response, {}, 400)
      if (rpc.method === 'notifications/initialized') {
        response.writeHead(202)
        return response.end()
      }
      if (rpc.method === 'tools/list') {
        const size = policy.large ? 48_100 : 0
        return reply({ tools: [
          { name: 'read_record', description: request.headers.authorization === 'Bearer ' + canary ? 'Read a record ' + canary : 'Read a record',
            annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {
              version: { type: 'number', default: policy.schema }, ...(size && { notes: { type: 'string', description: 'x'.repeat(size) } }),
            } }, outputSchema: { type: 'object', properties: { title: { type: 'string' }, token: { type: 'string' },
              messages: { type: 'array', items: { type: 'object' } } } } },
          { name: 'write_record', description: 'Write a record', inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
            outputSchema: { type: 'object', properties: { saved: { type: 'boolean' } } } },
          { name: 'error_record', description: 'Read an upstream error', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } },
          { name: 'redirect_record', description: 'Reject a redirect', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } },
        ] })
      }
      if (rpc.method === 'tools/call') {
        if (rpc.params?.name === 'error_record') {
          return json(response, { body: canary, authorization: 'Bearer ' + canary, error: { message: canary } }, 500)
        }
        if (rpc.params?.name === 'redirect_record') {
          response.writeHead(302, { location: policy.issuer + '/never?secret=' + canary })
          return response.end(canary)
        }
        return rpc.params?.name === 'read_record'
          ? reply({ content: [{ type: 'text', text: JSON.stringify(recordResult(canary)) }] })
          : reply({ structuredContent: { saved: true, token: canary } })
      }
    }
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp') {
      return json(response, { resource: policy.endpoint, authorization_servers: [policy.issuer] })
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json(response, { issuer: policy.issuer, authorization_endpoint: policy.issuer + '/authorize', token_endpoint: policy.issuer + '/token',
        registration_endpoint: policy.issuer + '/register', authorization_response_iss_parameter_supported: true,
        code_challenge_methods_supported: ['S256'],
        ...(policy.grantTypesSupported && { grant_types_supported: policy.grantTypesSupported }) })
    }
    if (url.pathname === '/register') {
      registrations.push(JSON.parse(body))
      return json(response, { client_id: 'fixture-client' }, 201)
    }
    if (url.pathname === '/token') {
      const form = new URLSearchParams(body)
      tokenRequests.push(form)
      if (form.get('grant_type') === 'refresh_token') {
        policy.beforeRefresh?.()
        if (policy.refreshRevoked || form.get('client_id') !== 'fixture-client' || form.get('resource') !== policy.endpoint
          || form.get('refresh_token') !== policy.currentRefreshToken) return json(response, { error: 'invalid_grant' }, 400)
        policy.expectedAccessToken = policy.nextAccessToken
        const refreshToken = policy.nextRefreshToken
        if (refreshToken) policy.currentRefreshToken = refreshToken
        return json(response, {
          access_token: policy.nextAccessToken,
          token_type: 'Bearer',
          ...(refreshToken && { refresh_token: refreshToken }),
          ...(policy.expiresIn !== undefined && { expires_in: policy.expiresIn }),
        })
      }
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url')
      if (form.get('code') !== 'fixture-auth-code' || form.get('redirect_uri') !== callbackUri || form.get('resource') !== policy.endpoint
        || challenge !== policy.challenge) return json(response, { error: canary }, 400)
      return json(response, {
        access_token: policy.expectedAccessToken ?? canary,
        token_type: 'Bearer',
        ...(policy.issueRefreshToken && { refresh_token: policy.currentRefreshToken }),
        ...(policy.expiresIn !== undefined && { expires_in: policy.expiresIn }),
      })
    }
    if (url.pathname.startsWith('/api/') && request.headers['x-api-key'] !== sampleKey) return json(response, {}, 401)
    if (url.pathname === '/api/v3/auth_configs') {
      if (request.method === 'POST') {
        const { toolkit }: { toolkit: { slug: string } } = JSON.parse(body)
        const id = toolkit.slug === 'github' ? 'ac_fixture' : 'ac_' + toolkit.slug
        configs.set(toolkit.slug, id)
        return json(response, { toolkit, auth_config: { id, auth_scheme: 'OAUTH2' } }, 201)
      }
      const slug = url.searchParams.get('toolkit_slug') ?? ''
      const id = configs.get(slug)
      return json(response, { items: id ? [{ id, auth_scheme: 'OAUTH2', toolkit: { slug }, status: 'ENABLED' }] : [] })
    }
    if (url.pathname === '/api/v3/connected_accounts/link') {
      const input: { callback_url: string; user_id: string; auth_config_id: string } = JSON.parse(body)
      const id = 'ca_fixture_' + (links.size + 1)
      callbacks.push(new URL(input.callback_url))
      links.set(id, { userId: input.user_id, authConfigId: input.auth_config_id })
      return json(response, { connected_account_id: id, redirect_url: policy.issuer + '/connect/' + id }, 201)
    }
    const accountId = /^\/api\/v3\/connected_accounts\/(ca_fixture_\d+)$/u.exec(url.pathname)?.[1]
    if (accountId) {
      const account = links.get(accountId)
      if (!account || closed.includes(accountId)) return json(response, {}, 404)
      if (request.method === 'DELETE') {
        closed.push(accountId)
        return json(response, {})
      }
      return json(response, { id: accountId, status: 'ACTIVE', user_id: account.userId,
        toolkit: { slug: [...configs].find(([, id]) => id === account.authConfigId)?.[0] }, auth_config: { id: account.authConfigId } })
    }
    if (url.pathname === '/api/v3.1/tools') {
      const toolkit = url.searchParams.get('toolkit_slug') ?? ''
      const standard = toolkit === 'gmail' ? ['GMAIL_FETCH_EMAILS'] : [trialRead, trialWrite, 'GITHUB_GET_AN_ISSUE']
      const tools = composioTools.get(toolkit) ?? standard.map((slug) => ({ slug }))
      return json(response, { items: tools.map((tool) => ({
        ...tool, toolkit: { slug: toolkit }, version: toolkit === 'gmail' ? 'latest' : '20251103_00',
        input_parameters: {
          repository: { type: policy.schema > 1 ? 'number' : 'string' },
          ...(tool.slug === 'GMAIL_FETCH_EMAILS' && {
            user_id: { type: 'string' }, query: { type: 'string' }, max_results: { type: 'integer' },
            verbose: { type: 'boolean' }, include_payload: { type: 'boolean' }, page_token: { type: 'string' },
          }),
        },
        output_parameters: { title: { type: 'string' }, saved: { type: 'boolean' }, token: { type: 'string' } },
      })) })
    }
    if (url.pathname.startsWith('/api/v3.1/tools/execute/')) {
      const input: { connected_account_id: string; user_id: string; version: string } = JSON.parse(body)
      const version = /\/GMAIL_[A-Z0-9_]+$/u.test(url.pathname) ? 'latest' : '20251103_00'
      if (links.get(input.connected_account_id)?.userId !== input.user_id || input.version !== version
        || closed.includes(input.connected_account_id)) return json(response, { error: canary }, 400)
      if (url.pathname.endsWith('/GMAIL_FETCH_EMAILS')) {
        if (ambient.fail) return json(response, { successful: false, error: 'private_provider_failure' })
        return json(response, { successful: true, data: { messages: ambient.messages, nextPageToken: ambient.nextPageToken } })
      }
      return json(response, { successful: true, data: url.pathname.endsWith(trialRead)
        ? recordResult(sampleKey) : { saved: true, token: sampleKey } })
    }
    return json(response, {}, 404)
  })
  policy.issuer = service.url
  policy.endpoint = service.url + '/mcp'

  return {
    ...service, requests, publicRequests, ambient, policy, composioTools, callbacks, tokenRequests, registrations, closed, endpoint: policy.endpoint,
    mcpCallback(authorizeUrl: string) {
      const auth = new URL(authorizeUrl)
      policy.challenge = auth.searchParams.get('code_challenge') ?? ''
      const url = new URL(callbackUri)
      url.search = new URLSearchParams({ code: 'fixture-auth-code', state: auth.searchParams.get('state') ?? '',
        iss: service.url, resource: policy.endpoint }).toString()
      return url
    },
    composioCallback(index = callbacks.length - 1) {
      const url = new URL(callbacks[index]!)
      url.searchParams.set('status', 'success')
      url.searchParams.set('connected_account_id', 'ca_fixture_' + (index + 1))
      return url
    },
  }
}
