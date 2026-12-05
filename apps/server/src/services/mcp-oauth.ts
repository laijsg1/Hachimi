import { z } from 'zod'
import type { OutboundHttp, OutboundRequest } from '../security/outbound-http.ts'
import { outboundUrl } from '../security/outbound-http.ts'
import type { OauthTransaction } from '../db/oauth-transactions.ts'
import type { AppsOauth } from './apps-oauth.ts'
import { BrokerError } from './broker-http.ts'

const resourceMetadata = z.object({ resource: z.string(), authorization_servers: z.array(z.string()).min(1).max(10), scopes_supported: z.array(z.string()).optional() })
const issuerMetadata = z.object({
  issuer: z.string(), authorization_endpoint: z.string(), token_endpoint: z.string(),
  registration_endpoint: z.string().optional(), authorization_response_iss_parameter_supported: z.boolean().optional(),
  code_challenge_methods_supported: z.array(z.string()),
  grant_types_supported: z.array(z.string()).optional(),
})
const registration = z.object({ client_id: z.string().min(1).max(1024) })
const oauthMetadata = z.object({
  clientId: z.string(), tokenEndpoint: z.string(), requireIssuer: z.boolean(), revision: z.number().int(),
})
const token = z.object({
  access_token: z.string().regex(/^[\x21-\x7e]{1,8185}$/u),
  token_type: z.string().regex(/^bearer$/iu),
  refresh_token: z.string().regex(/^[\x21-\x7e]{1,8185}$/u).optional(),
  expires_in: z.coerce.number().positive().max(365 * 24 * 3600).optional(),
})

function failed() {
  return new BrokerError(502, 'apps_mcp_oauth_upstream_failed')
}

function parseToken(raw: unknown) {
  const parsed = token.safeParse(raw)
  if (!parsed.success) throw failed()
  return {
    authorization: 'Bearer ' + parsed.data.access_token,
    refreshToken: parsed.data.refresh_token,
    expiresIn: parsed.data.expires_in,
  }
}

async function send(outbound: OutboundHttp, input: string, options?: OutboundRequest) {
  try {
    return await outbound(outboundUrl(input).href, options)
  } catch (error) {
    if (error instanceof BrokerError) throw error
    throw failed()
  }
}

async function json(outbound: OutboundHttp, input: string, options?: OutboundRequest) {
  const response = await send(outbound, input, options)
  if (response.status < 200 || response.status >= 300) throw failed()
  try { return JSON.parse(response.body.toString('utf8')) as unknown } catch { throw failed() }
}

async function firstMetadata(outbound: OutboundHttp, urls: string[], rejectUnauthorized = false) {
  for (const url of urls) {
    const response = await send(outbound, url)
    if (response.status === 404 || (!rejectUnauthorized && response.status === 405)) continue
    if (response.status !== 200) throw failed()
    try { return JSON.parse(response.body.toString('utf8')) as unknown } catch { throw failed() }
  }
  throw failed()
}

async function discoverResource(outbound: OutboundHttp, endpoint: string) {
  const { origin, pathname } = new URL(endpoint)
  const probe = await send(outbound, endpoint, {
    method: 'POST', headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'oauth_discovery', method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'hachimi', version: '2' } } }),
    onEvent: ({ data }) => data.includes('oauth_discovery'),
  })
  const challenge = probe.status === 401 ? probe.headers['www-authenticate'] : undefined
  const resourceHint = challenge && /\bresource_metadata\s*=\s*"([^"]+)"/iu.exec(challenge)?.[1]
  const fallback = origin + '/.well-known/oauth-protected-resource'
  const urls = resourceHint ? [resourceHint] : [...new Set([fallback + (pathname === '/' ? '' : pathname), fallback])]
  const resource = resourceMetadata.safeParse(await firstMetadata(outbound, urls, Boolean(resourceHint)))
  if (!resource.success || resource.data.resource !== endpoint) throw failed()
  return resource.data
}

