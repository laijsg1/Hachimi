import { randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { memoryStateSchema } from '@hachimi/protocol'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { latestVersion } from '../../../apps/server/src/db/migrations.ts'
import { workerMemoryAt } from '../../../apps/server/src/db/memory-items.ts'
import { createVaultStore } from '../../../apps/server/src/security/vault-store.ts'
import { threadApi } from './support/task-threads.ts'
import { chunk, gate, workbenchFixture } from './support/workbench.ts'
import { forget, memoryExtraction, memoryTriage, remember } from './support/memory-scenarios.ts'

let fixture: Awaited<ReturnType<typeof workbenchFixture>>
const poll = { timeout: 7000, interval: 25 }
const memory = async () => memoryStateSchema.parse(await (await fixture.api('memory?format=items')).json())
const processed = (db: ReturnType<typeof openDatabase>) => db.prepare('SELECT count(*) AS count FROM memory_distillation WHERE processed = 1').get()?.count
beforeEach(async () => { fixture = await workbenchFixture() })
afterEach(async () => { await fixture.close() })

it('skips acknowledgments with Hydrogen, then applies durable facts, contradiction and explicit forgetting via Neon', async () => {
  const project = '这个仓库用 pnpm -r、git 和 Node 24，预览部署在 app.example.test。'
  const preference = '平时我喜欢乌龙茶。'
  const corrected = '现在我更喜欢焙茶，乌龙茶已经喝腻了。'
  const removal = '可以把我喝什么茶这件事忘掉吗？'
  const stack = '仓库使用 pnpm -r、git 和 Node 24；预览部署在 app.example.test。'
  await fixture.start({ steps: [], variants: [
    memoryTriage('好的', 'skip'), memoryTriage('继续', 'skip'),
    ...remember(project, 'ongoing_fact', 'project-stack', stack),
    ...remember(preference, 'preference', 'tea', '用户喜欢乌龙茶。'),
    ...remember(corrected, 'preference', 'current-tea', '用户喜欢焙茶。', 'tea'),
    ...forget(removal, 'current-tea'),
  ] })
  using db = openDatabase(fixture.isolation.database)
  expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: latestVersion })

  async function sendMemoryText(id: string, text: string) {
    const request = await fixture.send(id, text)
    await expect.poll(async () => (await fixture.workerFor(request.turn.id)).executionStatus, poll).toBe('completed')
  }

  await sendMemoryText('ack', '好的')
  await sendMemoryText('continue', '继续')
  await expect.poll(() => processed(db), poll).toBe(2)
  expect(await memory()).toMatchObject({ revision: 1, items: [] })
  const acks = await fixture.memoryPrompts()
  expect(acks).toHaveLength(2)
  expect(acks.every(({ textBlocks }) => textBlocks === 1)).toBe(true)

  await sendMemoryText('stack', project)
  await sendMemoryText('preference', preference)
  await expect.poll(async () => (await memory()).revision, poll).toBe(3)
  const old = (await memory()).items.find(({ factKey }) => factKey === 'tea')!
  expect(old.content).toBe('用户喜欢乌龙茶。')
  await sendMemoryText('corrected', corrected)
  await expect.poll(async () => (await memory()).revision, poll).toBe(4)
  const updated = (await memory()).items.find(({ factKey }) => factKey === 'current-tea')!
  expect(updated.content).toBe('用户喜欢焙茶。')
  expect(db.prepare('SELECT status, content, superseded_by_id FROM memory_items WHERE id = ?').get(old.id))
    .toEqual({ status: 'superseded', content: old.content, superseded_by_id: updated.id })
  await sendMemoryText('forget', removal)
  await expect.poll(async () => (await memory()).revision, poll).toBe(5)
  expect((await memory()).items).toMatchObject([{ factKey: 'project-stack', content: stack }])
  for (const revision of [3, 4]) {
    expect(workerMemoryAt(db, revision)).toMatchObject([{ category: 'ongoing_fact', factKey: 'project-stack', content: stack }])
  }
  const prompts = await fixture.memoryPrompts()
  expect(prompts).toHaveLength(10)
  expect(new Set(prompts.map(({ pid, sessionId }) => pid + ':' + sessionId)).size).toBe(10)
  expect(new Set(prompts.map(({ pid }) => pid)).size).toBe(1)
  expect(db.prepare(`
    SELECT origin, count(*) AS count FROM usage_attempts
    WHERE product_session_id=? AND origin IN ('memory_triage','memory_extract') AND outcome='completed' GROUP BY origin ORDER BY origin
  `).all((await fixture.bootstrap()).session.id)).toEqual([
    { origin: 'memory_extract', count: 4 }, { origin: 'memory_triage', count: 6 },
  ])

}, 15000)

