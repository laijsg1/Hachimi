import { identifier, object, readJson, string } from './json.ts'

const defaultBase = 'https://backend.composio.dev/api/v3'
const maxResponseBytes = 8 * 1024 * 1024

export class ComposioError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string) {
    super(code)
    this.status = status
    this.code = code
  }
}

function upstreamFailed() {
  return new ComposioError(502, 'composio_upstream_failed')
}

function checkedObject(value: unknown) {
  const result = object(value)
  if (!result) throw upstreamFailed()
  return result
}

function checkedId(value: unknown) {
  const result = string(value)
  if (!result || !identifier.test(result)) throw upstreamFailed()
  return result
}

function strings(value: unknown) {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function toolkitSummary(item: unknown) {
  const toolkit = checkedObject(item)
  const meta = object(toolkit.meta)
  const slug = checkedId(toolkit.slug)
  return {
    name: string(toolkit.name) ?? slug,
    slug,
    description: string(meta?.description) ?? '',
    logo: string(meta?.logo) ?? null,
    authSchemes: strings(toolkit.auth_schemes),
    managedAuth: strings(toolkit.composio_managed_auth_schemes).length > 0,
  }
}

function accountSummary(account: Record<string, unknown>) {
  return {
    id: checkedId(account.id),
    toolkit: checkedId(object(account.toolkit)?.slug),
    status: string(account.status) ?? 'UNKNOWN',
    alias: string(account.alias) ?? null,
    isDisabled: account.is_disabled === true,
  }
}

function toolSchema(parameters: Record<string, unknown>) {
  if (typeof parameters.type === 'string' || typeof parameters.$ref === 'string') return parameters
  const required: string[] = []
  const properties = Object.fromEntries(Object.entries(parameters).map(([name, field]) => {
    const schema = object(field)
    if (typeof schema?.required !== 'boolean') return [name, field]
    const { required: isRequired, ...property } = schema
    if (isRequired) required.push(name)
    return [name, property]
  }))
  return { type: 'object', properties, ...(required.length > 0 && { required }) }
}

function toolSummary(item: unknown) {
  const tool = checkedObject(item)
  const slug = checkedId(tool.slug)
  const output = object(tool.output_parameters)
  const annotations = Object.fromEntries(['readOnlyHint', 'destructiveHint'].flatMap((hint) => {
    const value = object(tool.annotations)?.[hint] ?? tool[hint]
    if (typeof value === 'boolean') return [[hint, value]]
    return strings(tool.tags).includes(hint) ? [[hint, true]] : []
  }))
  return {
    slug,
    name: string(tool.name) ?? slug,
    description: string(tool.description) ?? '',
    inputSchema: toolSchema(object(tool.input_parameters) ?? {}),
    outputSchema: output ? toolSchema(output) : null,
    version: string(tool.version) ?? 'latest',
    ...(Object.keys(annotations).length && { annotations }),
  }
}

function connectRedirect(value: unknown) {
  const url = URL.parse(string(value) ?? '')
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port ||
      (url.hostname !== 'composio.dev' && !url.hostname.endsWith('.composio.dev'))) {
    throw upstreamFailed()
  }
  return url.href
}

