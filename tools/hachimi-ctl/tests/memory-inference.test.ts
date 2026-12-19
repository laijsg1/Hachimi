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
async function settledMessage(id: string, text: string) {
  const sent = await fixture.send(id, text)
  await expect.poll(async () => (await fixture.tasks()).find(t => t.id === sent.turn.id)?.executionStatus, poll).toBe('completed')
  return sent
}
async function consolidate() {
  const response = await fixture.api('memory/consolidate', 'POST')
  expect(response.status).toBe(200)
  return response.json()
}
beforeEach(async () => { fixture = await workbenchFixture() })
afterEach(async () => { await fixture.close() })

it('skips acknowledgments with Hydrogen, then applies durable facts, contradiction and explicit forgetting via Neon', async () => {
  const project = '这个仓库用 pnpm -r、git 和 Node 24，预览部署在 app.example.test。'
  const preference = '平时我喜欢乌龙茶。'
  const corrected = '现在我更喜欢焙茶，乌龙茶已经喝腻了。'
  const removal = '可以把我喝什么茶这件事忘掉吗？'
  const stack = '仓库使用 pnpm -r、git 和 Node 24；预览部署在 app.example.test。'
  await fixture.start({ steps: [], variants: [
    { channel: 'router', steps: [chunk('收到。')] },
    memoryTriage('好的', 'skip'), memoryTriage('继续', 'skip'),
    ...remember(project, 'ongoing_fact', 'project-stack', stack),
    ...remember(preference, 'preference', 'tea', '用户喜欢乌龙茶。'),
    ...remember(corrected, 'preference', 'current-tea', '用户喜欢焙茶。', 'u1'),
    ...forget(removal, 'user', 'u2'),
  ] }, { routerEnabled: true })
  using db = openDatabase(fixture.isolation.database)
  expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: latestVersion })

  await settledMessage('ack', '好的')
  await settledMessage('continue', '继续')
  expect(await consolidate()).toMatchObject({ result: { reviewed: 1, dream: 0 }, memory: { lastDreamAtMs: expect.any(Number) } })
  expect(await memory()).toMatchObject({ revision: 1, items: [] })
  const acks = await fixture.memoryPrompts()
  expect(acks).toHaveLength(2)
  expect(acks.every(({ textBlocks }) => textBlocks === 1)).toBe(true)

  await settledMessage('stack', project)
  await consolidate()
  await settledMessage('preference', preference)
  await consolidate()
  await expect.poll(async () => (await memory()).revision, poll).toBe(3)
  const old = (await memory()).items.find(({ factKey }) => factKey === 'tea')!
  expect(old.content).toBe('用户喜欢乌龙茶。')
  await settledMessage('corrected', corrected)
  await consolidate()
  await expect.poll(async () => (await memory()).revision, poll).toBe(4)
  const updated = (await memory()).items.find(({ factKey }) => factKey === 'current-tea')!
  expect(updated.content).toBe('用户喜欢焙茶。')
  expect(db.prepare('SELECT status, content, superseded_by_id FROM memory_items WHERE id = ?').get(old.id))
    .toEqual({ status: 'superseded', content: old.content, superseded_by_id: updated.id })
  await settledMessage('forget', removal)
  await consolidate()
  await expect.poll(async () => (await memory()).revision, poll).toBe(5)
  expect((await memory()).items).toMatchObject([{ factKey: 'project-stack', content: stack }])
  for (const revision of [3, 4]) {
    expect(workerMemoryAt(db, revision)).toMatchObject([{ category: 'ongoing_fact', factKey: 'project-stack', content: stack }])
  }
  const prompts = await fixture.memoryPrompts()
  // Includes the post-forget chat_forget_sweep prompt drained in the same consolidation pass.
  expect(prompts).toHaveLength(15)
  expect(new Set(prompts.map(({ pid, sessionId }) => pid + ':' + sessionId)).size).toBe(15)
  expect(new Set(prompts.map(({ pid }) => pid)).size).toBe(1)
  expect(db.prepare(`
    SELECT origin, count(*) AS count FROM usage_attempts
    WHERE product_session_id=? AND origin IN ('memory_triage','memory_extract') AND outcome='completed' GROUP BY origin ORDER BY origin
  `).all((await fixture.bootstrap()).session.id)).toEqual([
    { origin: 'memory_extract', count: 4 }, { origin: 'memory_triage', count: 5 },
  ])

}, 30000)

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
    { channel: 'router', steps: [chunk('收到。')] },
    memoryTriage(text, 'distill', check),
    memoryExtraction(text, [{
      op: 'add', bucket: 'memory', category: 'ongoing_fact', factKey: 'docs-' + secret,
      content: 'docs.example.test ' + secret + ' Bearer ' + replayBearer + ' ' + gatewayToken,
    }], check),
  ] }, { vaultKeysPath: keys, routerEnabled: true })
  await settledMessage('secret', [text, secret, 'Bearer ' + inputBearer, gatewayToken, deviceToken].join(' '))
  await consolidate()
  await expect.poll(async () => (await memory()).items, poll).toMatchObject([{
    factKey: 'docs-[已隐藏]', content: 'docs.example.test [已隐藏] [已隐藏] [已隐藏]',
  }])
  using db = openDatabase(fixture.isolation.database)
  const rows = JSON.stringify(db.prepare('SELECT content, fact_key FROM memory_items').all())
  for (const value of [secret, inputBearer, replayBearer, gatewayToken, deviceToken]) expect(rows).not.toContain(value)
}, 30000)