it('redacts Vault and gateway credentials before both ACP prompts and again before the batch write', async () => {
  const keys = join(fixture.isolation.root, 'vault-test.keys.json')
  await writeFile(keys, JSON.stringify({ currentKeyId: 'test', keys: { test: randomBytes(32).toString('base64') } }), { mode: 0o600 })
  const secret = 'sample-test-vault-value'
  const inputBearer = 'sample-input-bearer'
  const replayBearer = 'sample-output-bearer'
  const gatewayToken = fixture.headers.authorization.slice('Bearer '.length)
  const deviceToken = 'hch_dev_' + 'A'.repeat(42) + '-'
  const text = '我们的文档域名是 docs.example.test。'
  const vault = createVaultStore(fixture.isolation.root, keys)
  vault.write({ recordId: 'sample', kind: 'api_credential', bindingHash: 'a'.repeat(64) }, Buffer.from(secret))
  const check = { contains: ['[已隐藏]', 'docs.example.test'], excludes: [secret, inputBearer, gatewayToken, deviceToken] }
  await fixture.start({ steps: [], variants: [
    memoryTriage(text, 'distill', check),
    memoryExtraction(text, [{
      op: 'upsert', category: 'ongoing_fact', factKey: 'docs-' + secret,
      content: 'docs.example.test ' + secret + ' Bearer ' + replayBearer + ' ' + gatewayToken,
    }], check),
  ] }, { vaultKeysPath: keys })
  await fixture.send('secret', [text, secret, 'Bearer ' + inputBearer, gatewayToken, deviceToken].join(' '))
  await expect.poll(async () => (await memory()).items, poll).toMatchObject([{
    factKey: 'docs-[已隐藏]', content: 'docs.example.test [已隐藏] [已隐藏] [已隐藏]',
  }])
  using db = openDatabase(fixture.isolation.database)
  const rows = JSON.stringify(db.prepare('SELECT content, fact_key FROM memory_items').all())
  for (const value of [secret, inputBearer, replayBearer, gatewayToken, deviceToken]) expect(rows).not.toContain(value)
}, 15000)

it('runs foreground coordination alongside a concurrent background micro prompt and drains cleanly on gateway shutdown', async () => {
  const source = '我们的团队一直用 pnpm。'
  const blocked = memoryExtraction(source, [{ op: 'upsert', category: 'ongoing_fact', factKey: 'manager', content: '团队使用 pnpm。' }])
  await fixture.start({ steps: [], variants: [
    memoryTriage(source, 'distill'), { ...blocked, steps: [gate('memory-in-flight'), ...blocked.steps] },
    { channel: 'router', startsWith: source, steps: [chunk('已收到偏好。')] },
    { channel: 'router', startsWith: '好的', steps: [chunk('收到。')] },
  ] }, { routerEnabled: true })
  const first = await fixture.send('start', source)
  using db = openDatabase(fixture.isolation.database)
  await expect.poll(async () => (await fixture.tasks()).find(({ id }) => id === first.turn.id)?.executionStatus, poll).toBe('completed')
  const pending = () => db.prepare("SELECT id FROM usage_attempts WHERE origin = 'memory_extract' AND outcome = 'pending'").get()?.id
  await expect.poll(pending, poll).toEqual(expect.any(String))
  await expect.poll(() => fixture.reached('memory-in-flight'), poll).toBe(true)
  const concurrent = String(pending())
  await fixture.send('foreground', '好的')
  await expect.poll(async () => (await fixture.bootstrap()).tailMessages.some(({ text }) => text === '收到。'), poll).toBe(true)
  expect(db.prepare('SELECT outcome FROM usage_attempts WHERE id = ?').get(concurrent)?.outcome).toBe('pending')

  expect(processed(db)).toBe(0)
  expect((await memory()).items).toEqual([])
  expect(await fixture.stop()).toEqual({ code: 0, signal: null })
  expect(db.prepare('SELECT outcome FROM usage_attempts WHERE id = ?').get(concurrent)?.outcome).toBe('cancelled')
  expect(processed(db)).toBe(0)

  await fixture.start({ steps: [], variants: [memoryTriage(source, 'distill'), blocked] })
  await expect.poll(() => processed(db), poll).toBe(2)
  expect((await memory()).items).toMatchObject([{ factKey: 'manager', content: '团队使用 pnpm。' }])
}, 15000)

