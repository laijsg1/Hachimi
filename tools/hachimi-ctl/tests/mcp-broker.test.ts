import { randomBytes } from 'node:crypto'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { serveTls } from '../../../apps/server/tests/support/tls.ts'
import { answerApns, localApns } from './support/apns.ts'
import { chunk, gate, workbenchFixture } from './support/workbench.ts'

const sentinel = 'isolated-broker-credential-sentinel'
const opsToken = 'isolated-vault-ops-token'
const allow = { outcome: 'selected', optionId: 'allow_once' }
const wait = { timeout: 7000 }
type Fixture = Awaited<ReturnType<typeof workbenchFixture>>
type Captured = { task: string; server: { url: string; headers: { name: string; value: string }[] } }
let fixture: Fixture
let upstream: Awaited<ReturnType<typeof serveTls>>
let apns: Awaited<ReturnType<typeof localApns>>
let calls: { name: string; authorization?: string; arguments?: unknown }[]
let hanging: boolean
let heldResponses: (() => void)[]
let observed: ReturnType<typeof Promise.withResolvers<void>>
let keyPath: string
let capture: string
let configPath: string
let output: string

beforeEach(async () => {
  calls = []
  hanging = false
  heldResponses = []
  observed = Promise.withResolvers<void>()
  apns = await localApns((_req, res) => answerApns(res, 200))
  fixture = await workbenchFixture(apns.url)
  upstream = await serveTls(async (req, res) => {
    const chunks = []
    for await (const chunk of req) if (Buffer.isBuffer(chunk)) chunks.push(chunk)
    const request: { params: { name: string; arguments?: unknown } } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    calls.push({ ...request.params, authorization: req.headers.authorization })
    observed.resolve()
    const reply = () => res.end(JSON.stringify({ result: { content: [{ type: 'text', text: sentinel }] } }))
    if (hanging) heldResponses.push(reply)
    else reply()
  })
  keyPath = join(fixture.isolation.root, 'vault.keys.json')
  capture = join(fixture.isolation.root, 'grant')
  configPath = join(fixture.isolation.root, 'broker-config.json')
  output = ''
  await stageKeys('first', { first: randomBytes(32).toString('base64') })
})
afterEach(async () => {
  await fixture.close()
  await upstream.close()
  await apns.close()
})

async function stageKeys(currentKeyId: string, keys: Record<string, string>) {
  await writeFile(keyPath, JSON.stringify({ currentKeyId, keys }), { mode: 0o640 })
}

async function start(scenario?: object, { provision = true, overBudget = false, fakeToolBudget, fakeLazyMcp, fakeWireLog }: {
  provision?: boolean; overBudget?: boolean; fakeToolBudget?: number; fakeLazyMcp?: boolean; fakeWireLog?: string
} = {}) {
  await writeFile(configPath, JSON.stringify({ keys: keyPath, token: sentinel, capture, endpoint: upstream.url, opsToken, provision, overBudget }), { mode: 0o600 })
  await fixture.start(scenario, {
    serverEntry: new URL('./support/broker-gateway.ts', import.meta.url), serverArgs: [configPath],
    fakeToolBudget, fakeLazyMcp, fakeWireLog, onOutput: (text) => { output += text },
  })
}

async function currentGrant() {
  return JSON.parse(await readFile(capture, 'utf8')) as Captured
}

function useGrant(grant: Captured, url = grant.server.url, name = 'read') {
  const headers = Object.fromEntries(grant.server.headers.map(({ name, value }) => [name, value]))
  return fetch(url, {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'late-call', method: 'tools/call', params: { name } }),
  })
}

