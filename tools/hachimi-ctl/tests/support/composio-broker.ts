import { once } from 'node:events'
import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { createComposioClient } from '../../../../apps/composio-broker/src/composio.ts'
import { createHandler } from '../../../../apps/composio-broker/src/handler.ts'
import { createBrokerServer } from '../../../../apps/composio-broker/src/main.ts'
import type { Installation } from '../../../../apps/composio-broker/src/store-types.ts'

const serviceKey = 'ak_synthetic_managed_broker_fixture'
const authorizeBase = 'https://connect.composio.dev/link/'
const catalog = [
  ['linear', 'Linear'], ['slack', 'Slack'], ['notion', 'Notion'], ['github', 'GitHub'], ['googlecalendar', 'Google Calendar'],
  ['gmail', 'Gmail'], ['asana', 'Asana'], ['custom', 'Custom'],
].map(([slug, name]) => ({
  slug, name, meta: { description: 'Live fixture ' + name },
  auth_schemes: ['oauth2'], composio_managed_auth_schemes: slug === 'custom' ? [] : ['oauth2'],
}))

export const managedRead = 'GITHUB_GET_A_REPOSITORY'
export const managedWrite = 'GITHUB_CREATE_AN_ISSUE'
const repository = { title: 'fixture repository', saved: true, details: { visibility: 'private', topics: ['fixture'] } }
export const managedReadResult = JSON.stringify(repository)
export const managedWriteResult = JSON.stringify(repository)

type Account = { id: string; user_id: string; toolkit: { slug: string }; status: string; is_disabled: boolean; alias?: string }
type BrokerCall = { method: string; path: string; authorization: string | null; projectKey: string | null }
export type BrokerToolOverride = {
  version?: string
  input_parameters?: Record<string, unknown>
  output_parameters?: Record<string, unknown>
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }
  removed?: boolean
  executeResult?: { status?: number; body: object }
}

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('fixture_broker_address')
  return 'http://127.0.0.1:' + address.port
}

async function close(server: Server) {
  const ended = once(server, 'close')
  server.close()
  server.closeAllConnections()
  await ended
}