it('re-extracts after a concurrent forget through the WAL and discards the stale replacement', async () => {
  const initial = '我平时爱喝茶。'
  const correction = '我的新习惯是喝咖啡。'
  const stale = memoryExtraction(correction, [{
    op: 'upsert', category: 'preference', factKey: 'drink', content: 'stale reply', replacesKey: 'tea',
  }])
  await fixture.start({ steps: [], variants: [
    ...remember(initial, 'preference', 'tea', '用户爱喝茶。'),
    memoryTriage(correction, 'distill'),
    { ...stale, activeMemoryKey: 'tea', steps: [gate('before-conflict'), ...stale.steps] },
    memoryExtraction(correction, [{ op: 'upsert', category: 'preference', factKey: 'drink', content: '用户现在习惯喝咖啡。' }]),
  ] })
  await fixture.send('old', initial)
  await expect.poll(async () => (await memory()).revision, poll).toBe(2)
  await fixture.send('conflict', correction)
  await expect.poll(() => fixture.reached('before-conflict'), poll).toBe(true)
  using db = openDatabase(fixture.isolation.database)
  const teaId = (await memory()).items.find(item => item.factKey === 'tea')!.id
  expect((await fixture.api('memory/items/' + teaId, 'DELETE')).status).toBe(200)
  await fixture.release('before-conflict')
  await expect.poll(async () => (await memory()).items, poll).toMatchObject([{ factKey: 'drink', content: '用户现在习惯喝咖啡。' }])
  expect(processed(db)).toBe(2)
  expect(workerMemoryAt(db, 2)).toEqual([])
  expect(workerMemoryAt(db, 3)).toEqual([])
  expect(db.prepare("SELECT count(*) AS count FROM memory_items WHERE content = 'stale reply'").get()).toEqual({ count: 0 })
  expect(await fixture.memoryPrompts()).toHaveLength(6)
}, 15000)

it('skips a poison-pill reply after two healthy model attempts and distills a short contextual answer next', async () => {
  const poisoned = 'Malformed memory reply'
  const question = '这个项目要用 npm 还是 pnpm？'
  const answer = '用 pnpm，以后都这样'
  await fixture.start({ steps: [], variants: [
    { channel: 'worker', startsWith: '请选择', steps: [chunk(question)] },
    { channel: 'memory_triage', startsWith: poisoned, steps: [chunk('{bad JSON')] },
    memoryTriage('请选择', 'skip'),
    memoryTriage(answer, 'distill', { contains: [JSON.stringify(question)] }),
    memoryExtraction(answer, [{ op: 'upsert', category: 'preference', factKey: 'package-manager', content: '项目默认用 pnpm。' }],
      { contains: [JSON.stringify(question)] }),
  ] })
  const bad = await fixture.send('poison', poisoned)
  const asked = await fixture.send('choice', '请选择包管理器')
  await expect.poll(async () => (await fixture.workerFor(asked.turn.id)).executionStatus, poll).toBe('completed')
  await fixture.send('answer', answer)
  await expect.poll(async () => (await memory()).items, poll).toMatchObject([{ factKey: 'package-manager', content: '项目默认用 pnpm。' }])
  using db = openDatabase(fixture.isolation.database)
  expect(db.prepare('SELECT processed FROM memory_distillation WHERE source_user_message_id = ?').get(bad.message.id)).toEqual({ processed: 1 })
  expect(processed(db)).toBe(3)
  expect(await fixture.memoryPrompts()).toHaveLength(5)
}, 15_000)