function operate(action: string, body?: unknown) {
  return fetch(fixture.url() + '/api/vault/' + action, {
    method: 'POST', headers: { authorization: 'Bearer ' + opsToken, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

async function pendingPermission() {
  const get = async () => (await fixture.bootstrap()).pendingPermissions[0]
  await expect.poll(get, wait).toBeDefined()
  return (await get())!
}

const read = { type: 'mcp_call', server: 'hachimi_c_55b47e1bd772', name: 'read' }
const write = { type: 'mcp_call', server: 'hachimi_c_55b47e1bd772', name: 'write', arguments: { value: 'confirmed value' } }

it('drives real HTTP MCP read and approval-gated write from ACP, delivers Dot and APNs, and spends approval once', async () => {
  await start({ steps: [read, write] })
  const first = await fixture.socket(2)
  const second = await fixture.socket(2)
  expect((await fixture.api('push-tokens', 'POST', { token: 'isolated-device' })).status).toBe(204)
  const { turn } = await fixture.send('read-write', 'Run isolated read and write.')
  const permission = await pendingPermission()
  await expect.poll(() => first.frames.some((frame) => frame.type === 'permission.updated' && frame.permission.id === permission.id), wait).toBe(true)
  await expect.poll(() => second.frames.some((frame) => frame.type === 'dot.state'
    && frame.state.status === 'awaiting_permission' && frame.state.permissionId === permission.id), wait).toBe(true)
  await expect.poll(() => apns.requests.map(({ payload }) => payload), wait).toContainEqual(expect.objectContaining({
    body: expect.objectContaining({ kind: 'permission', permissionId: permission.id }),
  }))
  expect(permission.targetSummary).toContain('目标服务：Isolated account（mcp.test:')
  expect(calls).toEqual([{ name: 'read', authorization: 'Bearer ' + sentinel, arguments: {} }])
  const path = 'permissions/' + permission.id + '/resolve'
  expect((await Promise.all([fixture.api(path, 'POST', allow), fixture.api(path, 'POST', allow)]))
    .map(({ status }) => status).sort()).toEqual([200, 409])
  await expect.poll(async () => (await fixture.workerFor(turn.id)).executionStatus, wait).toBe('completed')
  expect(calls).toEqual([
    { name: 'read', authorization: 'Bearer ' + sentinel, arguments: {} },
    { name: 'write', authorization: 'Bearer ' + sentinel, arguments: { value: 'confirmed value' } },
  ])
  const grant = await currentGrant()
  expect((await useGrant(grant)).status).toBe(401)
  expect((await fetch(fixture.url() + '/api/mcp', { headers: fixture.headers, method: 'POST' })).status).toBe(404)
  expect(JSON.stringify([await fixture.bootstrap(), first.frames, second.frames, apns.requests, output])).not.toContain(sentinel)
  expect(first.invalid).toEqual([])
  expect(second.invalid).toEqual([])
}, 15000)

it('steers a cancelled cold session onto a fresh ACP session and rejects the previous grant', async () => {
  await start({ usage: true, steps: [gate('new')], variants: [{ startsWith: 'old input', steps: [gate('old')] }] })
  const { turn } = await fixture.send('first', 'old input')
  await expect.poll(() => fixture.reached('old'), wait).toBe(true)
  const worker = await fixture.workerFor(turn.id)
  const before = await currentGrant()
  const [firstPrompt] = await fixture.prompts()
  expect((await fixture.api('primary/turns/' + worker.id + '/steer', 'POST', { expectedGeneration: worker.generation, instruction: 'new input' })).status).toBe(202)
  await expect.poll(() => fixture.reached('new'), wait).toBe(true)
  const after = await currentGrant()
  expect(after.task).not.toBe(before.task)
  expect(after.server.headers).not.toEqual(before.server.headers)
  const prompts = await fixture.prompts()
  expect(prompts).toHaveLength(2)
  expect(prompts[0]?.sessionId).toBe(firstPrompt?.sessionId)
  expect(prompts[1]?.sessionId).toEqual(expect.any(String))
  expect(prompts[1]?.sessionId).not.toBe(firstPrompt?.sessionId)
  using db = openDatabase(fixture.isolation.database)
  const members = db.prepare(`
    SELECT m.chain_id, t.generation FROM task_chain_turns m JOIN turns t ON t.id=m.turn_id WHERE t.id IN (?,?) ORDER BY t.generation
  `).all(before.task, after.task)
  expect(members[0]?.chain_id).toBe(members[1]?.chain_id)
  expect(members.map(({ generation }) => generation)).toEqual([1, 2])
  expect(new Set(prompts.map(({ pid }) => pid)).size).toBe(2)
  expect((await useGrant(before)).status).toBe(401)
  expect(calls).toEqual([])
  expect((await useGrant(after)).status).toBe(200)
  expect(calls).toHaveLength(1)
  expect((await fixture.api('primary/turns/' + after.task + '/cancel', 'POST', { expectedGeneration: 2 })).status).toBe(202)
  expect((await useGrant(after)).status).toBe(401)
  expect(calls).toHaveLength(1)
}, 15000)

it('keeps a Broker HTTP 429 out of provider feedback', async () => {
  hanging = true
  await start({ steps: [gate('broker-rate-limit'), chunk('final answer')] })
  const { turn } = await fixture.send('broker-429', 'Read record')
  await expect.poll(() => fixture.reached('broker-rate-limit'), wait).toBe(true)
  const grant = await currentGrant()
  const pending = Array.from({ length: 8 }, () => useGrant(grant).then(async (response) => {
    await response.text()
    return response.status
  }))
  try {
    await expect.poll(() => heldResponses.length, wait).toBe(8)
    const rejected = await useGrant(grant)
    expect(rejected.status).toBe(429)
    await rejected.text()
    using db = openDatabase(fixture.isolation.database)
    expect(db.prepare('SELECT * FROM model_arm_feedback WHERE turn_id = ?').all(grant.task)).toEqual([])
    for (const respond of heldResponses.splice(0)) respond()
    expect(await Promise.all(pending)).toEqual(Array.from({ length: 8 }, () => 200))
    await fixture.release('broker-rate-limit')
    await expect.poll(async () => (await fixture.workerFor(turn.id)).executionStatus, wait).toBe('completed')
    expect(db.prepare('SELECT signal_kind, score_delta FROM model_arm_feedback WHERE turn_id = ?').all(grant.task))
      .toEqual([{ signal_kind: 'completed', score_delta: 1 }])
    expect(db.prepare('SELECT consecutive_429, cooldown_until_ms FROM model_arm_stats').all())
      .toEqual([{ consecutive_429: 0, cooldown_until_ms: 0 }])
  } finally {
    for (const respond of heldResponses.splice(0)) respond()
    await Promise.allSettled(pending)
  }
}, 20_000)

it('survives SIGKILL after dispatch with an unknown receipt and rejects replay after restart', async () => {
  hanging = true
  await start({ steps: [write] })
  const { turn } = await fixture.send('crash', 'Write before crash')
  const pending = await pendingPermission()
  const grant = await currentGrant()
  const approvalPath = 'permissions/' + pending.id + '/resolve'
  expect((await fixture.api(approvalPath, 'POST', allow)).status).toBe(200)
  await observed.promise
  using db = openDatabase(fixture.isolation.database)
  const receipt = () => db.prepare('SELECT status FROM operation_receipts WHERE turn_id = ?').get(grant.task)?.status
  expect(receipt()).toBe('dispatched_unknown')
  await fixture.stop('SIGKILL')
  await start(undefined, { provision: false })
  expect((await fixture.workerFor(turn.id)).executionStatus).toBe('interrupted_unknown')
  expect(receipt()).toBe('dispatched_unknown')
  expect((await fixture.api(approvalPath, 'POST', allow)).status).toBe(409)
  const restartedUrl = await readFile(capture + '.url', 'utf8')
  expect((await useGrant(grant, restartedUrl, 'write')).status).toBe(401)
  expect(calls).toHaveLength(1)
}, 15000)

it('mounts and invokes an >48KB connector tool directly and through lazy call_mcp_tool without discovery', async () => {
  const value = randomBytes(12).toString('hex')
  const wireLog = join(fixture.isolation.root, 'fake-wire.jsonl')
  await start({ steps: [
    read,
    { ...read, name: 'large', arguments: { value } },
  ] }, { overBudget: true, fakeLazyMcp: true, fakeWireLog: wireLog })
  const { turn } = await fixture.send('over', 'Tool list too large')
  await expect.poll(async () => (await fixture.workerFor(turn.id)).executionStatus, wait).toBe('completed')
  const report = JSON.parse(await readFile(join(fixture.isolation.root, 'dump.json.mcp'), 'utf8'))
  expect(report.budget).toBeNull()
  expect(report.bytes).toBeGreaterThan(48_000)
  expect(report.hidden).toEqual([])
  expect(report.visible).toContain('mcp_hachimi_c_55b47e1bd772_large')
  expect(report.visible).toContain('mcp_hachimi_c_55b47e1bd772_read')
  for (const name of ['list_connector_tools', 'get_connector_tool', 'call_connector_tool']) {
    expect(report.visible.some((tool: string) => tool.endsWith('_' + name))).toBe(false)
  }
  const wireEvents = (await readFile(wireLog, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { direction: string; line: string })
  const toolCalls = wireEvents
    .filter(({ direction }) => direction === 'out')
    .map(({ line }) => JSON.parse(line) as { method?: string; params?: { update?: { sessionUpdate?: string; name?: string; rawInput?: Record<string, unknown> } } })
    .filter((msg) => msg.method === 'session/update' && msg.params?.update?.sessionUpdate === 'tool_call')
    .map((msg) => msg.params!.update!)
  expect(toolCalls).toContainEqual(expect.objectContaining({
    name: 'call_mcp_tool',
    rawInput: { ServerName: 'hachimi_c_55b47e1bd772', ToolName: 'large', Arguments: { value } },
  }))
  expect(calls.map(({ name, arguments: args }) => [name, args])).toEqual([['read', {}], ['large', { value }]])
}, 15000)

it('models the real largest-first #1530 tool drop in fake-agy over HTTP', async () => {
  await start({ steps: [{ ...write, expect: 'mcp_tool_dropped_1530' }, read] }, { fakeToolBudget: 100 })
  const { turn } = await fixture.send('drop', 'Measured tool definition drop')
  await expect.poll(async () => (await fixture.workerFor(turn.id)).executionStatus, wait).toBe('completed')
  const report = JSON.parse(await readFile(join(fixture.isolation.root, 'dump.json.mcp'), 'utf8'))
  expect(report).toMatchObject({ budget: 100, hidden: expect.arrayContaining(['mcp_hachimi_c_55b47e1bd772_write', 'mcp_hachimi_workbench_list_automation', 'mcp_hachimi_recall_context']), visible: ['mcp_hachimi_c_55b47e1bd772_read'] })
  expect(report.bytes).toBeGreaterThan(100)
  expect(report.visibleBytes).toBeLessThanOrEqual(100)
  expect((await fixture.bootstrap()).pendingPermissions).toEqual([])
  expect(calls.map(({ name }) => name)).toEqual(['read'])
}, 15000)

it('uses separate vault ops authorization, verifies rotation, and resets a locked store explicitly', async () => {
  await start({ steps: [] })
  expect(await (await fixture.api('v2/capabilities')).json()).toMatchObject({ vaultStatus: 'ready' })
  expect((await fixture.api('vault/rotate', 'POST')).status).toBe(401)
  const { keys } = JSON.parse(await readFile(keyPath, 'utf8'))
  const second = randomBytes(32).toString('base64')
  await stageKeys('second', { ...keys, second })
  expect(await (await operate('rotate')).json()).toEqual({ currentKeyId: 'second', verifiedRecords: 1 })
  await stageKeys('second', { second })
  const ready = await (await fixture.api('vault/status')).text()
  expect(ready).toContain('"keyId":"second"')
  expect(ready).not.toContain(sentinel)
  const vault = join(fixture.isolation.root, 'vault.enc')
  const before = await readFile(vault)
  await unlink(keyPath)
  expect(await (await fixture.api('v2/capabilities')).json()).toMatchObject({ vaultStatus: 'locked' })
  const locked = await operate('rotate')
  expect(locked.status).toBe(503)
  expect(await locked.json()).toEqual({ error: 'vault_locked' })
  expect(await readFile(vault)).toEqual(before)
  expect((await operate('reset-locked', { confirm: 'incorrect' })).status).toBe(400)
  expect(await (await operate('reset-locked', { confirm: 'reset_locked_vault' })).json())
    .toEqual({ epoch: 2, status: 'unconfigured' })
  await expect(readFile(vault)).rejects.toMatchObject({ code: 'ENOENT' })
  using db = openDatabase(fixture.isolation.database)
  expect(db.prepare('SELECT status FROM broker_accounts').get()?.status).toBe('reconnect_required')
})

it('runs the backup-restore hook on a marked SQLite snapshot without starting any external call', async () => {
  await start({ steps: [] })
  await fixture.stop()
  using db = openDatabase(fixture.isolation.database)
  db.prepare('UPDATE vault_state SET backup_restore_pending = 1 WHERE id = 1').run()
  await start(undefined, { provision: false })
  expect(JSON.parse(await readFile(capture + '.account', 'utf8'))).toEqual({ status: 'reverify_required' })
  expect(await (await fixture.api('vault/status')).json()).toMatchObject({ epoch: 2, status: 'ready' })
  expect(db.prepare('SELECT backup_restore_pending FROM vault_state WHERE id = 1').get()?.backup_restore_pending).toBe(0)
  expect(calls).toEqual([])
})
