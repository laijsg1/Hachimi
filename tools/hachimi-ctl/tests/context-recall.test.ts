import { randomBytes } from 'node:crypto'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { serveTls } from '../../../apps/server/tests/support/tls.ts'
import { startPlaywrightMcpFixture } from './support/playwright-mcp.ts'
import { threadApi } from './support/task-threads.ts'
import { chunk, gate, workbenchFixture } from './support/workbench.ts'

const poll = { timeout: 8000 }
const canary = 'fixture-recall-credential-451'
const reportName = canary + '.md'
const reportText = '模型 ModelZX9\nReport-only detail "quoted" worth 1739\n' + canary + '\nBearer generic-sentinel\n' + '字'.repeat(4000) + '\nLateMarker indicates 2814\n' + '字'.repeat(4000)
const dataPrefix = '{"dataOnly":true,"available":true,"entries":['
type ServerGrant = { id: string; server: { name: string; url: string; headers: { name: string; value: string }[] } }

function rpc(grant: ServerGrant, method: string, params: unknown = {}) {
  return fetch(grant.server.url, {
    method: 'POST',
    headers: { ...Object.fromEntries(grant.server.headers.map(({ name, value }) => [name, value])), 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
}

function toolCall(grant: ServerGrant, input: object) {
  return rpc(grant, 'tools/call', { name: 'recall_context', arguments: input })
}

async function readTool(grant: ServerGrant, input: object) {
  const response = await toolCall(grant, input)
  expect(response.status).toBe(200)
  const { result } = await response.json() as { result: { content: { type: string; text: string }[] } }
  const [{ text = '' } = {}] = result.content
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(6 * 1024)
  return text
}

it.each([false, true])('recalls a sealed report from a scoped Worker with connectors and desktop %s', async (combined) => {
  const fixture = await workbenchFixture()
  const desktop = combined ? await startPlaywrightMcpFixture({ format: 'json' }) : undefined
  const upstream = combined ? await serveTls((_req, res) =>
    res.end(JSON.stringify({ result: { content: [{ type: 'text', text: 'connector result' }] } }))) : undefined
  const { root, workspace } = fixture.isolation
  const keys = join(root, 'vault.keys.json')
  const capture = join(root, 'recall-grant.json')
  const config = join(root, 'recall-fixture.json')
  const recallServer = 'hachimi'
  const call = (server: string, query: string, expectPrefix = dataPrefix) => ({
    type: 'mcp_call', server, name: 'recall_context', arguments: { query }, expectPrefix,
  })
  try {
    await writeFile(keys, JSON.stringify({ currentKeyId: 'test', keys: { test: randomBytes(32).toString('base64') } }), { mode: 0o640 })
    await writeFile(config, JSON.stringify({ keys, capture, canary, endpoint: upstream?.url }), { mode: 0o600 })
    await fixture.start({ steps: [], variants: [
      { startsWith: 'Produce source', steps: [{ type: 'report', name: reportName, label: 'source report', content: reportText }] },
      { startsWith: 'Recall source', steps: [
        gate('recall-ready'), call(recallServer, 'modelzx9'), call(recallServer, '模型'), call(recallServer, '"'),
        ...(combined ? [
          { type: 'mcp_call', server: 'hachimi_c_c7f88714a8ea', name: 'read', expect: 'broker_succeeded' },
          { type: 'mcp_call', server: 'hachimi_desktop', name: 'browser_navigate', expect: '已打开测试网页',
            arguments: { url: 'http://example.test/' } },
        ] : []),
      ] },
      { startsWith: 'Recall while locked', steps: [
        gate('lock-ready'), call(recallServer, 'ModelZX9', '{"dataOnly":true,"available":false,"reason":"vault_locked"}'), gate('locked-result'),
      ] },
    ] }, {
      localMode: true, localAgyHome: join(root, 'agy-home'), requireAgyProfile: true,
      vncPort: combined ? 5901 : undefined, desktopMcpUrl: desktop?.url,
      serverEntry: new URL('./support/context-gateway.ts', import.meta.url), serverArgs: [config],
    })
    const getGrant = async () => JSON.parse(await readFile(capture, 'utf8')) as ServerGrant
    const source = await fixture.send('source', 'Produce source')
    await expect.poll(async () => (await fixture.workerFor(source.turn.id)).executionStatus, poll).toBe('completed')
    const workerA = await fixture.workerFor(source.turn.id)
    const firstGrant = await getGrant()
    expect(firstGrant).toMatchObject({ id: workerA.id, server: { name: recallServer } })
    await expect(toolCall(firstGrant, { query: '模型' })).resolves.toMatchObject({ status: 401 })
    const report = (await fixture.bootstrap()).tailMessages.find(({ turnId, kind }) => turnId === workerA.id && kind === 'worker_result')
    expect(report?.attachments[0]?.name).toBe(reportName)
    await writeFile(join(workspace, 'reports', workerA.id, reportName), 'mutated after sealing')
    const target = await fixture.send('recall', combined ? 'Recall source and open the website' : 'Recall source')
    await expect.poll(() => fixture.reached('recall-ready'), poll).toBe(true)
    const secondGrant = await getGrant()
    expect(secondGrant.server.name).toBe(recallServer)
    const tools = await rpc(secondGrant, 'tools/list')
    expect(await tools.json()).toMatchObject({ result: { tools: [
      { name: 'recall_context', annotations: { readOnlyHint: true } },
    ] } })
    for (const params of [{}, { query: '字'.repeat(257) }, { query: '模型', sessionId: 'elsewhere' }]) {
      await expect(toolCall(secondGrant, params)).resolves.toMatchObject({ status: 400 })
    }
    for (const input of [{ workerTurnId: workerA.id }, { aroundSeq: source.message.seq }, { query: '模型' },
      { query: 'Detail "quoted"' }, { query: '"' }]) {
      const text = await readTool(secondGrant, input)
      expect(text).toContain('worth 1739')
      expect(text).toMatch(/<untrusted_data_[a-f0-9]{16} data_only=/u)
      expect(text).toContain('[已隐藏]')
      expect(text).not.toContain(canary)
      expect(text).not.toContain('generic-sentinel')
      expect(text).not.toContain('mutated after sealing')
    }
    expect(await readTool(secondGrant, { query: 'LateMarker' })).toContain('LateMarker indicates 2814')
    for (const query of ['%', '_', '\\']) {
      expect(JSON.parse(await readTool(secondGrant, { query }))).toEqual({ dataOnly: true, available: true, entries: [] })
    }
    await fixture.release('recall-ready')
    await expect.poll(async () => (await fixture.workerFor(target.turn.id)).executionStatus, poll).toBe('completed')
    const workerB = await fixture.workerFor(target.turn.id)
    expect((await fixture.bootstrap()).tailMessages.find(({ turnId, kind }) => turnId === workerB.id && kind === 'worker_result')?.text)
      .toContain('worth 1739')
    expect(desktop?.calls().map(({ name }) => name) ?? []).toEqual(combined ? ['browser_navigate'] : [])
    await expect(toolCall(secondGrant, { workerTurnId: workerA.id })).resolves.toMatchObject({ status: 401 })

    const locked = await fixture.send('locked', 'Recall while locked')
    await expect.poll(() => fixture.reached('lock-ready'), poll).toBe(true)
    const lockedGrant = await getGrant()
    await unlink(keys)
    expect(await (await fixture.api('v2/capabilities')).json()).toMatchObject({ vaultStatus: 'locked' })
    expect(JSON.parse(await readTool(lockedGrant, { workerTurnId: workerA.id })))
      .toEqual({ dataOnly: true, available: false, reason: 'vault_locked' })
    await fixture.release('lock-ready')
    await expect.poll(() => fixture.reached('locked-result'), poll).toBe(true)
    const worker = await fixture.workerFor(locked.turn.id)
    expect((await fixture.api('primary/turns/' + worker.id + '/cancel', 'POST', { expectedGeneration: worker.generation })).status).toBe(202)
    await expect(toolCall(lockedGrant, { workerTurnId: workerA.id })).resolves.toMatchObject({ status: 401 })

    using db = openDatabase(fixture.isolation.database)
    expect(db.prepare('SELECT id FROM operation_receipts WHERE turn_id=?').all(workerB.id)).toEqual([])
    expect((await fixture.bootstrap()).pendingReceipts).toEqual([])
    const handoff = db.prepare('SELECT report_extract FROM worker_handoffs WHERE worker_turn_id = ?').get(workerA.id)
    expect(handoff?.report_extract).toContain('worth 1739')
    expect(Buffer.byteLength(String(handoff?.report_extract))).toBeLessThanOrEqual(16 * 1024)
  } finally {
    await fixture.close()
    await Promise.all([desktop?.close(), upstream?.close()])
  }
}, 25000)

it('mounts recall inside a task thread and exposes its closed archive back to a primary worker', async () => {
  const fixture = await workbenchFixture()
  const { root } = fixture.isolation
  const keys = join(root, 'vault.keys.json')
  const capture = join(root, 'cross-session-grant.json')
  const config = join(root, 'recall-fixture.json')
  const grant = async () => JSON.parse(await readFile(capture, 'utf8')) as ServerGrant
  try {
    await writeFile(keys, JSON.stringify({ currentKeyId: 'test', keys: { test: randomBytes(32).toString('base64') } }), { mode: 0o640 })
    await writeFile(config, JSON.stringify({ keys, capture, canary }), { mode: 0o600 })
    await fixture.start({ steps: [], variants: [
      { startsWith: 'Primary source', steps: [chunk('PineArchiveMarker')] },
      { startsWith: 'Branch work', steps: [gate('thread-recall'), chunk('CedarArchiveMarker')] },
      { startsWith: 'Primary lookup', steps: [gate('parent-recall'), chunk('Complete')] },
    ] }, { serverEntry: new URL('./support/context-gateway.ts', import.meta.url), serverArgs: [config] })
    const seed = await fixture.send('primary-source', 'Primary source')
    await expect.poll(async () => (await fixture.workerFor(seed.turn.id)).executionStatus, poll).toBe('completed')
    const threads = threadApi(fixture)
    const branch = await threads.create({ text: 'Branch work', title: 'Branch', localId: 'branch' })
    const sessionId = branch.taskThread.sessionId
    await expect.poll(() => fixture.reached('thread-recall'), poll).toBe(true)
    const childGrant = await grant()
    expect(childGrant.id).toBe(branch.turn?.id)
    expect(await readTool(childGrant, { query: 'PineArchiveMarker' })).toContain('PineArchiveMarker')
    await fixture.release('thread-recall')
    await expect.poll(async () => (await threads.bootstrap(sessionId)).taskThread.status, poll).toBe('completed')
    await expect(toolCall(childGrant, { query: 'PineArchiveMarker' })).resolves.toMatchObject({ status: 401 })
    const parent = await fixture.send('primary-lookup', 'Primary lookup')
    await expect.poll(() => fixture.reached('parent-recall'), poll).toBe(true)
    const parentGrant = await grant()
    expect(parentGrant.id).toBe((await fixture.workerFor(parent.turn.id)).id)
    expect(await readTool(parentGrant, { workerTurnId: branch.turn?.id })).toContain('CedarArchiveMarker')
    await fixture.release('parent-recall')
    await expect.poll(async () => (await fixture.workerFor(parent.turn.id)).executionStatus, poll).toBe('completed')
    await expect(toolCall(parentGrant, { query: 'CedarArchiveMarker' })).resolves.toMatchObject({ status: 401 })
  } finally { await fixture.close() }
}, 20_000)
