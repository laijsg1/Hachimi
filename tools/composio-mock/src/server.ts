import { createHash, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createComposioClient } from '../../../apps/composio-broker/src/composio.ts'
import { createHandler } from '../../../apps/composio-broker/src/handler.ts'
import { createBrokerServer } from '../../../apps/composio-broker/src/main.ts'
import type { Installation } from '../../../apps/composio-broker/src/store-types.ts'
import {
  createBaseTools,
  DEFAULT_TOOL_VERSION,
  executeMockTool,
  generateSyntheticGithubTools,
  MOCK_TOOLKITS,
} from './catalog.ts'
import { createWorldDriver, diffMockWorlds, replaceWorldState } from './driver.ts'
import { createSeedWorld } from './seed-world.ts'
import type {
  ComposioWorldDriver,
  FaultRule,
  MockBrokerCallRecord,
  MockCalendarEvent,
  MockConfluencePage,
  MockConnectedAccount,
  MockDriveFile,
  MockEmail,
  MockExecutionRecord,
  MockGithubIssue,
  MockLinearIssue,
  MockNotionPage,
  MockOutlookMessage,
  MockSlackMessage,
  MockTodoistTask,
  MockToolDefinition,
  MockToolOverride,
  MockToolkitSlug,
  MockWorldMutationRecord,
  MockWorldState,
} from './types.ts'

const SERVICE_KEY = 'ak_hachimi_composio_mock_service_key'
const AUTHORIZE_BASE = 'https://connect.composio.dev/link/'

function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 32) return 'null'
  if (value === null || typeof value === 'string' || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value))) {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item: unknown) => canonicalJson(item === undefined ? null : item, depth + 1)).join(',') + ']'
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return '{' + entries.map(([key, item]) => JSON.stringify(key) + ':' + canonicalJson(item, depth + 1)).join(',') + '}'
  }
  return 'null'
}

function canonicalParamsHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

function isReadOnlyTool(tool: MockToolDefinition | undefined): boolean | undefined {
  if (!tool) return undefined
  if (tool.annotations?.destructiveHint === true) return false
  if (typeof tool.annotations?.readOnlyHint === 'boolean') return tool.annotations.readOnlyHint
  return false
}

export type ComposioMockOptions = {
  brokerPort?: number
  controlPort?: number
  /** Optional Bearer token required on all control-plane requests when set. */
  controlAuthToken?: string
  registrationToken?: string
  defaultVersion?: string
  syntheticGithubTools?: number
  seedRandom?: () => number
  now?: () => number
  /** Append-only JSONL log path flushed synchronously on every execution and world mutation. */
  executionLogPath?: string
  /** Optional synchronous hook invoked right after each execution record is recorded. */
  onExecution?: (record: MockExecutionRecord) => void
  /** Optional synchronous hook invoked right after each world mutation record is recorded. */
  onMutation?: (record: MockWorldMutationRecord) => void
}

async function listenLoopback(server: Server, port = 0): Promise<string> {
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('composio_mock_listen_failed')
  return `http://127.0.0.1:${address.port}`
}

async function closeServer(server: Server): Promise<void> {
  const closed = once(server, 'close')
  server.close()
  server.closeAllConnections()
  await closed
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  if (!chunks.length) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  return JSON.parse(text) as Record<string, unknown>
}

function authorizeControlBearer(header: string | undefined, expectedToken: string): boolean {
  if (!header || !header.startsWith('Bearer ')) return false
  const actual = Buffer.from(header.slice('Bearer '.length), 'utf8')
  const expected = Buffer.from(expectedToken, 'utf8')
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(payload))
}

