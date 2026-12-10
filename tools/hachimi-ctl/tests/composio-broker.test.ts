import { readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { appOauthStartSchema, composioAccountSchema, composioAppsSchema, composioCatalogSchema } from '@hachimi/protocol'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { getAppSetting } from '../../../apps/server/src/db/apps.ts'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { appsGateway } from './support/apps-gateway.ts'
import { appsUpstream, redirectUri, sampleKey } from './support/apps-upstream.ts'
import { composioBrokerFixture, managedRead, managedReadResult, managedWrite } from './support/composio-broker.ts'
import { workbenchFixture } from './support/workbench.ts'

let gateway: Awaited<ReturnType<typeof workbenchFixture>>
let broker: Awaited<ReturnType<typeof composioBrokerFixture>>
let custom: Awaited<ReturnType<typeof appsUpstream>>

beforeEach(async () => {
  gateway = await workbenchFixture()
  broker = await composioBrokerFixture()
  custom = await appsUpstream()
})

afterEach(async () => {
  await gateway.close()
  await Promise.all([broker.close(), custom.close()])
})

const endpoint = 'apps/composio'
const registrations = () => broker.calls.filter(({ path }) => path === '/v1/installations')
const executions = () => broker.calls.filter(({ path }) => path === '/v1/tools/execute')

async function json(path: string, method = 'GET', body?: object, status = 200) {
  const reply = await gateway.api(path, method, body)
  expect(reply.status).toBe(status)
  return reply.json()
}

const catalog = async (q = '') => composioCatalogSchema.parse(await json(endpoint + '/toolkits?' + new URLSearchParams({ q }))).toolkits
const list = async () => composioAppsSchema.parse(await json(endpoint))
const complete = (callback: URL, status = 200) => json('apps/oauth/complete', 'POST', { callbackUrl: callback.href }, status)

async function startLink() {
  const { id } = composioAccountSchema.parse(await json(endpoint + '/accounts', 'POST', { toolkit: 'github', label: 'Managed GitHub' }, 201))
  const path = endpoint + '/accounts/' + id
  return { id, path, ...appOauthStartSchema.parse(await json(path + '/connect', 'POST')) }
}

async function configure() {
  const options = await appsGateway(gateway.isolation.root, custom.url)
  return { ...options, composioBrokerUrl: broker.url }
}

it('serves cached catalogs and requires an explicit refresh to synchronously detect a disabled account', async () => {
  await gateway.start({ steps: [] }, await configure())
  await catalog('github')
  await catalog('github')
  expect(broker.calls.filter(({ path }) => path === '/v1/toolkits')).toHaveLength(1)
  await json(endpoint + '/toolkits?q=github&refresh=1')
  expect(broker.calls.filter(({ path }) => path === '/v1/toolkits')).toHaveLength(2)
  const account = await startLink()
  await complete(broker.callback(account.authorizeUrl))
  await json(endpoint + '?refresh=1')
  broker.accounts.get('ca_managed_1')!.is_disabled = true
  expect((await list()).accounts[0]?.status).toBe('ready')
  expect(composioAppsSchema.parse(await json(endpoint + '?refresh=1')).accounts[0]?.status).toBe('reconnect_required')
})

it('searches and links without a project key, then uses the same vault installation to execute after restart', async () => {
  const options = await configure()
  const args = { repository: 'fixture' }
  const call = (expect: string) => ({ type: 'mcp_call', name: managedRead, arguments: args, expect, capture: true })
  await gateway.start({ steps: [], variants: [
    { channel: 'worker', startsWith: 'managed-read', steps: [call(managedReadResult)] },
    { channel: 'worker', startsWith: 'stale-version', steps: [call(managedReadResult)] },
    { channel: 'worker', startsWith: 'broken-schema', steps: [call('HTTP 409: tool_version_changed')] },
    { channel: 'worker', startsWith: 'disconnected', steps: [call('mcp_tool_unavailable')] },
  ] }, options)
  expect(await list()).toMatchObject({ managedBroker: true, accounts: [] })
  expect((await gateway.api(endpoint + '/toolkits?q=' + 'x'.repeat(201))).status).toBe(400)
  expect(broker.calls).toEqual([])

  const [all, search] = await Promise.all([catalog(), catalog('Asana')])
  expect(all.find(({ slug }) => slug === 'github')).toMatchObject({ name: 'GitHub', managedAuth: true })
  expect(search).toEqual([{ slug: 'asana', name: 'Asana', description: 'Live fixture Asana', managedAuth: true }])
  expect(registrations()).toHaveLength(1)
  const token = broker.calls.find(({ path }) => path === '/v1/toolkits')!.authorization!.slice('Bearer '.length)
  expect(token).toMatch(/^[a-f0-9]{64}$/u)
  const account = await startLink()
  const callback = broker.callback(account.authorizeUrl)
  expect(callback.origin).toBe(new URL(redirectUri).origin)
  const wrong = new URL(callback)
  wrong.searchParams.set('connected_account_id', 'ca_other')
  expect(await complete(wrong, 400)).toMatchObject({ error: 'apps_oauth_callback_invalid' })
  expect(await complete(callback)).toEqual({ kind: 'composio', targetId: account.id })
  await complete(callback, 400)
  expect((await list()).accounts).toMatchObject([{ id: account.id, status: 'ready', connectedAccountId: 'ca_managed_1',
    tools: [{ name: managedRead, access: 'read', granted: true }, { name: managedWrite, access: 'write', granted: false }],
  }])

  await gateway.stop()
  const db = openDatabase(gateway.isolation.database)
  try {
    const setting = getAppSetting(db, 'composio_installation_v1')
    expect(setting).toMatchObject({ issuer: broker.url, installationId: expect.any(String), credential: { kind: 'app_credential' } })
    expect(JSON.stringify(setting)).not.toContain(token)
    expect(getAppSetting(db, 'composio_key_v1')).toBeUndefined()
  } finally { db.close() }
  for (const file of [gateway.isolation.database, join(gateway.isolation.root, 'vault.enc')]) {
    expect((await readFile(file)).includes(token)).toBe(false)
  }
  await gateway.start(undefined, options)
  expect((await list()).accounts[0]?.tools[0]).toMatchObject({ name: managedRead, granted: true })
  await catalog()
  expect(registrations()).toHaveLength(1)
  expect(broker.calls.every(({ path, authorization, projectKey }) =>
    !projectKey && (path === '/v1/installations' ? authorization === null : authorization === 'Bearer ' + token))).toBe(true)

  const read = await gateway.send('managed-read', 'managed-read')
  await expect.poll(async () => (await gateway.workerFor(read.turn.id)).executionStatus, { timeout: 10_000 }).toBe('completed')
  expect(executions()).toHaveLength(1)
  expect(broker.executions).toEqual([expect.objectContaining({
    slug: managedRead, connected_account_id: 'ca_managed_1', arguments: args, version: '20251103_00',
  })])
  expect((await gateway.bootstrap()).pendingPermissions).toEqual([])
  broker.setVersion('20251104_00')
  const stale = await gateway.send('stale-version', 'stale-version')
  await expect.poll(async () => (await gateway.workerFor(stale.turn.id)).executionStatus, { timeout: 10_000 }).toBe('completed')
  expect(executions()).toHaveLength(3)
  expect(broker.executions).toHaveLength(2)
  expect(broker.executions[1]).toMatchObject({ slug: managedRead, version: '20251104_00' })
  const toolSyncs = () => broker.calls.filter(({ path }) => /^\/v1\/accounts\/[^/]+\/tools$/u.test(path))
  expect(toolSyncs()).toHaveLength(2)

  broker.setVersion('20251105_00')
  broker.setToolOverride(managedRead, { input_parameters: { repository: { type: 'number', required: true } } })
  const broken = await gateway.send('broken-schema', 'broken-schema')
  await expect.poll(async () => (await gateway.workerFor(broken.turn.id)).executionStatus, { timeout: 10_000 }).toBe('completed')
  expect(executions()).toHaveLength(4)
  expect(broker.executions).toHaveLength(2)
  expect(toolSyncs()).toHaveLength(3)
  expect((await list()).accounts[0]?.tools.find(({ name }) => name === managedRead)).toMatchObject({
    granted: true, schemaChanged: true,
  })

  broker.setDisconnectStatus(503)
  expect(await json(account.path + '/disconnect', 'POST', undefined, 502)).toEqual({ error: 'apps_composio_broker_failed' })
  expect((await list()).accounts[0]?.status).toBe('ready')
  broker.setDisconnectStatus(0)
  expect(await json(account.path + '/disconnect', 'POST')).toMatchObject({ status: 'reconnect_required', tools: [] })
  expect(broker.accounts.size).toBe(0)
  expect(broker.calls.filter(({ method, path }) => method === 'DELETE' && path === '/v1/accounts/ca_managed_1')).toHaveLength(2)
  const disconnected = await gateway.send('disconnected', 'disconnected')
  await expect.poll(async () => (await gateway.workerFor(disconnected.turn.id)).executionStatus, { timeout: 10_000 }).toBe('completed')
  expect(executions()).toHaveLength(4)
  expect(custom.requests).toEqual([])
}, 20_000)

it('rejects inactive callbacks and recovers independently from broker and local vault wipes', async () => {
  const options = await configure()
  await gateway.start({ steps: [] }, options)
  const first = await startLink()
  const callback = broker.callback(first.authorizeUrl, false)
  expect(await complete(callback, 400)).toMatchObject({ error: 'apps_oauth_callback_invalid' })
  broker.callback(first.authorizeUrl)
  await complete(callback, 400)

  broker.omitAccountIds()
  const ambiguous = appOauthStartSchema.parse(await json(first.path + '/connect', 'POST'))
  const wrong = broker.callback(ambiguous.authorizeUrl)
  wrong.searchParams.set('connected_account_id', 'ca_managed_1')
  expect(await complete(wrong, 400)).toMatchObject({ error: 'apps_oauth_callback_invalid' })

  const started = appOauthStartSchema.parse(await json(first.path + '/connect', 'POST'))
  await complete(broker.callback(started.authorizeUrl))
  const remote = broker.accounts.get('ca_managed_3')!
  remote.is_disabled = true
  expect(composioAppsSchema.parse(await json(endpoint + '?refresh=1')).accounts[0]).toMatchObject({ status: 'reconnect_required', tools: [] })

  broker.installations.clear()
  expect(await catalog('github')).toMatchObject([{ slug: 'github' }])
  expect(registrations()).toHaveLength(2)
  const managed = await startLink()
  await complete(broker.callback(managed.authorizeUrl))
  await gateway.stop()
  await unlink(join(gateway.isolation.root, 'vault.enc'))
  await gateway.start(undefined, options)
  expect(await catalog('gmail')).toMatchObject([{ slug: 'gmail' }])
  expect(registrations()).toHaveLength(3)
  expect((await list()).accounts.find(({ id }) => id === managed.id)).toMatchObject({ status: 'reconnect_required', tools: [] })
}, 20_000)

it('prefers a saved custom key for new connections and retains previously linked managed accounts', async () => {
  await gateway.start({ steps: [] }, await configure())
  const managed = await startLink()
  await complete(broker.callback(managed.authorizeUrl))
  const connectCalls = () => broker.calls.filter(({ path }) => path === '/v1/accounts/connect')
  expect((await gateway.api(endpoint + '/key', 'POST', { key: sampleKey })).status).toBe(204)
  expect(await list()).toMatchObject({ managedBroker: false, keyLast4Hint: '89AB', accounts: [{ id: managed.id, status: 'ready' }] })
  expect(await catalog()).toEqual([])
  const own = await startLink()
  expect(new URL(own.authorizeUrl).origin).toBe(custom.url)
  await complete(custom.composioCallback())
  expect(custom.requests.every(({ key }) => key === sampleKey)).toBe(true)
  expect(connectCalls()).toHaveLength(1)
  expect((await gateway.api(endpoint + '/key', 'DELETE')).status).toBe(204)
  expect(await list()).toMatchObject({ managedBroker: true, accounts: [
    { id: managed.id, status: 'ready' }, { id: own.id, status: 'reconnect_required' },
  ] })
  expect(await catalog('github')).toHaveLength(1)
  expect(registrations()).toHaveLength(1)
}, 20_000)