it('delivers an explicit forget via the Router coordination server', async () => {
  const request = randomBytes(12).toString('hex')
  const content = 'preference-' + request
  const call = (args: object) => ({ type: 'mcp_call', server: 'hachimi_coord', name: 'memory',
    arguments: { target: 'user', ...args }, expectPrefix: '{"ok":true' })
  await fixture.start({ steps: [], variants: [{ channel: 'router', startsWith: request, steps: [
    call({ action: 'add', content }), call({ action: 'remove', privacy: true, oldText: content }), chunk('已处理。'),
  ] }] }, { routerEnabled: true })
  const { turn } = await fixture.send(request, request)
  await expect.poll(async () => (await fixture.bootstrap()).tailMessages.at(-1)?.text, poll).toMatch(/已处理。$/u)
  using db = openDatabase(fixture.isolation.database)
  expect((await fixture.bootstrap()).tailMessages.at(-1)?.text).not.toContain(content)
  expect(db.prepare('SELECT op,author_kind,author_scope FROM memory_events WHERE author_turn_id=? ORDER BY revision').all(turn.id))
    .toEqual([{ op: 'add', author_kind: 'router', author_scope: expect.any(String) },
      { op: 'forget', author_kind: 'router', author_scope: expect.any(String) }])
}, 15000)

it('delivers an interactive thread self-forget through mounted MCP and cold-starts its next turn', async () => {
  const request = randomBytes(12).toString('hex')
  const preference = 'workflow-' + request
  const tool = (args: object) => ({ type: 'mcp_call', server: 'hachimi_memory', name: 'memory',
    arguments: { target: 'user', ...args }, expectPrefix: '{"ok":true' })
  await fixture.start({ usage: true, steps: [], variants: [
    { channel: 'worker', startsWith: request, steps: [tool({ action: 'add', content: preference }),
      tool({ action: 'remove', privacy: true, oldText: preference }), chunk('已忘记。')] },
    { channel: 'worker', startsWith: 'follow-' + request, steps: [chunk('下一轮已就绪。')] },
  ] }, { routerEnabled: true })
  const threads = threadApi(fixture)
  const { taskThread, turn } = await threads.create({ localId: request, text: request })
  using db = openDatabase(fixture.isolation.database)
  const row = () => db.prepare("SELECT home_scope,status,invalidation_reason FROM session_bindings WHERE home_scope IN (SELECT author_scope FROM memory_events WHERE author_turn_id=?)").get(turn!.id)
  await expect.poll(async () => (await threads.bootstrap(taskThread.sessionId)).tailMessages.at(-1)?.text, poll).toMatch(/已忘记。$/u)
  expect((await threads.bootstrap(taskThread.sessionId)).tailMessages.at(-1)?.text).not.toContain(preference)
  expect(row()).toMatchObject({ status: 'invalid', invalidation_reason: 'worker_self_forget' })
  const next = await threads.send(taskThread.sessionId, 'next-' + request, 'follow-' + request)
  await expect.poll(async () => (await threads.bootstrap(taskThread.sessionId)).tailMessages.at(-1)?.text, poll).toBe('下一轮已就绪。')
  const nextDelivery = db.prepare('SELECT home_scope FROM session_deliveries WHERE turn_id=?').get(next.turn!.id)
  expect(nextDelivery?.home_scope).toEqual(expect.any(String))
  expect(nextDelivery?.home_scope).not.toBe(row()?.home_scope)
}, 20000)