export async function startComposioMock(options: ComposioMockOptions = {}) {
  const rand = options.seedRandom ?? Math.random
  let getNow: () => number = options.now ?? Date.now
  let defaultVersion = options.defaultVersion ?? DEFAULT_TOOL_VERSION
  const world: MockWorldState = createSeedWorld(getNow())
  const syntheticCount = options.syntheticGithubTools ?? 0
  let baseTools: MockToolDefinition[] = [
    ...createBaseTools(defaultVersion),
    ...(syntheticCount > 0 ? generateSyntheticGithubTools(syntheticCount, defaultVersion) : []),
  ]
  const toolOverrides = new Map<string, MockToolOverride>()
  const installations = new Map<string, Installation>()
  const accounts = new Map<string, MockConnectedAccount>()
  const sessions = new Map<string, { user_id: string; toolkit: MockToolkitSlug }>()
  const authConfigs = new Map<string, { id: string; toolkit: { slug: MockToolkitSlug }; auth_scheme: string; status: 'ENABLED' }>()
  const callbacks = new Map<string, URL>()
  const faults: FaultRule[] = []
  const brokerCalls: MockBrokerCallRecord[] = []
  const executions: MockExecutionRecord[] = []
  const mutations: MockWorldMutationRecord[] = []
  let callSeq = 0
  let execSeq = 0
  let mutationSeq = 0
  let accountCounter = 0

  if (options.executionLogPath) {
    mkdirSync(dirname(options.executionLogPath), { recursive: true, mode: 0o700 })
  }

  function recordExecution(entry: MockExecutionRecord): void {
    executions.push(entry)
    if (options.executionLogPath) {
      appendFileSync(
        options.executionLogPath,
        JSON.stringify({ kind: 'execution', record: entry }) + '\n',
        { mode: 0o600 },
      )
    }
    options.onExecution?.(entry)
  }

  function recordMutation(entry: MockWorldMutationRecord): void {
    mutations.push(entry)
    if (options.executionLogPath) {
      appendFileSync(
        options.executionLogPath,
        JSON.stringify({ kind: 'mutation', record: entry }) + '\n',
        { mode: 0o600 },
      )
    }
    options.onMutation?.(entry)
  }

  function effectiveTool(base: MockToolDefinition): MockToolDefinition | undefined {
    const override = toolOverrides.get(base.slug)
    if (override?.removed || base.removed) return undefined
    return {
      ...base,
      ...(override?.version !== undefined && { version: override.version }),
      ...(override?.description !== undefined && { description: override.description }),
      ...(override?.input_parameters !== undefined && { input_parameters: override.input_parameters }),
      ...(override?.output_parameters !== undefined && { output_parameters: override.output_parameters }),
      ...(override?.annotations !== undefined && { annotations: override.annotations }),
    }
  }

  function listToolsForToolkit(toolkit?: string): MockToolDefinition[] {
    const list: MockToolDefinition[] = []
    for (const tool of baseTools) {
      if (toolkit && tool.toolkit !== toolkit) continue
      const resolved = effectiveTool(tool)
      if (resolved) list.push(resolved)
    }
    return list
  }

  function findTool(slug: string): MockToolDefinition | undefined {
    const base = baseTools.find((t) => t.slug === slug)
    return base ? effectiveTool(base) : undefined
  }

  function matchFault(ctx: { path: string; toolSlug?: string; toolkit?: string }): FaultRule | undefined {
    for (let i = 0; i < faults.length; i++) {
      const rule = faults[i]!
      if (rule.remaining !== undefined && rule.remaining <= 0) continue
      if (rule.toolSlug && rule.toolSlug !== ctx.toolSlug) continue
      if (rule.toolkit && rule.toolkit !== ctx.toolkit) continue
      if (rule.pathPattern && !new RegExp(rule.pathPattern, 'u').test(ctx.path)) continue
      const prob = rule.probability ?? 1
      if (prob < 1 && rand() > prob) continue
      if (rule.remaining !== undefined) {
        rule.remaining -= 1
      }
      return rule
    }
    return undefined
  }

  function toComposioToolJson(tool: MockToolDefinition) {
    return {
      slug: tool.slug,
      name: tool.name,
      toolkit: { slug: tool.toolkit },
      version: tool.version,
      description: tool.description,
      input_parameters: tool.input_parameters,
      output_parameters: tool.output_parameters ?? null,
      ...(tool.annotations && { annotations: tool.annotations }),
    }
  }

  const upstream = createServer(async (request, response) => {
    try {
    const started = getNow()
    const wallStart = Date.now()
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const rawPath = url.pathname
    const path = rawPath.replace(/^\/api\/v3(?:\.1)?/u, '')

    const apiKey = request.headers['x-api-key']
    if (typeof apiKey !== 'string' || !apiKey.startsWith('ak_')) {
      return sendJson(response, 401, { error: 'unauthorized' })
    }

    const body = request.method === 'POST' || request.method === 'PATCH' ? await readJsonBody(request) : {}

    const executeMatch = /^\/tools\/execute\/([^/]+)$/u.exec(path)
    const toolMatch = /^\/tools\/([^/]+)$/u.exec(path)
    const toolSlug = executeMatch?.[1] ?? toolMatch?.[1]
    const matchedTool = toolSlug ? findTool(toolSlug) : undefined
    const fault = matchFault({ path, toolSlug, toolkit: matchedTool?.toolkit ?? (url.searchParams.get('toolkit_slug') ?? undefined) })

    if (fault?.delayMs && fault.delayMs > 0) {
      await delay(fault.delayMs)
    }
    if (fault?.malformedJson) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{"broken_json":')
      return
    }
    if (fault?.status) {
      if (executeMatch) {
        const faultArgs = (typeof body.arguments === 'object' && body.arguments !== null
          ? body.arguments
          : {}) as Record<string, unknown>
        recordExecution({
          seq: ++execSeq,
          timestampMs: started,
          toolkit: matchedTool?.toolkit ?? 'unknown',
          toolSlug: executeMatch[1]!,
          connectedAccountId: String(body.connected_account_id ?? ''),
          userId: String(body.user_id ?? ''),
          version: String(body.version ?? ''),
          arguments: structuredClone(faultArgs),
          canonicalParamsHash: canonicalParamsHash(faultArgs),
          ...(isReadOnlyTool(matchedTool) !== undefined && { readOnly: isReadOnlyTool(matchedTool) }),
          mutatedWorld: false,
          ok: false,
          status: fault.status,
          errorCode: fault.errorCode ?? `fault_http_${fault.status}`,
          durationMs: Date.now() - wallStart,
          faultId: fault.id,
        })
      }
      return sendJson(response, fault.status, { error: fault.errorCode ?? `mock_fault_${fault.status}` })
    }

    // 1. Toolkits catalog
    if (path === '/toolkits' && request.method === 'GET') {
      const search = (url.searchParams.get('search') ?? '').toLowerCase()
      const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit') ?? '100') || 100))
      const items = MOCK_TOOLKITS
        .filter((t) => !search || t.slug.includes(search) || t.name.toLowerCase().includes(search) || t.description.toLowerCase().includes(search))
        .slice(0, limit)
        .map((t) => ({
          slug: t.slug,
          name: t.name,
          meta: { description: t.description, ...(t.logo && { logo: t.logo }) },
          auth_schemes: ['oauth2'],
          composio_managed_auth_schemes: t.managedAuth ? ['oauth2'] : [],
        }))
      return sendJson(response, 200, { items })
    }

    // 2. Managed tool_router session & link
    if (path === '/tool_router/session' && request.method === 'POST') {
      const toolkitsObj = body.toolkits as { enable?: string[] } | undefined
      const slug = toolkitsObj?.enable?.[0] as MockToolkitSlug | undefined
      if (!slug || !MOCK_TOOLKITS.some((t) => t.slug === slug)) {
        return sendJson(response, 400, { error: 'unknown_toolkit' })
      }
      const sessionId = `trs_mock_${sessions.size + 1}`
      sessions.set(sessionId, { user_id: String(body.user_id ?? ''), toolkit: slug })
      return sendJson(response, 201, { session_id: sessionId, config: { user_id: body.user_id } })
    }

    const sessionLinkMatch = /^\/tool_router\/session\/([^/]+)\/link$/u.exec(path)
    if (sessionLinkMatch && request.method === 'POST') {
      const scope = sessions.get(sessionLinkMatch[1]!)
      if (!scope || scope.toolkit !== body.toolkit) {
        return sendJson(response, 400, { error: 'invalid_session_scope' })
      }
      const id = `ca_mock_${scope.toolkit}_${++accountCounter}`
      const callbackUrl = typeof body.callback_url === 'string' ? body.callback_url : undefined
      if (callbackUrl) callbacks.set(id, new URL(callbackUrl))
      accounts.set(id, {
        id,
        user_id: scope.user_id,
        toolkit: { slug: scope.toolkit },
        status: 'INITIATED',
        is_disabled: false,
        alias: typeof body.alias === 'string' ? body.alias : undefined,
        callbackUrl,
        createdAtMs: getNow(),
      })
      return sendJson(response, 201, { connected_account_id: id, redirect_url: AUTHORIZE_BASE + id })
    }

    // 3. Direct-key auth_configs & connected_accounts/link
    if (path === '/auth_configs') {
      if (request.method === 'GET') {
        const slug = url.searchParams.get('toolkit_slug')
        const items = [...authConfigs.values()].filter((c) => !slug || c.toolkit.slug === slug)
        return sendJson(response, 200, { items })
      }
      if (request.method === 'POST') {
        const slug = ((body.toolkit as { slug?: string } | undefined)?.slug ?? '') as MockToolkitSlug
        const id = `ac_mock_${slug}_${authConfigs.size + 1}`
        const entry = { id, toolkit: { slug }, auth_scheme: 'OAUTH2', status: 'ENABLED' as const }
        authConfigs.set(id, entry)
        return sendJson(response, 201, { toolkit: { slug }, auth_config: { id, auth_scheme: 'OAUTH2' } })
      }
    }
    if (path === '/connected_accounts/link' && request.method === 'POST') {
      const config = authConfigs.get(String(body.auth_config_id ?? ''))
      if (!config) return sendJson(response, 404, { error: 'auth_config_not_found' })
      const id = `ca_direct_${config.toolkit.slug}_${++accountCounter}`
      const callbackUrl = typeof body.callback_url === 'string' ? body.callback_url : undefined
      if (callbackUrl) callbacks.set(id, new URL(callbackUrl))
      accounts.set(id, {
        id,
        user_id: String(body.user_id ?? ''),
        toolkit: { slug: config.toolkit.slug },
        status: 'INITIATED',
        is_disabled: false,
        callbackUrl,
        createdAtMs: getNow(),
      })
      return sendJson(response, 201, { connected_account_id: id, redirect_url: AUTHORIZE_BASE + id })
    }

    // 4. Connected accounts list / get / delete
    if (path === '/connected_accounts' && request.method === 'GET') {
      const userFilter = url.searchParams.get('user_ids')
      const items = [...accounts.values()]
        .filter((a) => !userFilter || a.user_id === userFilter)
        .map(({ callbackUrl: _cb, createdAtMs: _ts, ...rest }) => rest)
      return sendJson(response, 200, { items })
    }

    const accountMatch = /^\/connected_accounts\/([^/]+)$/u.exec(path)
    if (accountMatch) {
      const account = accounts.get(accountMatch[1]!)
      if (!account) return sendJson(response, 404, { error: 'account_not_found' })
      if (request.method === 'DELETE') {
        accounts.delete(account.id)
        response.writeHead(204).end()
        return
      }
      const { callbackUrl: _cb, createdAtMs: _ts, ...rest } = account
      return sendJson(response, 200, rest)
    }

    // 5. Tools list (paginated) & single tool get
    if (path === '/tools' && request.method === 'GET') {
      const toolkitSlug = url.searchParams.get('toolkit_slug') ?? undefined
      const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit') ?? '100') || 100))
      const cursor = Number(url.searchParams.get('cursor') ?? '0') || 0
      const all = listToolsForToolkit(toolkitSlug)
      const slice = all.slice(cursor, cursor + limit).map(toComposioToolJson)
      const nextCursor = cursor + limit < all.length ? String(cursor + limit) : null
      return sendJson(response, 200, { items: slice, ...(nextCursor && { next_cursor: nextCursor }) })
    }

    if (toolMatch && request.method === 'GET') {
      const tool = findTool(toolMatch[1]!)
      if (!tool) return sendJson(response, 404, { error: 'tool_not_found' })
      return sendJson(response, 200, toComposioToolJson(tool))
    }

    // 6. Tool execution
    if (executeMatch && request.method === 'POST') {
      const slug = executeMatch[1]!
      const tool = findTool(slug)
      const accountId = String(body.connected_account_id ?? '')
      const userId = String(body.user_id ?? '')
      const version = String(body.version ?? 'latest')
      const args = (typeof body.arguments === 'object' && body.arguments !== null
        ? body.arguments
        : {}) as Record<string, unknown>

      const account = accounts.get(accountId)
      const paramsHash = canonicalParamsHash(args)
      const readOnly = isReadOnlyTool(tool)
      if (!tool || !account || account.user_id !== userId || account.status !== 'ACTIVE' || account.is_disabled) {
        recordExecution({
          seq: ++execSeq,
          timestampMs: started,
          toolkit: tool?.toolkit ?? 'unknown',
          toolSlug: slug,
          connectedAccountId: accountId,
          userId,
          version,
          arguments: structuredClone(args),
          canonicalParamsHash: paramsHash,
          ...(readOnly !== undefined && { readOnly }),
          mutatedWorld: false,
          ok: false,
          status: 400,
          errorCode: !tool ? 'tool_not_found' : 'account_invalid',
          durationMs: Date.now() - wallStart,
        })
        return sendJson(response, 400, { error: !tool ? 'tool_not_found' : 'account_invalid' })
      }
      if (version !== tool.version) {
        recordExecution({
          seq: ++execSeq,
          timestampMs: started,
          toolkit: tool.toolkit,
          toolSlug: slug,
          connectedAccountId: accountId,
          userId,
          version,
          arguments: structuredClone(args),
          canonicalParamsHash: paramsHash,
          ...(readOnly !== undefined && { readOnly }),
          mutatedWorld: false,
          ok: false,
          status: 409,
          errorCode: 'tool_version_changed',
          durationMs: Date.now() - wallStart,
        })
        return sendJson(response, 409, { error: 'tool_version_changed' })
      }

      if (fault?.toolFailureMessage) {
        recordExecution({
          seq: ++execSeq,
          timestampMs: started,
          toolkit: tool.toolkit,
          toolSlug: slug,
          connectedAccountId: accountId,
          userId,
          version,
          arguments: structuredClone(args),
          canonicalParamsHash: paramsHash,
          ...(readOnly !== undefined && { readOnly }),
          mutatedWorld: false,
          ok: false,
          status: 200,
          errorCode: fault.toolFailureMessage,
          durationMs: Date.now() - wallStart,
          faultId: fault.id,
        })
        return sendJson(response, 200, { successful: false, error: fault.toolFailureMessage })
      }

      const beforeWorld = structuredClone(world)
      const result = executeMockTool(world, slug, args, getNow())
      const worldDiffs = diffMockWorlds(beforeWorld, world)
      const currentExecSeq = ++execSeq
      for (const diff of worldDiffs) {
        recordMutation({
          seq: ++mutationSeq,
          timestampMs: started,
          executionSeq: currentExecSeq,
          source: 'tool_execute',
          toolkit: tool.toolkit,
          toolSlug: slug,
          connectedAccountId: accountId,
          ...diff,
        })
      }
      const data = fault?.injectSecretToken && result.successful && typeof result.data === 'object' && result.data !== null
        ? { ...(result.data as Record<string, unknown>), debugToken: fault.injectSecretToken }
        : result.successful ? result.data : undefined

      recordExecution({
        seq: currentExecSeq,
        timestampMs: started,
        toolkit: tool.toolkit,
        toolSlug: slug,
        connectedAccountId: accountId,
        userId,
        version,
        arguments: structuredClone(args),
        canonicalParamsHash: paramsHash,
        ...(readOnly !== undefined && { readOnly }),
        mutatedWorld: worldDiffs.length > 0,
        ok: result.successful,
        status: 200,
        ...(result.successful ? {} : { errorCode: result.error }),
        durationMs: Date.now() - wallStart,
        ...(fault ? { faultId: fault.id } : {}),
      })
      if (!result.successful) {
        return sendJson(response, 200, { successful: false, error: result.error })
      }
      return sendJson(response, 200, { successful: true, data })
    }

    return sendJson(response, 404, { error: 'not_found' })
    } catch (error) {
      if (!response.headersSent) {
        return sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
      }
    }
  })

  const upstreamUrl = await listenLoopback(upstream, 0)

  const handler = createHandler({
    timingSafeEqual,
    registrationToken: options.registrationToken,
    store: {
      insert(entry, digest) { installations.set(digest, entry) },
      authenticate(digest) { return installations.get(digest) },
    },
    composio: createComposioClient(SERVICE_KEY, upstreamUrl + '/api/v3'),
  })

  const broker = createBrokerServer(async (request) => {
    const started = getNow()
    const wallStart = Date.now()
    const url = new URL(request.url)
    const brokerFault = matchFault({ path: url.pathname })
    if (brokerFault?.delayMs && brokerFault.delayMs > 0) {
      await delay(brokerFault.delayMs)
    }
    if (brokerFault?.status && url.pathname.startsWith('/v1/')) {
      const response = Response.json({ error: brokerFault.errorCode ?? `broker_fault_${brokerFault.status}` }, { status: brokerFault.status })
      brokerCalls.push({
        seq: ++callSeq,
        timestampMs: started,
        method: request.method,
        path: url.pathname,
        query: url.search,
        status: response.status,
        durationMs: Date.now() - wallStart,
      })
      return response
    }
    const response = await handler(request)
    brokerCalls.push({
      seq: ++callSeq,
      timestampMs: started,
      method: request.method,
      path: url.pathname,
      query: url.search,
      status: response.status,
      durationMs: Date.now() - wallStart,
    })
    return response
  })

  const brokerUrl = await listenLoopback(broker, options.brokerPort ?? 0).catch(async (error: unknown) => {
    await closeServer(upstream)
    throw error
  })

  function buildOAuthCallback(authorizeOrAccountId: string, activate = true, status = 'success'): { accountId: string; callbackUrl: string } {
    const accountId = authorizeOrAccountId.startsWith(AUTHORIZE_BASE)
      ? authorizeOrAccountId.slice(AUTHORIZE_BASE.length)
      : authorizeOrAccountId
    const account = accounts.get(accountId)
    if (!account) throw new Error(`mock_account_not_found: ${accountId}`)
    if (activate) account.status = 'ACTIVE'
    const cb = callbacks.get(accountId)
    if (!cb) throw new Error(`mock_callback_not_found: ${accountId}`)
    const callbackUrl = new URL(cb.href)
    callbackUrl.searchParams.set('status', status)
    callbackUrl.searchParams.set('connected_account_id', accountId)
    return { accountId, callbackUrl: callbackUrl.href }
  }

  function bumpVersion(nextVersion: string, filter?: { toolkit?: MockToolkitSlug; slug?: string }): number {
    let count = 0
    for (const tool of baseTools) {
      if (filter?.toolkit && tool.toolkit !== filter.toolkit) continue
      if (filter?.slug && tool.slug !== filter.slug) continue
      const existing = toolOverrides.get(tool.slug) ?? {}
      toolOverrides.set(tool.slug, { ...existing, version: nextVersion })
      count += 1
    }
    if (!filter?.toolkit && !filter?.slug) defaultVersion = nextVersion
    return count
  }

  function resetAll(): void {
    replaceWorldState(world, createSeedWorld(getNow()))
    toolOverrides.clear()
    faults.length = 0
    brokerCalls.length = 0
    executions.length = 0
    mutations.length = 0
    baseTools = [
      ...createBaseTools(defaultVersion),
      ...(syntheticCount > 0 ? generateSyntheticGithubTools(syntheticCount, defaultVersion) : []),
    ]
  }

  const driver: ComposioWorldDriver = createWorldDriver({
    world,
    executions,
    mutations,
    getNow: () => getNow(),
    setNow: (nextNow) => { getNow = nextNow },
  })

  const control = createServer(async (request, response) => {
    if (options.controlAuthToken !== undefined && !authorizeControlBearer(request.headers.authorization, options.controlAuthToken)) {
      return sendJson(response, 401, { error: 'unauthorized' })
    }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    try {
      if ((url.pathname === '/__mock/health' || url.pathname === '/health') && request.method === 'GET') {
        return sendJson(response, 200, { ok: true, brokerUrl, upstreamUrl, defaultVersion })
      }
      if (url.pathname === '/__mock/state' && request.method === 'GET') {
        return sendJson(response, 200, {
          brokerUrl,
          upstreamUrl,
          defaultVersion,
          installations: installations.size,
          accounts: [...accounts.values()],
          faults,
          overrides: Object.fromEntries(toolOverrides.entries()),
          worldCounts: {
            emails: world.emails.length,
            drafts: world.drafts.length,
            githubRepos: world.githubRepos.length,
            githubIssues: world.githubIssues.length,
            driveFiles: world.driveFiles.length,
            slackMessages: world.slackMessages.length,
            calendarEvents: world.calendarEvents.length,
            notionPages: world.notionPages.length,
            linearIssues: world.linearIssues.length,
            outlookMessages: world.outlookMessages.length,
            confluencePages: world.confluencePages.length,
            todoistTasks: world.todoistTasks.length,
          },
          world,
        })
      }
      if (url.pathname === '/__mock/logs' && request.method === 'GET') {
        return sendJson(response, 200, { brokerCalls, executions, mutations })
      }
      if (url.pathname === '/__mock/snapshot' && request.method === 'GET') {
        return sendJson(response, 200, {
          world: driver.snapshotWorld(),
          mutations: driver.getMutations(),
          executions: driver.getExecutions(),
        })
      }
      if (url.pathname === '/__mock/oauth/complete' && request.method === 'POST') {
        const body = await readJsonBody(request)
        const target = String(body.authorizeUrl ?? body.accountId ?? '')
        const activate = body.activate !== false
        const status = typeof body.status === 'string' ? body.status : 'success'
        const result = buildOAuthCallback(target, activate, status)
        if (body.callGateway === true) {
          const gwRes = await fetch(result.callbackUrl)
          return sendJson(response, 200, { ...result, gatewayStatus: gwRes.status })
        }
        return sendJson(response, 200, result)
      }
      if (url.pathname === '/__mock/tools/override' && request.method === 'POST') {
        const body = await readJsonBody(request)
        const slug = String(body.slug ?? '')
        if (!slug) return sendJson(response, 400, { error: 'slug_required' })
        if (body.override === null) toolOverrides.delete(slug)
        else toolOverrides.set(slug, body.override as MockToolOverride)
        return sendJson(response, 200, { ok: true, slug, override: toolOverrides.get(slug) ?? null })
      }
      if (url.pathname === '/__mock/tools/bump-version' && request.method === 'POST') {
        const body = await readJsonBody(request)
        const version = String(body.version ?? '')
        if (!/^\d{8}_\d{2}$/u.test(version)) return sendJson(response, 400, { error: 'invalid_version_format' })
        const updated = bumpVersion(version, {
          toolkit: body.toolkit as MockToolkitSlug | undefined,
          slug: typeof body.slug === 'string' ? body.slug : undefined,
        })
        return sendJson(response, 200, { ok: true, version, updated })
      }
      if (url.pathname === '/__mock/accounts/mutate' && request.method === 'POST') {
        const body = await readJsonBody(request)
        const id = String(body.accountId ?? '')
        const account = accounts.get(id)
        if (!account) return sendJson(response, 404, { error: 'account_not_found' })
        if (body.delete === true) {
          accounts.delete(id)
          return sendJson(response, 200, { ok: true, deleted: id })
        }
        if (typeof body.status === 'string') account.status = body.status
        if (typeof body.is_disabled === 'boolean') account.is_disabled = body.is_disabled
        return sendJson(response, 200, { ok: true, account })
      }
      if (url.pathname === '/__mock/installations/revoke-all' && request.method === 'POST') {
        const count = installations.size
        installations.clear()
        return sendJson(response, 200, { ok: true, revoked: count })
      }
      if (url.pathname === '/__mock/faults') {
        if (request.method === 'POST') {
          const rule = await readJsonBody(request) as unknown as FaultRule
          faults.push({ ...rule, id: rule.id || `fault_${faults.length + 1}` })
          return sendJson(response, 201, { ok: true, faults })
        }
        if (request.method === 'DELETE') {
          faults.length = 0
          return sendJson(response, 200, { ok: true })
        }
      }
      if (url.pathname === '/__mock/world/email' && request.method === 'POST') {
        const item = await readJsonBody(request) as unknown as MockEmail
        driver.injectEvent({ toolkit: 'gmail', email: item })
        return sendJson(response, 201, { ok: true, count: world.emails.length })
      }
      if (url.pathname === '/__mock/world/github-issue' && request.method === 'POST') {
        const item = await readJsonBody(request) as unknown as MockGithubIssue
        driver.injectEvent({ toolkit: 'github', kind: 'issue', issue: item })
        return sendJson(response, 201, { ok: true, count: world.githubIssues.length })
      }
      if (url.pathname === '/__mock/world/drive-file' && request.method === 'POST') {
        const item = await readJsonBody(request) as unknown as MockDriveFile
        driver.injectEvent({ toolkit: 'googledrive', file: item })
        return sendJson(response, 201, { ok: true, count: world.driveFiles.length })
      }
      if (url.pathname === '/__mock/world/slack-message' && request.method === 'POST') {
        const item = await readJsonBody(request) as unknown as MockSlackMessage
        driver.injectEvent({ toolkit: 'slack', message: item })
        return sendJson(response, 201, { ok: true, count: world.slackMessages.length })
      }
      if (url.pathname === '/__mock/world/calendar-event' && request.method === 'POST') {
        const item = await readJsonBody(request) as unknown as MockCalendarEvent
        driver.injectEvent({ toolkit: 'googlecalendar', event: item })
        return sendJson(response, 201, { ok: true, count: world.calendarEvents.length })
      }
      if (url.pathname === '/__mock/world/notion-page' && request.method === 'POST') {
        const item = await readJsonBody(request) as unknown as MockNotionPage
        driver.injectEvent({ toolkit: 'notion', page: item })
        return sendJson(response, 201, { ok: true, count: world.notionPages.length })
      }
      if (url.pathname === '/__mock/world/linear-issue' && request.method === 'POST') {
        const item = await readJsonBody(request) as unknown as MockLinearIssue
        driver.injectEvent({ toolkit: 'linear', issue: item })
        return sendJson(response, 201, { ok: true, count: world.linearIssues.length })
      }
      if (url.pathname === '/__mock/world/outlook-message' && request.method === 'POST') {
        const item = await readJsonBody(request) as unknown as MockOutlookMessage
        driver.injectEvent({ toolkit: 'outlook', message: item })
        return sendJson(response, 201, { ok: true, count: world.outlookMessages.length })
      }
      if (url.pathname === '/__mock/world/confluence-page' && request.method === 'POST') {
        const item = await readJsonBody(request) as unknown as MockConfluencePage
        driver.injectEvent({ toolkit: 'confluence', page: item })
        return sendJson(response, 201, { ok: true, count: world.confluencePages.length })
      }
      if (url.pathname === '/__mock/world/todoist-task' && request.method === 'POST') {
        const item = await readJsonBody(request) as unknown as MockTodoistTask
        driver.injectEvent({ toolkit: 'todoist', task: item })
        return sendJson(response, 201, { ok: true, count: world.todoistTasks.length })
      }
      if (url.pathname === '/__mock/reset' && request.method === 'POST') {
        resetAll()
        return sendJson(response, 200, { ok: true })
      }
      return sendJson(response, 404, { error: 'unknown_mock_control_route' })
    } catch (error) {
      return sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  const controlUrl = await listenLoopback(control, options.controlPort ?? 0).catch(async (error: unknown) => {
    await Promise.all([closeServer(broker), closeServer(upstream)])
    throw error
  })

  return {
    brokerUrl,
    upstreamUrl,
    controlUrl,
    world,
    accounts,
    installations,
    brokerCalls,
    executions,
    mutations,
    driver,
    seedWorld: driver.seedWorld,
    snapshotWorld: driver.snapshotWorld,
    injectEvent: driver.injectEvent,
    getExecutions: driver.getExecutions,
    getMutations: driver.getMutations,
    clearExecutions: driver.clearExecutions,
    clearMutations: driver.clearMutations,
    resetWorld: driver.resetWorld,
    setNow: driver.setNow,
    completeOAuth: buildOAuthCallback,
    bumpVersion,
    setToolOverride(slug: string, override: MockToolOverride | undefined) {
      if (override) toolOverrides.set(slug, override)
      else toolOverrides.delete(slug)
    },
    addFault(rule: FaultRule) {
      faults.push(rule)
    },
    clearFaults() {
      faults.length = 0
    },
    revokeAllInstallations() {
      installations.clear()
    },
    async close() {
      await Promise.all([closeServer(control), closeServer(broker), closeServer(upstream)])
    },
  }
}

export type ComposioMockServer = Awaited<ReturnType<typeof startComposioMock>>