export async function composioBrokerFixture() {
  const installations = new Map<string, Installation>()
  const accounts = new Map<string, Account>()
  const sessions = new Map<string, { user_id: string; toolkit: string }>()
  const callbacks = new Map<string, URL>()
  const calls: BrokerCall[] = []
  const executions: object[] = []
  let version = '20251103_00'
  let disconnectStatus = 0
  let accountsStatus = 0
  let includeAccountId = true
  const accountGates: { gate: Promise<void>; ready: () => void }[] = []
  const toolkitGates: { gate: Promise<void>; ready: () => void }[] = []
  const toolGates: { gate: Promise<void>; ready: () => void }[] = []
  const overrides = new Map<string, BrokerToolOverride>()
  let extraSlugs: string[] = []
  let visibleCatalog = catalog
  const allSlugs = () => [managedRead, managedWrite, ...extraSlugs]
  const tool = (slug: string) => {
    const custom = overrides.get(slug)
    return {
      slug, toolkit: { slug: 'github' }, version: custom?.version ?? version, description: 'Fixture tool ' + slug,
      input_parameters: custom?.input_parameters ?? { repository: { type: 'string', required: true } },
      output_parameters: custom?.output_parameters ?? (slug === managedRead ? { title: { type: 'string' } } : { saved: { type: 'boolean' } }),
      ...(custom?.annotations && { annotations: custom.annotations }),
    }
  }
  const upstream = createServer(async (request, response) => {
    const reply = (data: object, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(data))
    }
    if (request.headers['x-api-key'] !== serviceKey) return reply({}, 401)
    const url = new URL(request.url!, 'http://localhost')
    const path = url.pathname.replace(/^\/api\/v3/u, '')
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined
    if (path === '/toolkits') {
      const search = (url.searchParams.get('search') ?? '').toLowerCase()
      return reply({ items: visibleCatalog.filter(({ name, slug }) => name?.toLowerCase().includes(search) || slug?.includes(search)) })
    }
    if (path === '/tool_router/session') {
      const sessionId = 'trs_fixture_' + (sessions.size + 1)
      sessions.set(sessionId, { user_id: body.user_id, toolkit: body.toolkits.enable[0] })
      return reply({ session_id: sessionId, config: { user_id: body.user_id } }, 201)
    }
    const session = /^\/tool_router\/session\/([^/]+)\/link$/u.exec(path)?.[1]
    if (session) {
      const scope = sessions.get(session)
      if (!scope || scope.toolkit !== body.toolkit) return reply({}, 400)
      const id = 'ca_managed_' + (callbacks.size + 1)
      callbacks.set(id, new URL(body.callback_url))
      accounts.set(id, { id, user_id: scope.user_id, toolkit: { slug: body.toolkit }, status: 'INITIATED', is_disabled: false, alias: body.alias })
      return reply({ ...(includeAccountId && { connected_account_id: id }), redirect_url: authorizeBase + id }, 201)
    }
    if (path === '/connected_accounts') return reply({ items: [...accounts.values()] })
    const accountId = /^\/connected_accounts\/([^/]+)$/u.exec(path)?.[1]
    if (accountId) {
      const account = accounts.get(accountId)
      if (!account) return reply({}, 404)
      if (request.method !== 'DELETE') return reply(account)
      if (disconnectStatus) return reply({}, disconnectStatus)
      accounts.delete(accountId)
      response.writeHead(204).end()
      return
    }
    if (path === '/tools') return reply({ items: allSlugs().filter((slug) => !overrides.get(slug)?.removed).map(tool) })
    for (const slug of allSlugs()) {
      if (path === '/tools/' + slug) return overrides.get(slug)?.removed ? reply({}, 404) : reply(tool(slug))
      if (path === '/tools/execute/' + slug) {
        const account = accounts.get(body.connected_account_id)
        if (!account || account.user_id !== body.user_id || body.version !== tool(slug).version) return reply({}, 400)
        const custom = overrides.get(slug)?.executeResult
        if (custom) return reply(custom.body, custom.status ?? 200)
        executions.push({ slug, ...body })
        return reply({ successful: true, data: { ...repository, details: { ...repository.details, accessToken: 'fixture-returned-token' } } })
      }
    }
    return reply({}, 404)
  })
  const upstreamUrl = await listen(upstream)
  const handler = createHandler({
    timingSafeEqual,
    store: {
      insert(entry, digest) { installations.set(digest, entry) },
      authenticate(digest) { return installations.get(digest) },
    },
    composio: createComposioClient(serviceKey, upstreamUrl + '/api/v3'),
  })
  const broker = createBrokerServer(async (request) => {
    calls.push({ method: request.method, path: new URL(request.url).pathname,
      authorization: request.headers.get('authorization'), projectKey: request.headers.get('x-api-key') })
    if (accountsStatus && new URL(request.url).pathname === '/v1/accounts') return Response.json({ error: 'fixture_failure' }, { status: accountsStatus })
    const path = new URL(request.url).pathname
    const gate = path === '/v1/accounts' ? accountGates.shift()
      : path === '/v1/toolkits' ? toolkitGates.shift()
      : /^\/v1\/accounts\/[^/]+\/tools$/u.test(path) ? toolGates.shift()
      : undefined
    const response = await handler(request)
    if (gate) { gate.ready(); await gate.gate }
    return response
  })
  const url = await listen(broker).catch(async (error: unknown) => { await close(upstream); throw error })
  return {
    url, calls, executions, accounts, installations,
    close: async () => { await Promise.all([close(broker), close(upstream)]) },
    omitAccountIds() { includeAccountId = false },
    setVersion(next: string) { version = next },
    setToolOverride(slug: string, next: BrokerToolOverride | undefined) {
      if (next) overrides.set(slug, next)
      else overrides.delete(slug)
    },
    setExtraTools(slugs: string[]) { extraSlugs = [...slugs] },
    setDisconnectStatus(status: number) { disconnectStatus = status },
    setAccountsStatus(status: number) { accountsStatus = status },
    hideToolkit(slug: string) { visibleCatalog = visibleCatalog.filter((item) => item.slug !== slug) },
    delayNextAccounts(gate: Promise<void>) {
      const ready = Promise.withResolvers<void>()
      accountGates.push({ gate, ready: ready.resolve })
      return ready.promise
    },
    delayNextToolkits(gate: Promise<void>) {
      const ready = Promise.withResolvers<void>()
      toolkitGates.push({ gate, ready: ready.resolve })
      return ready.promise
    },
    delayNextTools(gate: Promise<void>) {
      const ready = Promise.withResolvers<void>()
      toolGates.push({ gate, ready: ready.resolve })
      return ready.promise
    },
    callback(authorizeUrl: string, activate = true) {
      if (!authorizeUrl.startsWith(authorizeBase)) throw new Error('fixture_broker_authorize_url')
      const id = authorizeUrl.slice(authorizeBase.length)
      const account = accounts.get(id)
      if (!account) throw new Error('fixture_broker_account')
      if (activate) account.status = 'ACTIVE'
      const callback = new URL(callbacks.get(id)!)
      callback.searchParams.set('status', 'success')
      callback.searchParams.set('connected_account_id', id)
      return callback
    },
  }
}