async function discoverIssuer(outbound: OutboundHttp, issuer: string) {
  let url: URL
  try { url = outboundUrl(issuer) } catch { throw failed() }
  if (url.search) throw failed()
  const path = url.pathname === '/' ? '' : url.pathname.replace(/\/$/u, '')
  const metadata = issuerMetadata.safeParse(await firstMetadata(outbound, [
    url.origin + '/.well-known/oauth-authorization-server' + path,
    url.origin + '/.well-known/openid-configuration' + path,
    url.origin + path + '/.well-known/openid-configuration',
  ]))
  if (!metadata.success || metadata.data.issuer !== issuer
    || !metadata.data.code_challenge_methods_supported.includes('S256') || !metadata.data.registration_endpoint) throw failed()
  return { ...metadata.data, registrationEndpoint: metadata.data.registration_endpoint }
}

export async function startMcpOauth(outbound: OutboundHttp, oauth: AppsOauth, id: string, endpoint: string, revision: number, check: (values: string[]) => void) {
  const resource = await discoverResource(outbound, endpoint)
  const issuer = await discoverIssuer(outbound, resource.authorization_servers[0]!)
  const pending = oauth.start({ kind: 'mcp', targetId: id, issuer: issuer.issuer, resource: endpoint })
  const grantTypes = !issuer.grant_types_supported || issuer.grant_types_supported.includes('refresh_token')
    ? ['authorization_code', 'refresh_token']
    : ['authorization_code']
  const client = registration.safeParse(await json(outbound, issuer.registrationEndpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      client_name: 'Hachimi', redirect_uris: [pending.redirectUri], grant_types: grantTypes,
      response_types: ['code'], token_endpoint_auth_method: 'none',
    }),
  }))
  if (!client.success) throw failed()
  let authorize: URL
  let tokenEndpoint: string
  try {
    authorize = outboundUrl(issuer.authorization_endpoint)
    tokenEndpoint = outboundUrl(issuer.token_endpoint).href
  } catch { throw failed() }
  const params = {
    client_id: client.data.client_id, response_type: 'code', redirect_uri: pending.redirectUri, resource: endpoint,
    code_challenge_method: 'S256', code_challenge: pending.challenge, state: pending.state,
  }
  for (const [key, value] of Object.entries(params)) authorize.searchParams.set(key, value)
  if (resource.scopes_supported?.length) authorize.searchParams.set('scope', resource.scopes_supported.join(' '))
  if (authorize.href.length > 4096) throw failed()
  check([authorize.href, issuer.issuer, tokenEndpoint, client.data.client_id])
  pending.save({ clientId: client.data.client_id, tokenEndpoint, requireIssuer: issuer.authorization_response_iss_parameter_supported === true, revision })
  return { authorizeUrl: authorize.href, state: pending.state, expiresAtMs: pending.expiresAtMs }
}

export function mcpOauthBinding(entry: OauthTransaction, callback: URLSearchParams) {
  const metadata = oauthMetadata.parse(JSON.parse(entry.metadata))
  const code = callback.get('code')
  if (!code || code.length > 4096 || callback.has('error') || (metadata.requireIssuer && callback.get('iss') !== entry.issuer)) {
    throw new BrokerError(400, 'apps_oauth_callback_invalid')
  }
  return { ...metadata, code }
}

export async function redeemMcpOauth(outbound: OutboundHttp, entry: OauthTransaction, metadata: ReturnType<typeof mcpOauthBinding>,
  verifier: string, check: () => void) {
  return parseToken(await json(outbound, metadata.tokenEndpoint, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: metadata.clientId, code: metadata.code, code_verifier: verifier,
      redirect_uri: entry.redirect_uri, resource: entry.resource,
    }).toString(),
    beforeSend() { check(); return undefined },
  }))
}

export async function refreshMcpOauth(
  outbound: OutboundHttp,
  input: { clientId: string; tokenEndpoint: string; resource: string },
  refreshToken: string,
  check: () => void,
) {
  const response = await send(outbound, input.tokenEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: input.clientId,
      refresh_token: refreshToken,
      resource: input.resource,
    }).toString(),
    beforeSend() { check(); return undefined },
  })
  if (response.status === 400 || response.status === 401 || response.status === 403) {
    throw new BrokerError(409, 'apps_mcp_auth_required')
  }
  if (response.status < 200 || response.status >= 300) throw failed()
  let raw: unknown
  try { raw = JSON.parse(response.body.toString('utf8')) as unknown } catch { throw failed() }
  return parseToken(raw)
}
