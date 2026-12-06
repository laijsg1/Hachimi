import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  appGrantsSchema, appIdSchema, appOauthCompleteSchema, composioAccountCreateSchema, composioKeySchema, composioToolkitQuerySchema,
  mcpDraftCreateSchema, mcpDraftRequestSchema, mcpPatchSchema,
} from '@hachimi/protocol'
import { appsError } from '../services/apps.ts'
import { oauthCallbackPath } from '../services/apps-oauth.ts'
import type { Gateway } from '../services/gateway.ts'
import { resolveOauthCallbackLocale, sendLocalizedError } from './http-i18n.ts'
import { readJson, sendJson } from './json.ts'

type Apps = Gateway['apps']

export async function oauthCallback(request: IncomingMessage, response: ServerResponse, apps: Apps) {
  let success = false
  try {
    const scheme = request.headers['x-forwarded-proto'] ?? 'http'
    const host = request.headers.host
    if (typeof scheme === 'string' && /^(?:http|https)$/u.test(scheme) && host && /^[a-z0-9.:[\]-]+$/iu.test(host)) {
      await apps.complete(scheme + '://' + host + request.url)
      success = true
    }
  } catch {
    success = false
  }
  const locale = resolveOauthCallbackLocale(request)
  const copy = locale === 'zh-CN'
    ? {
      lang: 'zh-CN',
      title: success ? '应用授权已完成' : '应用授权无效或已过期',
      body: '可关闭此页并返回 Hachimi。',
    }
    : {
      lang: 'en',
      title: success ? 'App Authorization Complete' : 'App Authorization Invalid or Expired',
      body: 'You can close this page and return to Hachimi.',
    }
  response.writeHead(success ? 200 : 400, {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
    'referrer-policy': 'no-referrer', 'content-security-policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    'x-content-type-options': 'nosniff',
  })
  response.end(
    `<!doctype html><html lang="${copy.lang}"><meta charset="utf-8"><title>${copy.title}</title><h1>${copy.title}</h1><p>${copy.body}</p></html>`,
  )
}

export { oauthCallbackPath }

export async function appsRoute(request: IncomingMessage, response: ServerResponse, url: URL, apps: Apps) {
  try {
    return await route(request, response, url, apps)
  } catch (error) {
    const known = appsError(error)
    if (known) return sendJson(response, known.status, { error: known.code, ...known.details })
    throw error
  }
}

async function route(request: IncomingMessage, response: ServerResponse, { pathname: path, searchParams }: URL, { mcp, composio, complete }: Apps) {
  const { method } = request
  if (method === 'POST' && path === '/api/apps/oauth/complete') {
    const body = await readJson(request, appOauthCompleteSchema)
    return sendJson(response, 200, await complete(body.callbackUrl))
  }
  if (path === '/api/apps/mcp') {
    if (method === 'GET') return sendJson(response, 200, mcp.list())
    if (method === 'POST') return sendJson(response, 201, mcp.create(await readJson(request, mcpDraftCreateSchema)))
  }
  if (path === '/api/apps/mcp/parse-draft' && method === 'POST') {
    const { text } = await readJson(request, mcpDraftRequestSchema)
    return sendJson(response, 200, mcp.parse(text))
  }
  const remote = /^\/api\/apps\/mcp\/([^/]+)(?:\/(test|tools|oauth\/start|disconnect))?$/u.exec(path)
  if (remote && appIdSchema.safeParse(remote[1]).success) {
    const id = remote[1]!
    const action = remote[2]
    if (method === 'PATCH' && !action) return sendJson(response, 200, mcp.patch(id, await readJson(request, mcpPatchSchema)))
    if (method === 'PATCH' && action === 'tools') return sendJson(response, 200, mcp.grant(id, await readJson(request, appGrantsSchema)))
    if (method === 'POST' && action === 'test') return sendJson(response, 200, await mcp.test(id))
    if (method === 'POST' && action === 'oauth/start') return sendJson(response, 200, await mcp.startOauth(id))
    if ((method === 'POST' && action === 'disconnect') || (method === 'DELETE' && !action)) {
      mcp.disconnect(id, method === 'DELETE')
      return sendJson(response, 204)
    }
  }
  if (path === '/api/apps/composio' && method === 'GET') return sendJson(response, 200, await composio.refresh(searchParams.get('refresh') === '1'))
  if (path === '/api/apps/composio/toolkits' && method === 'GET') {
    const query = composioToolkitQuerySchema.safeParse(searchParams.get('q') ?? '')
    if (!query.success) return sendJson(response, 400, { error: 'apps_composio_toolkit_query_invalid' })
    return sendJson(response, 200, await composio.catalog(query.data, searchParams.get('refresh') === '1'))
  }
  if (path === '/api/apps/composio/key') {
    if (method === 'POST') {
      composio.setKey((await readJson(request, composioKeySchema)).key)
      return sendJson(response, 204)
    }
    if (method === 'DELETE') {
      composio.deleteKey()
      return sendJson(response, 204)
    }
  }
  if (path === '/api/apps/composio/accounts' && method === 'POST') {
    return sendJson(response, 201, composio.create(await readJson(request, composioAccountCreateSchema)))
  }
  const account = /^\/api\/apps\/composio\/accounts\/([^/]+)\/(connect|sync-tools|tools|disconnect)$/u.exec(path)
  if (account && appIdSchema.safeParse(account[1]).success) {
    const [_, id, action] = account
    if (method === 'POST' && action === 'connect') return sendJson(response, 200, await composio.connect(id!))
    if (method === 'POST' && action === 'sync-tools') return sendJson(response, 200, await composio.sync(id!))
    if (method === 'POST' && action === 'disconnect') return sendJson(response, 200, await composio.disconnect(id!))
    if (method === 'PATCH' && action === 'tools') return sendJson(response, 200, composio.grant(id!, await readJson(request, appGrantsSchema)))
  }
  return sendLocalizedError(request, response, 404, '资源不存在')
}