it('re-runs a window after a concurrent product forget before completing consolidation', async () => {
  const initial = '我平时爱喝茶。'
  const correction = '改成咖啡。'
  const stale = memoryExtraction(correction, [{ op: 'replace', bucket: 'user', targets: ['u1'], content: 'stale' }])
  await fixture.start({ steps: [], variants: [
    { channel: 'router', steps: [chunk('收到。')] },
    ...remember(initial, 'preference', 'tea', '用户爱喝茶。'), memoryTriage(correction, 'distill'),
    { ...stale, steps: [gate('before-conflict'), ...stale.steps] },
  ] }, { routerEnabled: true })
  await settledMessage('old', initial)
  await consolidate()
  const old = (await memory()).items[0]!
  await settledMessage('new', correction)
  const pending = consolidate()
  await expect.poll(() => fixture.reached('before-conflict'), poll).toBe(true)
  expect((await fixture.api('memory/items/' + old.id, 'DELETE')).status).toBe(200)
  await fixture.release('before-conflict')
  expect(await pending).toMatchObject({ result: { reviewed: 1 }, memory: { items: [] } })
  using db = openDatabase(fixture.isolation.database)
  expect(workerMemoryAt(db, 2)).toEqual([])
  expect(Number(db.prepare('SELECT attempts FROM memory_review_jobs ORDER BY id DESC LIMIT 1').get()?.attempts)).toBeGreaterThanOrEqual(2)
  expect(db.prepare("SELECT count(*) AS n FROM memory_items WHERE content='stale'").get()?.n).toBe(0)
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
}, 30000)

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

it('reviews one fresh human message on actual Router compaction without manual consolidation', async () => {
  const fact = '我习惯用 ' + randomBytes(8).toString('hex') + ' 给预览命名。'
  await fixture.start({ usage: true, steps: [chunk('收到。')], variants: [
    ...remember(fact, 'preference', 'preview-names', fact),
  ] }, { routerEnabled: true, routerCacheIdleMs: 1000, routerCompactThresholdTokens: 5 })
  using db = openDatabase(fixture.isolation.database)
  await settledMessage('compact-fact', fact)
  await expect.poll(() => db.prepare('SELECT trigger_reason,status FROM memory_review_jobs').get(),
    { timeout: 40_000, interval: 100 }).toMatchObject({ trigger_reason: 'compact', status: 'completed' })
  expect((await memory()).items.map(item => item.content)).toEqual([fact])
}, 45_000)