function normalizeBase(raw: string) {
  const url = URL.parse(raw)
  const local = url && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
  if (!url || (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash) {
    throw new Error('invalid_composio_api_base')
  }
  return url.href.replace(/\/+$/u, '')
}

export function createComposioClient(apiKey: string | undefined, apiBase = defaultBase) {
  const base = normalizeBase(apiBase)

  async function request(path: string, method = 'GET', input?: object) {
    if (!apiKey) throw new ComposioError(503, 'composio_not_configured')
    const signal = AbortSignal.timeout(20_000)
    try {
      const response = await fetch(base + path, {
        method,
        headers: {
          accept: 'application/json',
          'x-api-key': apiKey,
          ...(input && { 'content-type': 'application/json' }),
        },
        body: input && JSON.stringify(input),
        redirect: 'manual',
        signal,
      })
      if (!response.ok || method === 'DELETE') {
        await response.body?.cancel()
        if (response.status === 404) return undefined
        if (!response.ok) throw upstreamFailed()
        return {}
      }
      const value = checkedObject(await readJson(response.body, maxResponseBytes))
      if (JSON.stringify(value).includes(JSON.stringify(apiKey).slice(1, -1))) throw upstreamFailed()
      return value
    } catch {
      if (signal.aborted) throw new ComposioError(504, 'composio_upstream_timeout')
      throw upstreamFailed()
    }
  }

  function page(value: unknown) {
    const data = checkedObject(value)
    if (!Array.isArray(data.items)) throw upstreamFailed()
    return { items: data.items as unknown[], cursor: string(data.next_cursor) }
  }

  async function* pages(path: string, query: URLSearchParams) {
    const seen = new Set<string>()
    for (let index = 0; index < 40; index += 1) {
      const { items, cursor } = page(await request(path + '?' + query))
      yield items
      if (!cursor) return
      if (cursor.length > 1024 || seen.has(cursor)) throw upstreamFailed()
      seen.add(cursor)
      query.set('cursor', cursor)
    }
    throw upstreamFailed()
  }

  async function ownedAccount(id: string, userId: string) {
    const account = await request('/connected_accounts/' + id)
    if (account?.id !== id || account.user_id !== userId) throw new ComposioError(404, 'account_not_found')
    return accountSummary(account)
  }

  async function activeAccount(id: string, userId: string) {
    const account = await ownedAccount(id, userId)
    if (account.status !== 'ACTIVE' || account.isDisabled) throw new ComposioError(409, 'account_not_active')
    return account
  }

  return {
    configured: Boolean(apiKey),
    async toolkits(search: string, limit: number, userId: string) {
      const query = new URLSearchParams({ sort_by: 'usage', limit: String(limit), user_id: userId })
      if (search) query.set('search', search)
      return page(await request('/toolkits?' + query)).items.slice(0, limit).map(toolkitSummary)
    },
    async connect(toolkit: string, userId: string, callbackUrl: string | undefined, alias?: string) {
      const session = checkedObject(await request('/tool_router/session', 'POST', {
        user_id: userId,
        toolkits: { enable: [toolkit] },
        instant: false,
        workbench: { enable: false },
        multi_account: { enable: true, max_accounts_per_toolkit: 10, require_explicit_selection: true },
      }))
      const reportedUser = object(session.config)?.user_id
      if (reportedUser !== undefined && reportedUser !== userId) throw upstreamFailed()
      const sessionId = checkedId(session.session_id)
      const link = checkedObject(await request('/tool_router/session/' + sessionId + '/link', 'POST', {
        toolkit,
        ...(callbackUrl && { callback_url: callbackUrl }),
        ...(alias && { alias }),
      }))
      return {
        ...(link.connected_account_id != null && { accountId: checkedId(link.connected_account_id) }),
        redirectUrl: connectRedirect(link.redirect_url),
        status: 'INITIATED',
      }
    },
    async accounts(userId: string) {
      const accounts = []
      const query = new URLSearchParams({ user_ids: userId, limit: '100' })
      for await (const items of pages('/connected_accounts', query)) {
        for (const item of items) {
          const account = checkedObject(item)
          if (account.user_id === userId) accounts.push(accountSummary(account))
        }
      }
      return accounts
    },
    async disconnect(id: string, userId: string) {
      await ownedAccount(id, userId)
      await request('/connected_accounts/' + id, 'DELETE')
    },
    async tools(id: string, userId: string) {
      const account = await activeAccount(id, userId)
      const query = new URLSearchParams({
        toolkit_slug: account.toolkit, toolkit_versions: 'latest', limit: '100', user_id: userId,
      })
      const tools = []
      for await (const items of pages('/tools', query)) {
        for (const item of items) {
          if (object(object(item)?.toolkit)?.slug === account.toolkit) tools.push(toolSummary(item))
        }
      }
      return tools
    },
    async execute(id: string, userId: string, toolSlug: string, args: Record<string, unknown>, expectedVersion?: string) {
      const account = await activeAccount(id, userId)
      const query = new URLSearchParams({ toolkit_versions: 'latest' })
      const tool = await request('/tools/' + toolSlug + '?' + query)
      if (tool?.slug !== toolSlug || object(tool.toolkit)?.slug !== account.toolkit) {
        throw new ComposioError(404, 'tool_not_found')
      }
      const version = string(tool.version) ?? 'latest'
      if (expectedVersion !== undefined && expectedVersion !== version) throw new ComposioError(409, 'tool_version_changed')
      const result = checkedObject(await request('/tools/execute/' + toolSlug, 'POST', {
        connected_account_id: id,
        user_id: userId,
        version,
        arguments: args,
      }))
      if (result.successful === false) throw new ComposioError(502, 'composio_tool_failed')
      if (result.successful !== true) throw upstreamFailed()
      return { successful: true, data: result.data ?? null }
    },
  }
}
